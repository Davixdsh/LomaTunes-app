'use strict';
/* Pure offline-first playlist store + artwork tests.
 * AsyncStorage/Firebase/native bridge are controlled doubles; the real
 * playlistStore, playlistImport and artworkUrl modules run unmodified.
 * Run: node --experimental-vm-modules --test tests/playlist-store.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const track = (id, extra = {}) => ({
  docId: id, id, videoId: id, title: 'Faixa ' + id, artist: 'Artista',
  uri: 'https://www.youtube.com/watch?v=' + id, artworkUrl: '', ...extra,
});

// Real sibling modules (playlistStoreStorage/CloudSync/Imported) load
// recursively and share one instance per fixture, so their module
// state (the serialized lock) is the same one the facade uses; only
// the listed imports are doubles.
async function loadModule(file, mocks) {
  return (await loadModuleObject(file, mocks, new Map())).namespace;
}

async function loadModuleObject(file, mocks, cache) {
  if (cache.has(file)) return cache.get(file);
  const module = new vm.SourceTextModule(
    readFileSync(path.join(__dirname, '..', file), 'utf8'));
  cache.set(file, module);
  await module.link(async name => {
    if (name in mocks) {
      const values = mocks[name];
      return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      });
    }
    if (name.startsWith('.')) {
      const sibling = path.join(path.dirname(file),
        name.endsWith('.js') ? name : `${name}.js`);
      return loadModuleObject(sibling, mocks, cache);
    }
    throw new Error(`Unmocked import ${name} from ${file}`);
  });
  await module.evaluate();
  return module;
}

async function fixture(options = {}) {
  const stored = new Map(options.stored || []);
  const cloud = new Map(Object.entries(options.cloud || {}));
  const events = [];
  const state = {
    auth: { currentUser: options.authUser || null },
    failSync: !!options.failSync,
    failCloudRead: !!options.failCloudRead,
    failSetItem: null,
    batches: 0,
    cloudReads: 0,
    playlist: options.playlist || null,
    delayStorage: !!options.delayStorage,
  };
  const maybeDelay = async () => {
    if (state.delayStorage) await new Promise(r => setTimeout(r, Math.random() * 3));
  };
  const storage = {
    getItem: async key => { await maybeDelay(); return stored.get(key) ?? null; },
    setItem: async (key, value) => {
      await maybeDelay();
      if (state.failSetItem && state.failSetItem(key)) throw new Error('storage unavailable');
      events.push('set:' + key);
      stored.set(key, value);
    },
    removeItem: async key => { stored.delete(key); },
    getAllKeys: async () => [...stored.keys()],
    multiRemove: async keys => keys.forEach(key => stored.delete(key)),
  };
  const ref = (...parts) => parts.filter(part => part && typeof part === 'string').join('/');
  const firestore = {
    collection: ref,
    doc: ref,
    getDocs: async parent => {
      state.cloudReads += 1;
      if (state.failCloudRead) throw new Error('offline');
      const docs = [...cloud.entries()]
        .filter(([key]) => key.startsWith(parent + '/') && !key.slice(parent.length + 1).includes('/'))
        .map(([key, data]) => ({ id: key.slice(parent.length + 1), data: () => data }));
      return { docs, size: docs.length, forEach: fn => docs.forEach(fn) };
    },
    writeBatch: () => {
      const ops = [];
      return {
        set: (key, data) => ops.push(() => cloud.set(key, { ...cloud.get(key), ...data })),
        delete: key => ops.push(() => cloud.delete(key)),
        commit: async () => {
          state.batches += 1;
          if (state.failSync) throw new Error('offline');
          ops.forEach(op => op());
        },
      };
    },
    deleteDoc: async key => {
      if (state.failSync) throw new Error('offline');
      cloud.delete(key);
    },
  };
  const artistService = await loadModule('src/services/artistService.js', {});
  const store = await loadModule('src/services/playlistStore.js', {
    '@react-native-async-storage/async-storage': { default: storage },
    'firebase/firestore': firestore,
    '../config/firebase': {
      getDb: () => ({}),
      getFirebaseAuth: () => state.auth,
    },
    './userService': {
      getUserId: async () => state.auth.currentUser?.uid || 'usr_guestlocal',
    },
    './profileService': {
      profileScopedScope: scope => scope,
      isDefaultProfile: () => true,
    },
    './artistService': artistService,
  });
  const importer = await loadModule('src/services/playlistImport.js', {
    '../native/YtDlpBridge': {
      readPublicPlaylist: async () => {
        events.push('read-public');
        if (!state.playlist) throw new Error('no fixture playlist');
        return state.playlist;
      },
    },
    './playlistStore': store,
    './recommendationProfileService': { recordRecommendationSignals: async () => null },
  });
  const artwork = await loadModule('src/utils/artworkUrl.js', {});
  const indexOf = scope => JSON.parse(
    stored.get(`@loma/playlists/v1/${scope}/index`) || '{"playlists":[]}');
  const recordOf = (scope, id) => JSON.parse(
    stored.get(`@loma/playlists/v1/${scope}/playlist/${id}`) || 'null');
  return { store, importer, artwork, stored, cloud, events, state, indexOf, recordOf };
}

test('guest playlists are fully local: create, dedupe, list, tracks, delete', async () => {
  const { store, stored, state } = await fixture();
  const created = await store.createLocalPlaylist('usr_guestlocal', 'Favoritas');
  assert.equal(created.success, true);
  const added = await store.addTrackToLocalPlaylist(
    'usr_guestlocal', created.playlistId, track('abcdefghijk'));
  assert.equal(added.duplicated, false);
  const again = await store.addTrackToLocalPlaylist(
    'usr_guestlocal', created.playlistId, track('abcdefghijk'));
  assert.equal(again.duplicated, true);
  assert.equal(again.trackCount, 1);

  const { playlists } = await store.listLocalPlaylists('usr_guestlocal');
  assert.equal(playlists.length, 1);
  assert.equal(playlists[0].name, 'Favoritas');
  assert.equal(playlists[0].trackCount, 1);
  assert.equal(state.cloudReads, 0, 'guest listing must not touch Firebase');

  const { tracks } = await store.getLocalPlaylistTracks('usr_guestlocal', created.playlistId);
  assert.equal(tracks[0].id, 'abcdefghijk');
  assert.equal(tracks[0].docId, undefined);
  assert.equal(await store.hasTrackInLocalPlaylist(
    'usr_guestlocal', created.playlistId, ['abcdefghijk']), true);
  assert.equal(await store.getLocalPlaylistTrackCount(
    'usr_guestlocal', created.playlistId), 1);

  await store.deleteLocalPlaylist('usr_guestlocal', created.playlistId);
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).count, 0);
  assert.equal([...stored.keys()].filter(k => k.includes('/playlist/')).length, 0,
    'guest delete purges immediately (no cloud copy to tombstone)');
});

test('account scopes are isolated; guest playlists move into the account on sign-in', async () => {
  const { store, state } = await fixture();
  const mine = await store.createLocalPlaylist('user-A', 'Da conta A');
  await store.addTrackToLocalPlaylist('user-A', mine.playlistId, track('abcdefghijk'));
  assert.equal((await store.listLocalPlaylists('user-B')).count, 0);
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).count, 0);

  const guest = await store.createLocalPlaylist('usr_guestlocal', 'Do visitante');
  state.auth.currentUser = { uid: 'user-A' };
  const names = (await store.listLocalPlaylists('usr_guestlocal')).playlists.map(p => p.name);
  assert.deepEqual(names.sort(), ['Da conta A', 'Do visitante']);
  assert.equal(guest.success, true);
  // The guest copy moved: another account must not inherit it.
  state.auth.currentUser = { uid: 'user-B' };
  assert.equal((await store.listLocalPlaylists('user-B')).count, 0);
  state.auth.currentUser = null;
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).count, 0);
});

test('concurrent adds are serialized without losing tracks', async () => {
  const { store } = await fixture({ delayStorage: true });
  const { playlistId } = await store.createLocalPlaylist('usr_guestlocal', 'Corrida');
  const ids = Array.from({ length: 20 }, (_, i) => String(i).padStart(11, '0'));
  await Promise.all(ids.map(id =>
    store.addTrackToLocalPlaylist('usr_guestlocal', playlistId, track(id))));
  const { tracks } = await store.getLocalPlaylistTracks('usr_guestlocal', playlistId);
  assert.equal(tracks.length, 20);
  assert.equal(new Set(tracks.map(t => t.id)).size, 20);
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).playlists[0].trackCount, 20);
});

test('import reads the public playlist first, saves locally, dedupes by snapshot', async () => {
  const tracks = [];
  for (let i = 0; i < 405; i++) {
    tracks.push({ id: String(i % 400).padStart(11, '0'), title: 'Faixa ' + i,
      artist: 'Artista', artworkUrl: 'https://i.ytimg.com/vi/x/hqdefault.jpg' });
  }
  const { importer, store, events, state } = await fixture({
    playlist: { success: true, name: 'Importada', skipped: 2,
      snapshot: 'a'.repeat(64), artworkUrl: 'https://lh3.googleusercontent.com/cover=w544-h544',
      tracks },
  });
  const progress = [];
  const result = await importer.importPlaylist('youtube', 'PL01234567890',
    (done, total) => progress.push([done, total]));
  assert.equal(events[0], 'read-public', 'public read happens before any local write');
  assert.equal(state.cloudReads, 0, 'import does not need Firebase');
  assert.equal(result.count, 405);
  assert.equal(result.existing, false);
  assert.deepEqual(progress.at(-1), [405, 405]);

  const { playlists } = await store.listLocalPlaylists('usr_guestlocal');
  assert.equal(playlists.length, 1);
  assert.equal(playlists[0].artworkUrl, 'https://lh3.googleusercontent.com/cover=w544-h544');
  assert.equal(playlists[0].trackCount, 405);
  const { tracks: saved } = await store.getLocalPlaylistTracks('usr_guestlocal', result.playlistId);
  assert.equal(saved.length, 405);
  assert.equal(saved[400].id, '00000000000', 'repeats keep order and identity');
  assert.equal(saved[400].importPosition, 400);

  const again = await importer.importPlaylist('youtube', 'PL01234567890');
  assert.equal(again.existing, true);
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).count, 1);
});

test('cloud playlists migrate to local once; local edits and tombstones win', async () => {
  const cloud = {
    'users/user-A/Playlists/cloud-1': { name: 'Da nuvem', trackCount: 1,
      artworkUrl: '', createdAt: { toMillis: () => 1000 } },
    'users/user-A/Playlists/cloud-1/Tracks/abcdefghijk': {
      id: 'abcdefghijk', title: 'Antiga', artist: 'Artista',
      uri: 'https://www.youtube.com/watch?v=abcdefghijk', addedAt: { toMillis: () => 1000 } },
  };
  const { store, cloud: cloudMap, state, recordOf } = await fixture({
    authUser: { uid: 'user-A' }, cloud,
  });
  const first = await store.listLocalPlaylists('user-A');
  assert.deepEqual(first.playlists.map(p => p.name), ['Da nuvem']);
  assert.equal(first.playlists[0].trackCount, 1);
  const { tracks } = await store.getLocalPlaylistTracks('user-A', 'cloud-1');
  assert.equal(tracks[0].title, 'Antiga');

  // A playlist appearing in the cloud later is not re-migrated.
  cloudMap.set('users/user-A/Playlists/cloud-2', { name: 'Nova na nuvem', trackCount: 0 });
  assert.equal((await store.listLocalPlaylists('user-A')).count, 1);
  assert.equal((await store.ensureCloudMigration('user-A')).reason, 'already-migrated');

  // Deleting keeps a tombstone while sync cannot reach the cloud, and
  // the tombstone blocks any resurrection.
  state.failSync = true;
  await store.deleteLocalPlaylist('user-A', 'cloud-1');
  await tick(); await tick();
  assert.equal((await store.listLocalPlaylists('user-A')).count, 0);
  assert.equal(recordOf('user-A', 'cloud-1').deleted, true);
  assert.equal(recordOf('user-A', 'cloud-1').pendingSync, true);
});

test('migration failure keeps local playlists and retries on a later load', async () => {
  const { store, state } = await fixture({
    authUser: { uid: 'user-A' },
    failCloudRead: true,
    cloud: { 'users/user-A/Playlists/cloud-1': { name: 'Da nuvem', trackCount: 0 } },
  });
  const created = await store.createLocalPlaylist('user-A', 'Local');
  assert.equal(created.success, true);
  const during = await store.listLocalPlaylists('user-A');
  assert.deepEqual(during.playlists.map(p => p.name), ['Local'],
    'offline migration failure never hides local playlists');
  state.failCloudRead = false;
  const after = await store.listLocalPlaylists('user-A');
  assert.deepEqual(after.playlists.map(p => p.name).sort(), ['Da nuvem', 'Local']);
});

test('pendingSync pushes in batches; failure keeps local data, success clears pending', async () => {
  const tracks = Array.from({ length: 405 }, (_, i) => ({
    id: String(i).padStart(11, '0'), title: 'Faixa ' + i, artist: 'Artista',
  }));
  const { importer, store, cloud, state, recordOf } = await fixture({
    authUser: { uid: 'user-A' },
    failSync: true,
    playlist: { success: true, name: 'Grande', skipped: 0,
      snapshot: 'b'.repeat(64), tracks },
  });
  const result = await importer.importPlaylist('youtubeMusic', 'PL01234567890');
  await tick(); await tick();
  assert.equal(recordOf('user-A', result.playlistId).pendingSync, true,
    'failed background sync keeps the playlist pending');
  assert.equal((await store.listLocalPlaylists('user-A')).count, 1,
    'failed sync never deletes the local playlist');
  assert.equal(cloud.size, 0);

  state.failSync = false;
  state.batches = 0;
  const synced = await store.syncPendingPlaylists('user-A');
  assert.deepEqual(synced, { synced: 1, failed: 0 });
  assert.ok(state.batches >= 3, `405 tracks sync in batches (got ${state.batches})`);
  const cloudTracks = [...cloud.keys()].filter(k => k.includes('/Tracks/'));
  assert.equal(cloudTracks.length, 405);
  assert.equal(recordOf('user-A', result.playlistId).pendingSync, false);

  // Tombstone sync deletes the cloud copy and only then purges local.
  await store.deleteLocalPlaylist('user-A', result.playlistId);
  await tick(); await tick(); await tick();
  assert.equal(recordOf('user-A', result.playlistId), null);
  assert.equal([...cloud.keys()].filter(k => k.includes(result.playlistId)).length, 0);
});

test('artwork upgrade targets 1080 in the player and a moderate 512 in lists', async () => {
  const { artwork } = await fixture();
  const { upgradeArtworkUrl, buildArtworkCandidates, pickLargestArtworkUrl } = artwork;
  assert.equal(
    upgradeArtworkUrl('https://lh3.googleusercontent.com/abc=w120-h90-l90-rj', 1080),
    'https://lh3.googleusercontent.com/abc=w1080-h810-l90-rj');
  assert.equal(
    upgradeArtworkUrl('https://lh3.googleusercontent.com/abc=w544-h544', 512), null,
    'already at/above target stays untouched');
  assert.equal(
    upgradeArtworkUrl('https://yt3.ggpht.com/abc=s176-c-k-c0x00ffffff-no-rj', 512),
    'https://yt3.ggpht.com/abc=s512-c-k-c0x00ffffff-no-rj');
  assert.equal(
    upgradeArtworkUrl('https://yt3.ggpht.com/abc-s120-c', 1080),
    'https://yt3.ggpht.com/abc-s1080-c');
  // InnerTube music search thumbnails live on yt3.googleusercontent.com
  // at w120; that host must upgrade too or the player cover stays 120px.
  assert.equal(
    upgradeArtworkUrl('https://yt3.googleusercontent.com/abc=w120-h120-l90-rj', 1080),
    'https://yt3.googleusercontent.com/abc=w1080-h1080-l90-rj');
  assert.equal(upgradeArtworkUrl('https://lh3.googleusercontent.com/abc=s0', 1080), null);
  assert.equal(upgradeArtworkUrl('https://example.com/abc=s120', 1080), null);
  assert.equal(upgradeArtworkUrl('https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg', 1080), null);

  const list = buildArtworkCandidates(
    'https://lh3.googleusercontent.com/abc=s120', 'abcdefghijk', null, false);
  assert.deepEqual(list.slice(0, 2), [
    'https://lh3.googleusercontent.com/abc=s512',
    'https://lh3.googleusercontent.com/abc=s120',
  ], 'list upgrade first, original as fallback');
  const player = buildArtworkCandidates(
    'https://lh3.googleusercontent.com/abc=s120', 'abcdefghijk', null, true);
  assert.equal(player[0], 'https://lh3.googleusercontent.com/abc=s1080');
  assert.ok(player.includes('https://lh3.googleusercontent.com/abc=s120'));

  assert.equal(pickLargestArtworkUrl({
    artworkUrl: 'https://lh3.googleusercontent.com/small=s60',
    thumbnails: [
      { url: 'https://lh3.googleusercontent.com/a=s120', width: 120, height: 120 },
      { url: 'https://lh3.googleusercontent.com/b=w544-h544', width: 544, height: 544 },
      { url: 'https://lh3.googleusercontent.com/c=w320-h180', width: 320, height: 180 },
    ],
  }), 'https://lh3.googleusercontent.com/b=w544-h544', 'largest by area wins');
  assert.equal(pickLargestArtworkUrl({
    thumbnail: 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg',
    thumbnails: [{ url: 'https://lh3.googleusercontent.com/a=s60' }],
  }), 'https://i.ytimg.com/vi/abcdefghijk/mqdefault.jpg', 'URL size tokens estimate area');
  assert.equal(pickLargestArtworkUrl({ artworkUrl: 'https://cdn.example/cover.jpg' }),
    'https://cdn.example/cover.jpg', 'unknown area keeps previous preference');
});
