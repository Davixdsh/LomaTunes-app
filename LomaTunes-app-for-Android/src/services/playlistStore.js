/**
 * PlaylistStore - LomaTunes
 *
 * Offline-first playlist storage. AsyncStorage is the source of truth:
 * one index (playlist summaries) plus one record per playlist (metadata
 * and tracks), scoped by account: "guest" while signed out, otherwise
 * the Firebase uid returned by the existing getUserId().
 *
 * Firebase is optional and never blocks the UI paths:
 *  - existing cloud playlists migrate to local storage once, the first
 *    time a Firebase session is available (bounded wait, then it keeps
 *    running in the background);
 *  - local changes are marked pendingSync and pushed to Firestore in
 *    batches in the background;
 *  - a failed migration or sync never deletes or overwrites local data;
 *  - deleting a playlist keeps a local tombstone until the cloud copy
 *    is deleted too, so migration/sync cannot resurrect it.
 *
 * Guest playlists created while signed out move into the account scope
 * the first time a session appears, so signing in (or an anonymous
 * session created by another feature) never makes them disappear.
 *
 * Implementation is split by concern (storage layer, cloud
 * migration/sync, imported playlists); this module keeps the public
 * API and the local operations.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanTrackArtistFields } from './artistService';
import {
  GUEST_SCOPE, serialized, resolvePlaylistScope, resolveScopeInfo,
  recordKey, sanitize, toMillis, normalizeRecord, loadRecord,
  loadIndex, saveIndex, saveRecord, mergeGuestIntoScope,
  trackIdentityKeys, sortTracks, newPlaylistId,
} from './playlistStoreStorage';
import {
  ensureCloudMigration, schedulePlaylistSync, syncPendingPlaylists,
} from './playlistCloudSync';
import {
  saveImportedPlaylist, refreshImportedPlaylist,
} from './playlistImported';

export {
  resolvePlaylistScope, ensureCloudMigration, schedulePlaylistSync,
  syncPendingPlaylists, saveImportedPlaylist, refreshImportedPlaylist,
};

const MIGRATION_WAIT_MS = 4000;

// ---------------------------------------------------------------------------
// Local operations (the UI contracts live in musicService/playlistService)
// ---------------------------------------------------------------------------

export async function listLocalPlaylists(userId) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  // First load after signing in/upgrading: give the one-time cloud
  // migration a bounded chance to land, but never block the library on
  // a slow or offline Firebase.
  await ensureCloudMigration(userId, { waitMs: MIGRATION_WAIT_MS }).catch(() => {});
  const playlists = await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    return index.playlists
      .filter(entry => !entry.deleted && !entry.importPending)
      .map(entry => ({ ...entry }));
  });
  schedulePlaylistSync(userId);
  return { playlists, count: playlists.length };
}

export async function getLocalPlaylistTracks(userId, playlistId, maxResults) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  let record = await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    return loadRecord(scope, playlistId);
  });
  if (!record || record.deleted) {
    await ensureCloudMigration(userId, { waitMs: MIGRATION_WAIT_MS }).catch(() => {});
    record = await serialized(() => loadRecord(scope, playlistId));
  }
  if (!record || record.deleted) return { tracks: [], error: 'Playlist não encontrada.' };
  const tracks = sortTracks(record.tracks);
  return { tracks: Number.isInteger(maxResults) ? tracks.slice(0, maxResults) : tracks };
}

export async function createLocalPlaylist(userId, name, description = '') {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Digite um nome para a playlist.');
  const { scope, authUid } = await resolveScopeInfo(userId);
  const now = Date.now();
  const record = await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    const created = normalizeRecord({
      id: newPlaylistId(index),
      name: cleanName,
      description: description || '',
      artworkUrl: '',
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
      tracks: [],
    });
    await saveRecord(scope, index, created);
    return created;
  });
  schedulePlaylistSync(userId);
  return { success: true, playlistId: record.id };
}

export async function addTrackToLocalPlaylist(userId, playlistId, trackData) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  const attempt = () => serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    const record = await loadRecord(scope, playlistId);
    if (!record || record.deleted) return null;
    const incoming = cleanTrackArtistFields(sanitize({ ...trackData }));
    incoming.docId = String(incoming.docId || incoming.id || incoming.uri || '');
    if (!incoming.docId) throw new Error('Música inválida.');
    const keys = new Set(trackIdentityKeys(incoming));
    const duplicated = record.tracks.some(track =>
      trackIdentityKeys(track).some(key => keys.has(key)));
    if (duplicated) {
      return { success: true, duplicated: true, playlistId, trackCount: record.tracks.length };
    }
    const lastAddedAt = record.tracks.reduce(
      (max, track) => Math.max(max, toMillis(track.addedAt) || 0), 0);
    incoming.addedAt = Math.max(Date.now(), lastAddedAt + 1);
    record.tracks.push(incoming);
    if (!record.artworkUrl && incoming.artworkUrl) record.artworkUrl = incoming.artworkUrl;
    record.updatedAt = Date.now();
    record.pendingSync = true;
    await saveRecord(scope, index, record);
    return { success: true, duplicated: false, playlistId, trackCount: record.tracks.length };
  });
  let result = await attempt();
  if (!result) {
    // The playlist may only exist in the cloud so far (first run).
    await ensureCloudMigration(userId, { waitMs: MIGRATION_WAIT_MS }).catch(() => {});
    result = await attempt();
  }
  if (!result) return { success: false, error: 'Playlist não encontrada.' };
  schedulePlaylistSync(userId);
  return result;
}

export async function hasTrackInLocalPlaylist(userId, playlistId, trackKeys) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  const keys = new Set((trackKeys || []).filter(Boolean).map(String));
  if (!keys.size) return false;
  return serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const record = await loadRecord(scope, playlistId).catch(() => null);
    if (!record || record.deleted) return false;
    return record.tracks.some(track => trackIdentityKeys(track).some(key => keys.has(key)));
  });
}

export async function getLocalPlaylistTrackCount(userId, playlistId) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  return serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    const entry = index.playlists.find(item => item.id === playlistId && !item.deleted);
    return entry ? entry.trackCount || 0 : 0;
  });
}

export async function deleteLocalPlaylist(userId, playlistId) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  const known = await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    return loadRecord(scope, playlistId).catch(() => null);
  });
  if (!known) {
    // It may only exist in the cloud so far; migrate first so the
    // tombstone carries its tracks for the cloud cleanup. If migration
    // cannot land, the placeholder tombstone below still blocks it.
    await ensureCloudMigration(userId, { waitMs: MIGRATION_WAIT_MS }).catch(() => {});
  }
  await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    if (scope === GUEST_SCOPE) {
      // No cloud copy exists under the guest scope: purge immediately.
      await AsyncStorage.removeItem(recordKey(scope, playlistId));
      index.playlists = index.playlists.filter(entry => entry.id !== playlistId);
      await saveIndex(scope, index);
      return;
    }
    const existing = await loadRecord(scope, playlistId).catch(() => null);
    const now = Date.now();
    const tombstone = existing || normalizeRecord({
      id: playlistId, name: '', createdAt: now, tracks: [],
    });
    tombstone.deleted = true;
    tombstone.deletedAt = now;
    tombstone.updatedAt = now;
    tombstone.pendingSync = true;
    await saveRecord(scope, index, tombstone);
  });
  schedulePlaylistSync(userId);
  return { success: true };
}

export default {
  resolvePlaylistScope,
  listLocalPlaylists,
  getLocalPlaylistTracks,
  createLocalPlaylist,
  addTrackToLocalPlaylist,
  hasTrackInLocalPlaylist,
  getLocalPlaylistTrackCount,
  deleteLocalPlaylist,
  saveImportedPlaylist,
  refreshImportedPlaylist,
  ensureCloudMigration,
  syncPendingPlaylists,
  schedulePlaylistSync,
};
