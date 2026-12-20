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
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { collection, deleteDoc, doc, getDocs, writeBatch } from 'firebase/firestore';
import { getDb, getFirebaseAuth } from '../config/firebase';
import { getUserId } from './userService';
import { profileScopedScope, isDefaultProfile } from './profileService';
import { cleanTrackArtistFields } from './artistService';

const PREFIX = '@loma/playlists/v1/';
const GUEST_SCOPE = 'guest';
const MIGRATION_WAIT_MS = 4000;
const SYNC_TRACK_BATCH = 200;

// Every local read/write goes through one chain. Playlist operations are
// user-driven and infrequent; a single lock keeps index and records
// consistent (including the guest -> account move) without deadlocks.
// Network work (migration fetch, sync push) happens outside the lock.
let lockChain = Promise.resolve();
function serialized(task) {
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

async function resolveScopeInfo(userId) {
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

function indexKey(scope) {
  return `${PREFIX}${encodeURIComponent(scope)}/index`;
}

function recordKey(scope, playlistId) {
  return `${PREFIX}${encodeURIComponent(scope)}/playlist/${encodeURIComponent(playlistId)}`;
}

function scopePrefix(scope) {
  return `${PREFIX}${encodeURIComponent(scope)}/playlist/`;
}

/** JSON-safe copy: Firestore timestamps become epoch millis. */
function sanitize(value) {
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

function toMillis(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function summaryFromRecord(record) {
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

function normalizeRecord(raw, playlistId) {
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

async function loadRecord(scope, playlistId) {
  const { value, corrupt } = await readJson(recordKey(scope, playlistId));
  if (corrupt) throw new Error('A playlist local está corrompida e não foi alterada.');
  return normalizeRecord(value, playlistId);
}

/**
 * Load the index, rebuilding it from the playlist records when it is
 * missing or corrupt so existing playlists are never lost with it.
 * Must be called inside serialized().
 */
async function loadIndex(scope) {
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

async function saveIndex(scope, index) {
  await AsyncStorage.setItem(indexKey(scope), JSON.stringify(index));
}

/** Record first, then index: a crash between them is repaired on rebuild/dedupe. */
async function saveRecord(scope, index, record) {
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
async function mergeGuestIntoScope(scope, authUid) {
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

function trackIdentityKeys(track) {
  return [track?.docId, track?.id, track?.videoId, track?.uri]
    .filter(value => value != null && String(value) !== '')
    .map(String);
}

function sortTracks(tracks) {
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
function newPlaylistId(index) {
  let id;
  do {
    idCounter += 1;
    id = `local-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  } while (index.playlists.some(entry => entry.id === id));
  return id;
}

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

// ---------------------------------------------------------------------------
// One-time cloud -> local migration
// ---------------------------------------------------------------------------

const migrationPromises = new Map();

export async function ensureCloudMigration(userId, { waitMs = 0 } = {}) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  if (scope === GUEST_SCOPE || authUid !== scope) {
    return { migrated: 0, skipped: 0, reason: 'no-session' };
  }
  const done = await serialized(async () => {
    const index = await loadIndex(scope);
    return index.cloudMigratedFor === scope && !!index.cloudMigratedAt;
  });
  if (done) return { migrated: 0, skipped: 0, reason: 'already-migrated' };

  if (!migrationPromises.has(scope)) {
    const run = migrateCloudPlaylists(scope)
      .catch(error => {
        console.warn('[Playlists] Migração da nuvem pendente:', error?.code || error?.message);
        return { migrated: 0, skipped: 0, error: error?.message || 'migration-failed' };
      })
      .finally(() => migrationPromises.delete(scope));
    migrationPromises.set(scope, run);
  }
  const promise = migrationPromises.get(scope);
  if (!waitMs) return promise;
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve({ migrated: 0, skipped: 0, reason: 'background' }), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function migrateCloudPlaylists(scope) {
  const db = getDb();
  const snapshot = await getDocs(collection(db, 'users', scope, 'Playlists'));
  const cloudPlaylists = [];
  snapshot.forEach(docSnap => cloudPlaylists.push({ id: docSnap.id, data: docSnap.data() || {} }));

  // Fetch everything before touching local storage: any failure leaves
  // local playlists exactly as they were and migration retries later.
  const fetched = [];
  for (let start = 0; start < cloudPlaylists.length; start += 5) {
    const batch = cloudPlaylists.slice(start, start + 5);
    fetched.push(...await Promise.all(batch.map(async ({ id, data }) => {
      const tracksSnapshot = await getDocs(
        collection(db, 'users', scope, 'Playlists', id, 'Tracks'));
      const tracks = [];
      tracksSnapshot.forEach(trackSnap => {
        tracks.push(sanitize({ ...trackSnap.data(), docId: trackSnap.id }));
      });
      return { id, data, tracks };
    })));
  }

  const result = await serialized(async () => {
    const index = await loadIndex(scope);
    let migrated = 0;
    let skipped = 0;
    for (const { id, data, tracks } of fetched) {
      const existing = await loadRecord(scope, id).catch(() => null);
      if (existing) {
        // Local copy (or tombstone) wins; never resurrect or overwrite.
        skipped += 1;
        continue;
      }
      const record = normalizeRecord({
        id,
        name: data.name || '',
        description: data.description || '',
        artworkUrl: data.artworkUrl || '',
        importSource: data.importSource || null,
        sourceId: data.sourceId || null,
        snapshot: data.snapshot || null,
        importPending: data.importPending === true,
        pendingSync: false,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt || data.createdAt,
        tracks,
      });
      await saveRecord(scope, index, record);
      migrated += 1;
    }
    index.cloudMigratedAt = Date.now();
    index.cloudMigratedFor = scope;
    await saveIndex(scope, index);
    return { migrated, skipped };
  });
  schedulePlaylistSync(scope);
  return result;
}

// ---------------------------------------------------------------------------
// Background local -> cloud sync of pendingSync playlists, in batches
// ---------------------------------------------------------------------------

const syncPromises = new Map();
const syncScheduled = new Set();

export function schedulePlaylistSync(userId) {
  resolveScopeInfo(userId).then(({ scope, authUid }) => {
    if (scope === GUEST_SCOPE || authUid !== scope || syncScheduled.has(scope)) return;
    syncScheduled.add(scope);
    Promise.resolve()
      .then(() => syncPendingPlaylists(scope))
      .catch(() => {})
      .finally(() => syncScheduled.delete(scope));
  }).catch(() => {});
}

export async function syncPendingPlaylists(userId) {
  const { scope, authUid } = await resolveScopeInfo(userId);
  if (scope === GUEST_SCOPE || authUid !== scope) {
    return { synced: 0, failed: 0, reason: 'no-session' };
  }
  if (syncPromises.has(scope)) return syncPromises.get(scope);
  const run = pushPendingPlaylists(scope)
    .catch(error => ({ synced: 0, failed: 1, error: error?.message || 'sync-failed' }))
    .finally(() => syncPromises.delete(scope));
  syncPromises.set(scope, run);
  return run;
}

function cloudTrackData(track) {
  const { docId, ...rest } = sanitize(cleanTrackArtistFields(track));
  if (typeof rest.addedAt === 'number') rest.addedAt = new Date(rest.addedAt).toISOString();
  return rest;
}

async function pushPlaylistToCloud(db, scope, record) {
  const playlistRef = doc(db, 'users', scope, 'Playlists', record.id);
  if (record.deleted) {
    for (let start = 0; start < record.tracks.length; start += SYNC_TRACK_BATCH) {
      const batch = writeBatch(db);
      for (const track of record.tracks.slice(start, start + SYNC_TRACK_BATCH)) {
        batch.delete(doc(playlistRef, 'Tracks', String(track.docId || track.id || track.uri)));
      }
      await batch.commit();
    }
    await deleteDoc(playlistRef);
    return;
  }
  const metadata = {
    name: record.name,
    description: record.description || '',
    artworkUrl: record.artworkUrl || '',
    trackCount: record.tracks.length,
    importSource: record.importSource || null,
    sourceId: record.sourceId || null,
    snapshot: record.snapshot || null,
    importPending: false,
    createdAt: record.createdAt ? new Date(record.createdAt).toISOString() : new Date().toISOString(),
    updatedAt: new Date(record.updatedAt || Date.now()).toISOString(),
  };
  // Metadata rides in the first batch; every batch stays well under the
  // Firestore 500-operation limit and retries are idempotent.
  for (let start = 0; start < Math.max(record.tracks.length, 1); start += SYNC_TRACK_BATCH) {
    const batch = writeBatch(db);
    if (start === 0) batch.set(playlistRef, metadata, { merge: true });
    for (const track of record.tracks.slice(start, start + SYNC_TRACK_BATCH)) {
      batch.set(
        doc(playlistRef, 'Tracks', String(track.docId || track.id || track.uri)),
        cloudTrackData(track),
      );
    }
    await batch.commit();
  }
}

async function pushPendingPlaylists(scope) {
  const pendingIds = await serialized(async () => {
    const index = await loadIndex(scope);
    return index.playlists.filter(entry => entry.pendingSync).map(entry => entry.id);
  });
  let synced = 0;
  let failed = 0;
  for (const playlistId of pendingIds) {
    const record = await serialized(() => loadRecord(scope, playlistId).catch(() => null));
    if (!record || !record.pendingSync) continue;
    try {
      await pushPlaylistToCloud(getDb(), scope, record);
    } catch (error) {
      // Offline or rejected: keep pendingSync and every local byte.
      console.warn('[Playlists] Sincronização pendente:', error?.code || error?.message);
      failed += 1;
      break;
    }
    await serialized(async () => {
      const index = await loadIndex(scope);
      const current = await loadRecord(scope, playlistId).catch(() => null);
      if (!current) return;
      if (current.updatedAt !== record.updatedAt || current.deleted !== record.deleted) {
        return; // changed while syncing: stays pending for the next round
      }
      if (current.deleted) {
        await AsyncStorage.removeItem(recordKey(scope, playlistId));
        index.playlists = index.playlists.filter(entry => entry.id !== playlistId);
        await saveIndex(scope, index);
      } else {
        current.pendingSync = false;
        current.cloudSyncedAt = Date.now();
        await saveRecord(scope, index, current);
      }
    });
    synced += 1;
  }
  return { synced, failed };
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
