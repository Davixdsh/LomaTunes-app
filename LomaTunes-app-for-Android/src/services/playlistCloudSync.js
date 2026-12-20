/**
 * PlaylistStore cloud layer: one-time Firestore -> local migration and
 * background local -> Firestore sync of pendingSync playlists. Split
 * from playlistStore; a failed migration/sync never deletes or
 * overwrites local data, and tombstones are honored as before.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { collection, deleteDoc, doc, getDocs, writeBatch } from 'firebase/firestore';
import { getDb } from '../config/firebase';
import { cleanTrackArtistFields } from './artistService';
import {
  GUEST_SCOPE, SYNC_TRACK_BATCH, serialized, resolveScopeInfo, recordKey,
  sanitize, normalizeRecord, loadRecord, loadIndex,
  saveIndex, saveRecord,
} from './playlistStoreStorage';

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
