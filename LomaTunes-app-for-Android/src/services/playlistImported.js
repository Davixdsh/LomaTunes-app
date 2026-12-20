/**
 * Imported public playlists in the local store: deterministic-id save
 * and in-place refresh from the source snapshot. Split from
 * playlistStore; local-only tracks survive a refresh as before.
 */

import { cleanTrackArtistFields } from './artistService';
import {
  SYNC_TRACK_BATCH, serialized, resolveScopeInfo, sanitize,
  summaryFromRecord, normalizeRecord, loadRecord, loadIndex, saveIndex,
  saveRecord, mergeGuestIntoScope, trackIdentityKeys, sortTracks,
} from './playlistStoreStorage';
import { schedulePlaylistSync } from './playlistCloudSync';

/**
 * Save an imported public playlist locally. The deterministic playlist
 * id (source + source id + track snapshot) makes re-importing the same
 * snapshot a no-op; a tombstone or a partial legacy import is completed
 * instead of duplicated.
 */
export async function saveImportedPlaylist({
  userId, playlistId, name, description = '', artworkUrl = '',
  importSource = null, sourceId = null, snapshot = null, tracks, onSaving,
}) {
  if (!playlistId || !Array.isArray(tracks) || !tracks.length) {
    throw new Error('A plataforma não retornou uma lista de faixas válida.');
  }
  const { scope, authUid } = await resolveScopeInfo(userId);
  const now = Date.now();
  const prepared = [];
  const seen = new Set();
  for (let start = 0; start < tracks.length; start += SYNC_TRACK_BATCH) {
    for (let i = start; i < Math.min(start + SYNC_TRACK_BATCH, tracks.length); i++) {
      const track = cleanTrackArtistFields(sanitize({ ...tracks[i] }));
      const baseKey = String(track.docId || track.id || track.uri || i);
      track.docId = seen.has(baseKey) ? `${baseKey}-${i}` : baseKey;
      seen.add(baseKey);
      track.videoId = track.videoId || track.id;
      track.importPosition = i;
      track.addedAt = now + i;
      prepared.push(track);
    }
    onSaving?.(Math.min(start + SYNC_TRACK_BATCH, tracks.length), tracks.length);
  }
  const result = await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    const existing = await loadRecord(scope, playlistId);
    if (existing && !existing.deleted && !existing.importPending) {
      // Repair a missing index entry (crash between record and index).
      if (!index.playlists.some(entry => entry.id === playlistId)) {
        index.playlists.push(summaryFromRecord(existing));
        await saveIndex(scope, index);
      }
      return { playlistId, name: existing.name, count: existing.tracks.length, existing: true };
    }
    const record = normalizeRecord({
      id: playlistId,
      name: name || existing?.name || 'Playlist importada',
      description,
      artworkUrl: artworkUrl || prepared.find(track => track.artworkUrl)?.artworkUrl || '',
      importSource,
      sourceId,
      snapshot,
      importPending: false,
      deleted: false,
      deletedAt: null,
      pendingSync: true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      tracks: prepared,
    });
    await saveRecord(scope, index, record);
    return { playlistId, name: record.name, count: prepared.length, existing: false };
  });
  schedulePlaylistSync(userId);
  return result;
}

/**
 * Refresh an imported playlist from its source snapshot, in place (same
 * local id, so queues/downloads keep pointing at it). The source order
 * wins for the tracks it still lists, but nothing local is ever deleted:
 * tracks added by hand or removed upstream stay, appended after the
 * source tracks. A failed/absent record leaves local data untouched.
 */
export async function refreshImportedPlaylist({
  userId, playlistId, name, artworkUrl = '', snapshot = null, tracks,
}) {
  if (!playlistId || !Array.isArray(tracks) || !tracks.length) {
    throw new Error('A plataforma não retornou uma lista de faixas válida.');
  }
  const { scope, authUid } = await resolveScopeInfo(userId);
  const now = Date.now();
  const result = await serialized(async () => {
    await mergeGuestIntoScope(scope, authUid);
    const index = await loadIndex(scope);
    const record = await loadRecord(scope, playlistId);
    if (!record || record.deleted || record.importPending) {
      return { updated: false, reason: 'not-found', count: 0, addedTracks: [] };
    }
    if (snapshot && record.snapshot === snapshot) {
      return { updated: false, reason: 'unchanged', count: record.tracks.length, addedTracks: [] };
    }
    const unused = [...record.tracks];
    const merged = [];
    const addedTracks = [];
    const seenDocIds = new Set();
    tracks.forEach((rawTrack, position) => {
      const incoming = cleanTrackArtistFields(sanitize({ ...rawTrack }));
      const keys = new Set(trackIdentityKeys(incoming));
      const at = unused.findIndex(track =>
        trackIdentityKeys(track).some(key => keys.has(key)));
      const existing = at >= 0 ? unused.splice(at, 1)[0] : null;
      const baseKey = String(existing?.docId || incoming.docId || incoming.id || incoming.uri || position);
      const docId = seenDocIds.has(baseKey) ? `${baseKey}-${position}` : baseKey;
      seenDocIds.add(baseKey);
      const track = cleanTrackArtistFields({
        ...existing,
        ...incoming,
        // A refreshed copy without an artist must not erase the
        // artist already stored locally.
        artist: incoming.artist || existing?.artist || '',
        artists: incoming.artists?.length ? incoming.artists : existing?.artists,
        docId,
        videoId: incoming.videoId || incoming.id || existing?.videoId,
        importPosition: position,
        addedAt: existing?.addedAt ?? now + position,
      });
      merged.push(track);
      if (!existing) addedTracks.push(track);
    });
    // Local-only tracks survive the refresh, after the source tracks,
    // keeping their previous relative order.
    sortTracks(unused).forEach((track, offset) => {
      merged.push({ ...track, importPosition: tracks.length + offset });
    });
    record.tracks = merged;
    if (name) record.name = name;
    if (artworkUrl) record.artworkUrl = artworkUrl;
    record.snapshot = snapshot || record.snapshot;
    record.updatedAt = now;
    record.pendingSync = true;
    await saveRecord(scope, index, record);
    return { updated: true, count: merged.length, addedTracks };
  });
  if (result.updated) schedulePlaylistSync(userId);
  return result;
}
