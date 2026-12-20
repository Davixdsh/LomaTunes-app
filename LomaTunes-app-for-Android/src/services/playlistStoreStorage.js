/**
 * PlaylistStore storage layer: account/profile scopes, the serialized
 * local lock, index/record persistence in AsyncStorage and record
 * normalization. Split from playlistStore; keys and formats unchanged.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getFirebaseAuth } from '../config/firebase';
import { getUserId } from './userService';
import { profileScopedScope, isDefaultProfile } from './profileService';
import { cleanTrackArtistFields } from './artistService';

const PREFIX = '@loma/playlists/v1/';
export const GUEST_SCOPE = 'guest';
export const SYNC_TRACK_BATCH = 200;


// Every local read/write goes through one chain. Playlist operations are
// user-driven and infrequent; a single lock keeps index and records
// consistent (including the guest -> account move) without deadlocks.
// Network work (migration fetch, sync push) happens outside the lock.
let lockChain = Promise.resolve();
export function serialized(task) {
  const run = lockChain.catch(() => {}).then(task);
  lockChain = run.catch(() => {});
  return run;
}

let firebaseUnavailable = false;
function currentAuthUid() {
  if (firebaseUnavailable) return null;
  try {
    return getFirebaseAuth().currentUser?.uid || null;
  } catch (_) {
    // No Firebase configuration (guest-only build): remember it instead
    // of retrying (and logging) on every playlist operation.
    firebaseUnavailable = true;
    return null;
  }
}

function isGuestId(value) {
  return !value || value === GUEST_SCOPE || String(value).startsWith('usr_');
}

/**
 * Resolve the storage scope for a caller-provided user id. An explicit
 * account uid is respected; a guest/anonymous local id maps to the
 * signed-in uid when a session exists, otherwise to the guest scope.
 */
export async function resolvePlaylistScope(userId) {
  return (await resolveScopeInfo(userId)).scope;
}

export async function resolveScopeInfo(userId) {
  const explicit = userId == null ? '' : String(userId).trim();
  const authUid = currentAuthUid();
  // Local profiles isolate playlists: extra profiles get their own
  // scope namespace and stay local-only (authUid null), so the same
  // Firebase account can never merge two profiles' playlists through
  // the cloud. The default profile keeps the legacy scopes.
  const localOnly = !isDefaultProfile();
  const scoped = (scope) => profileScopedScope(scope);
  if (explicit && !isGuestId(explicit)) {
    return { scope: scoped(explicit), authUid: localOnly ? null : authUid };
  }
  if (authUid && !localOnly) return { scope: authUid, authUid };
  if (explicit) return { scope: scoped(GUEST_SCOPE), authUid: null };
  try {
    const id = await getUserId();
    if (id && !isGuestId(id)) return { scope: scoped(String(id)), authUid: null };
  } catch (_) { /* fall through to guest */ }
  return { scope: scoped(GUEST_SCOPE), authUid: null };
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

/** JSON-safe copy: Firestore timestamps become epoch millis. */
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
    pendingSync: record.pendingSync === true,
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
  return {
    ...raw,
    id: String(raw.id || playlistId),
    name: raw.name || '',
    description: raw.description || '',
    artworkUrl: raw.artworkUrl || tracks.find(track => track.artworkUrl)?.artworkUrl || '',
    importSource: raw.importSource || null,
    sourceId: raw.sourceId || null,
    snapshot: raw.snapshot || null,
    importPending: raw.importPending === true,
    deleted: raw.deleted === true,
    deletedAt: raw.deletedAt ?? null,
    pendingSync: raw.pendingSync === true,
    createdAt: toMillis(raw.createdAt),
    updatedAt: toMillis(raw.updatedAt),
    cloudSyncedAt: toMillis(raw.cloudSyncedAt),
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
      cloudMigratedAt: value.cloudMigratedAt ?? null,
      cloudMigratedFor: value.cloudMigratedFor ?? null,
      playlists: value.playlists.filter(entry => entry && entry.id),
    };
  }
  const index = { version: 1, cloudMigratedAt: null, cloudMigratedFor: null, playlists: [] };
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
 * Move guest playlists into the signed-in account scope. Tombstones are
 * dropped (they only ever referred to the guest copy); on an id conflict
 * the account copy wins. Must be called inside serialized().
 */
export async function mergeGuestIntoScope(scope, authUid) {
  const guestScope = profileScopedScope(GUEST_SCOPE);
  if (scope === guestScope || authUid !== scope) return;
  const guestIndex = await loadIndex(guestScope);
  if (!guestIndex.playlists.length) return;
  const index = await loadIndex(scope);
  for (const entry of guestIndex.playlists) {
    const guestRecord = await loadRecord(guestScope, entry.id).catch(() => null);
    if (guestRecord && !guestRecord.deleted) {
      const existing = await loadRecord(scope, entry.id).catch(() => null);
      if (!existing) {
        await saveRecord(scope, index, { ...guestRecord, pendingSync: true, updatedAt: Date.now() });
      }
    }
    await AsyncStorage.removeItem(recordKey(guestScope, entry.id));
  }
  await AsyncStorage.removeItem(indexKey(guestScope));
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
