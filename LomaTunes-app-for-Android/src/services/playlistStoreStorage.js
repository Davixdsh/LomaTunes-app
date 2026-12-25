/**
 * PlaylistStore storage layer: local profile scopes, the serialized
 * local lock, index/record persistence in AsyncStorage and record
 * normalization. Split from playlistStore; keys and formats unchanged.
 *
 * Playlists are local-only. Older builds also kept copies under a
 * per-account scope inside the same local profile; the first read
 * after updating consolidates those scopes into the profile's local
 * scope (newer record wins, a newer deletion still deletes) and
 * removes the emptied scope keys, so nothing local is lost or left
 * unreachable. Extra profiles only ever consolidate their own scopes.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getUserId } from './userService';
import { profileScopedScope } from './profileService';
import { cleanTrackArtistFields } from './artistService';

const PREFIX = '@loma/playlists/v1/';
export const GUEST_SCOPE = 'guest';
export const IMPORT_TRACK_BATCH = 200;


// Every local read/write goes through one chain. Playlist operations are
// user-driven and infrequent; a single lock keeps index and records
// consistent (including scope consolidation) without deadlocks.
let lockChain = Promise.resolve();
export function serialized(task) {
  const run = lockChain.catch(() => {}).then(task);
  lockChain = run.catch(() => {});
  return run;
}

function isGuestId(value) {
  return !value || value === GUEST_SCOPE || String(value).startsWith('usr_');
}

/**
 * Resolve the local storage scope for a caller-provided user id. A
 * stored non-guest id (kept from an older build) names the scope its
 * playlists already live under; a guest id maps to the guest scope.
 * Local profiles isolate playlists: extra profiles get their own
 * scope namespace, the default profile keeps the legacy scopes.
 */
export async function resolvePlaylistScope(userId) {
  return (await resolveScopeInfo(userId)).scope;
}

export async function resolveScopeInfo(userId) {
  const explicit = userId == null ? '' : String(userId).trim();
  if (explicit && !isGuestId(explicit)) {
    return { scope: profileScopedScope(explicit) };
  }
  try {
    const id = await getUserId();
    if (id && !isGuestId(id)) return { scope: profileScopedScope(String(id)) };
  } catch (_) { /* fall through to guest */ }
  return { scope: profileScopedScope(GUEST_SCOPE) };
}

export function indexKey(scope) {
  return `${PREFIX}${encodeURIComponent(scope)}/index`;
}

export function recordKey(scope, playlistId) {
  return `${PREFIX}${encodeURIComponent(scope)}/playlist/${encodeURIComponent(playlistId)}`;
}

function scopePrefix(scope) {
  return `${PREFIX}${encodeURIComponent(scope)}/playlist/`;
}

/** JSON-safe copy: timestamp-like values become epoch millis. */
export function sanitize(value) {
  if (value == null) return value;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (Array.isArray(value)) return value.map(sanitize);
  if (typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined || typeof entry === 'function') continue;
      result[key] = sanitize(entry);
    }
    return result;
  }
  return value;
}

export function toMillis(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

export function summaryFromRecord(record) {
  return {
    id: record.id,
    name: record.name || '',
    description: record.description || '',
    artworkUrl: record.artworkUrl || '',
    trackCount: Array.isArray(record.tracks) ? record.tracks.length : record.trackCount || 0,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    importSource: record.importSource || null,
    sourceId: record.sourceId || null,
    snapshot: record.snapshot || null,
    importPending: record.importPending === true,
    deleted: record.deleted === true,
  };
}

export function normalizeRecord(raw, playlistId) {
  if (!raw || typeof raw !== 'object') return null;
  // Reading a stored playlist cleans contaminated artists in memory
  // (old saves can carry "M\u00fasica \u2022 X" or the whole subtitle); the
  // stored record itself is only rewritten by the next real save.
  const tracks = Array.isArray(raw.tracks)
    ? raw.tracks.filter(track => track && typeof track === 'object')
      .map(track => cleanTrackArtistFields(track)) : [];
  // Legacy remote-sync bookkeeping never survives a rewrite.
  const { pendingSync, cloudSyncedAt, ...rest } = raw;
  return {
    ...rest,
    id: String(raw.id || playlistId),
    name: raw.name || '',
    description: raw.description || '',
    artworkUrl: raw.artworkUrl || tracks.find(track => track.artworkUrl)?.artworkUrl || '',
    importSource: raw.importSource || null,
    sourceId: raw.sourceId || null,
    snapshot: raw.snapshot || null,
    importPending: raw.importPending === true,
    deleted: raw.deleted === true,
    deletedAt: toMillis(raw.deletedAt),
    createdAt: toMillis(raw.createdAt),
    updatedAt: toMillis(raw.updatedAt),
    tracks,
    trackCount: tracks.length,
  };
}

async function readJson(key) {
  const raw = await AsyncStorage.getItem(key);
  if (raw == null) return { value: null, corrupt: false };
  try {
    return { value: JSON.parse(raw), corrupt: false };
  } catch (_) {
    return { value: null, corrupt: true };
  }
}

export async function loadRecord(scope, playlistId) {
  const { value, corrupt } = await readJson(recordKey(scope, playlistId));
  if (corrupt) throw new Error('A playlist local está corrompida e não foi alterada.');
  return normalizeRecord(value, playlistId);
}

/**
 * Load the index, rebuilding it from the playlist records when it is
 * missing or corrupt so existing playlists are never lost with it.
 * Must be called inside serialized().
 */
export async function loadIndex(scope) {
  const { value, corrupt } = await readJson(indexKey(scope));
  if (value && Array.isArray(value.playlists)) {
    return {
      version: 1,
      playlists: value.playlists.filter(entry => entry && entry.id)
        .map(({ pendingSync, ...entry }) => entry),
    };
  }
  const index = { version: 1, playlists: [] };
  if (typeof AsyncStorage.getAllKeys === 'function') {
    const prefix = scopePrefix(scope);
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(prefix));
    for (const key of keys) {
      try {
        const record = await loadRecord(scope, decodeURIComponent(key.slice(prefix.length)));
        if (record) index.playlists.push(summaryFromRecord(record));
      } catch (_) { /* keep the corrupt record untouched, skip its summary */ }
    }
  }
  if (corrupt || index.playlists.length) await saveIndex(scope, index);
  return index;
}

export async function saveIndex(scope, index) {
  await AsyncStorage.setItem(indexKey(scope), JSON.stringify(index));
}

/** Record first, then index: a crash between them is repaired on rebuild/dedupe. */
export async function saveRecord(scope, index, record) {
  record.trackCount = record.tracks.length;
  await AsyncStorage.setItem(recordKey(scope, record.id), JSON.stringify(record));
  const summary = summaryFromRecord(record);
  const at = index.playlists.findIndex(entry => entry.id === record.id);
  if (at >= 0) index.playlists[at] = summary;
  else index.playlists.push(summary);
  await saveIndex(scope, index);
}

/**
 * Consolidate every other playlist scope belonging to the same local
 * profile into `scope`, once per scope per session. Must be called
 * inside serialized(). Records move only after the target copy is
 * safely written; a corrupt source record is left exactly where it
 * is (and retried on the next launch) instead of being deleted.
 * Deletion tombstones left by older builds are purged: a tombstone
 * newer than the surviving copy still deletes it, an older one does
 * not resurrect anything.
 */
const consolidatedScopes = new Set();

function scopeBelongsToProfile(scope, targetScope) {
  const match = /^profile:([A-Za-z0-9_-]+):/.exec(targetScope);
  if (match) return scope.startsWith(`profile:${match[1]}:`);
  return !scope.startsWith('profile:');
}

export async function consolidateLocalPlaylistScopes(scope) {
  if (consolidatedScopes.has(scope)) return;
  consolidatedScopes.add(scope);
  try {
    await consolidateScopesInto(scope);
  } catch (error) {
    // Never block playlist use on consolidation; retry next operation.
    consolidatedScopes.delete(scope);
    console.warn('[Playlists] Consolidação local pendente:', error?.message);
  }
}

async function consolidateScopesInto(scope) {
  if (typeof AsyncStorage.getAllKeys !== 'function') return;
  const keys = await AsyncStorage.getAllKeys().catch(() => []);
  const scopes = new Set();
  for (const key of keys) {
    if (!String(key).startsWith(PREFIX)) continue;
    const segment = String(key).slice(PREFIX.length).split('/')[0];
    try { scopes.add(decodeURIComponent(segment)); } catch (_) { /* skip */ }
  }
  const sources = [...scopes].filter(other =>
    other !== scope && scopeBelongsToProfile(other, scope));
  const index = await loadIndex(scope);
  let indexChanged = false;
  // Purge this scope's own leftover tombstones.
  for (const entry of [...index.playlists]) {
    if (!entry.deleted) continue;
    await AsyncStorage.removeItem(recordKey(scope, entry.id));
    index.playlists = index.playlists.filter(item => item.id !== entry.id);
    indexChanged = true;
  }
  for (const source of sources) {
    const sourceIndex = await loadIndex(source);
    let sourceClean = true;
    for (const entry of sourceIndex.playlists) {
      const record = await loadRecord(source, entry.id).catch(() => undefined);
      if (record === undefined) { sourceClean = false; continue; }
      if (record) {
        const existing = await loadRecord(scope, entry.id).catch(() => null);
        if (record.deleted) {
          const deletedAt = record.deletedAt || record.updatedAt || 0;
          if (existing && deletedAt >= (existing.updatedAt || 0)) {
            await AsyncStorage.removeItem(recordKey(scope, entry.id));
            index.playlists = index.playlists.filter(item => item.id !== entry.id);
            indexChanged = true;
          }
        } else if (!existing
            || (record.updatedAt || 0) > (existing.updatedAt || 0)) {
          await saveRecord(scope, index, record);
          indexChanged = false; // saveRecord already persisted the index
        }
      }
      await AsyncStorage.removeItem(recordKey(source, entry.id));
    }
    if (sourceClean) await AsyncStorage.removeItem(indexKey(source));
  }
  if (indexChanged) await saveIndex(scope, index);
}

export function trackIdentityKeys(track) {
  return [track?.docId, track?.id, track?.videoId, track?.uri]
    .filter(value => value != null && String(value) !== '')
    .map(String);
}

export function sortTracks(tracks) {
  return tracks
    .map((track, order) => ({ track, order }))
    .sort((a, b) => {
      const position = (a.track.importPosition ?? Number.MAX_SAFE_INTEGER)
        - (b.track.importPosition ?? Number.MAX_SAFE_INTEGER);
      if (position) return position;
      const added = (toMillis(a.track.addedAt) || 0) - (toMillis(b.track.addedAt) || 0);
      return added || a.order - b.order;
    })
    .map(({ track }) => {
      const { docId, ...rest } = track;
      return rest;
    });
}

let idCounter = 0;
export function newPlaylistId(index) {
  let id;
  do {
    idCounter += 1;
    id = `local-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  } while (index.playlists.some(entry => entry.id === id));
  return id;
}
