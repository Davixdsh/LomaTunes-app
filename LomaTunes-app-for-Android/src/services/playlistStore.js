/**
 * PlaylistStore - LomaTunes
 *
 * Local-only playlist storage. AsyncStorage is the source of truth:
 * one index (playlist summaries) plus one record per playlist
 * (metadata and tracks), scoped by local profile. A stored non-guest
 * id from an older build keeps naming its existing scope; otherwise
 * the guest scope is used. Scopes an older build left inside the
 * same profile are consolidated into the active scope on first use
 * (see playlistStoreStorage), so existing playlists stay visible.
 *
 * Implementation is split by concern (storage layer, imported
 * playlists); this module keeps the public API and local operations.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanTrackArtistFields } from './artistService';
import {
  serialized, resolvePlaylistScope, resolveScopeInfo,
  recordKey, sanitize, toMillis, normalizeRecord, loadRecord,
  loadIndex, saveIndex, saveRecord, consolidateLocalPlaylistScopes,
  trackIdentityKeys, sortTracks, newPlaylistId,
} from './playlistStoreStorage';
import {
  saveImportedPlaylist, refreshImportedPlaylist,
} from './playlistImported';

export {
  resolvePlaylistScope, saveImportedPlaylist, refreshImportedPlaylist,
};

// ---------------------------------------------------------------------------
// Local operations (the UI contracts live in musicService/playlistService)
// ---------------------------------------------------------------------------

export async function listLocalPlaylists(userId) {
  const { scope } = await resolveScopeInfo(userId);
  const playlists = await serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const index = await loadIndex(scope);
    return index.playlists
      .filter(entry => !entry.deleted && !entry.importPending)
      .map(entry => ({ ...entry }));
  });
  return { playlists, count: playlists.length };
}

export async function getLocalPlaylistTracks(userId, playlistId, maxResults) {
  const { scope } = await resolveScopeInfo(userId);
  const record = await serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    return loadRecord(scope, playlistId);
  });
  if (!record || record.deleted) return { tracks: [], error: 'Playlist não encontrada.' };
  const tracks = sortTracks(record.tracks);
  return { tracks: Number.isInteger(maxResults) ? tracks.slice(0, maxResults) : tracks };
}

export async function createLocalPlaylist(userId, name, description = '') {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Digite um nome para a playlist.');
  const { scope } = await resolveScopeInfo(userId);
  const now = Date.now();
  const record = await serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const index = await loadIndex(scope);
    const created = normalizeRecord({
      id: newPlaylistId(index),
      name: cleanName,
      description: description || '',
      artworkUrl: '',
      createdAt: now,
      updatedAt: now,
      tracks: [],
    });
    await saveRecord(scope, index, created);
    return created;
  });
  return { success: true, playlistId: record.id };
}

export async function addTrackToLocalPlaylist(userId, playlistId, trackData) {
  const { scope } = await resolveScopeInfo(userId);
  const attempt = () => serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const index = await loadIndex(scope);
    const record = await loadRecord(scope, playlistId);
    if (!record || record.deleted) return null;
    const incoming = cleanTrackArtistFields(sanitize({ ...trackData }));
    incoming.docId = String(incoming.docId || incoming.id || incoming.uri || '');
    if (!incoming.docId) throw new Error('Música inválida.');
    const keys = new Set(trackIdentityKeys(incoming));
    const existing = record.tracks.find(track =>
      trackIdentityKeys(track).some(key => keys.has(key)));
    if (existing) {
      // Duplicate save still merges the version identity:
      // saving while the clip plays updates an entry added
      // earlier as audio (and vice versa), instead of the
      // first save's mode winning forever.
      let changed = false;
      for (const field of ['playedMediaType', 'clipVideoId',
        'audioVideoId', 'counterpart', 'musicVideoType',
        'videoType', 'resultType']) {
        if (incoming[field] && existing[field] !== incoming[field]) {
          existing[field] = incoming[field];
          changed = true;
        }
      }
      if (changed) {
        record.updatedAt = Date.now();
        await saveRecord(scope, index, record);
      }
      return { success: true, duplicated: true, playlistId, trackCount: record.tracks.length };
    }
    const lastAddedAt = record.tracks.reduce(
      (max, track) => Math.max(max, toMillis(track.addedAt) || 0), 0);
    incoming.addedAt = Math.max(Date.now(), lastAddedAt + 1);
    record.tracks.push(incoming);
    if (!record.artworkUrl && incoming.artworkUrl) record.artworkUrl = incoming.artworkUrl;
    record.updatedAt = Date.now();
    await saveRecord(scope, index, record);
    return { success: true, duplicated: false, playlistId, trackCount: record.tracks.length };
  });
  const result = await attempt();
  if (!result) return { success: false, error: 'Playlist não encontrada.' };
  return result;
}

export async function hasTrackInLocalPlaylist(userId, playlistId, trackKeys) {
  const { scope } = await resolveScopeInfo(userId);
  const keys = new Set((trackKeys || []).filter(Boolean).map(String));
  if (!keys.size) return false;
  return serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const record = await loadRecord(scope, playlistId).catch(() => null);
    if (!record || record.deleted) return false;
    return record.tracks.some(track => trackIdentityKeys(track).some(key => keys.has(key)));
  });
}

export async function getLocalPlaylistTrackCount(userId, playlistId) {
  const { scope } = await resolveScopeInfo(userId);
  return serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const index = await loadIndex(scope);
    const entry = index.playlists.find(item => item.id === playlistId && !item.deleted);
    return entry ? entry.trackCount || 0 : 0;
  });
}

export async function removeTrackFromLocalPlaylist(userId, playlistId, trackData) {
  const { scope } = await resolveScopeInfo(userId);
  const keys = new Set(trackIdentityKeys(cleanTrackArtistFields(sanitize({ ...trackData }))));
  if (!keys.size) return { success: false, error: 'Música inválida.' };
  return serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const index = await loadIndex(scope);
    const record = await loadRecord(scope, playlistId);
    if (!record || record.deleted) return { success: false, error: 'Playlist não encontrada.' };
    const at = record.tracks.findIndex(track =>
      trackIdentityKeys(track).some(key => keys.has(key)));
    if (at < 0) {
      return { success: false, error: 'Música não encontrada nesta playlist.' };
    }
    record.tracks.splice(at, 1);
    record.updatedAt = Date.now();
    await saveRecord(scope, index, record);
    return { success: true, playlistId, trackCount: record.tracks.length };
  });
}

export async function deleteLocalPlaylist(userId, playlistId) {
  const { scope } = await resolveScopeInfo(userId);
  await serialized(async () => {
    await consolidateLocalPlaylistScopes(scope);
    const index = await loadIndex(scope);
    await AsyncStorage.removeItem(recordKey(scope, playlistId));
    index.playlists = index.playlists.filter(entry => entry.id !== playlistId);
    await saveIndex(scope, index);
  });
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
  removeTrackFromLocalPlaylist,
  saveImportedPlaylist,
  refreshImportedPlaylist,
};
