'use strict';
/* Pure local-only playlist store + artwork tests.
 * AsyncStorage/native bridge are controlled doubles; the real
 * playlistStore, playlistImport and artworkUrl modules run unmodified.
 * Run: node --experimental-vm-modules --test tests/playlist-store.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const track = (id, extra = {}) => ({
  docId: id, id, videoId: id, title: 'Faixa ' + id, artist: 'Artista',
  uri: 'https://www.youtube.com/watch?v=' + id, artworkUrl: '', ...extra,
});

// Real sibling modules (playlistStoreStorage/Imported) load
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
  const events = [];
  const state = {
    localUserId: options.localUserId || 'usr_guestlocal',
    failSetItem: null,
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
  const artistService = await loadModule('src/services/artistService.js', {});
  const store = await loadModule('src/services/playlistStore.js', {
    '@react-native-async-storage/async-storage': { default: storage },
    './userService': {
      getUserId: async () => state.localUserId,
    },
    './profileService': {
      profileScopedScope: scope => scope,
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
  const seedScope = (scope, records) => {
    stored.set(`@loma/playlists/v1/${scope}/index`, JSON.stringify({
      version: 1,
      playlists: records.map(r => ({
        id: r.id, name: r.name || '', trackCount: (r.tracks || []).length,
        deleted: r.deleted === true, updatedAt: r.updatedAt || null,
      })),
    }));
    for (const r of records) {
      stored.set(`@loma/playlists/v1/${scope}/playlist/${r.id}`,
        JSON.stringify({ tracks: [], ...r }));
    }
  };
  return { store, importer, artwork, stored, events, state, indexOf, recordOf, seedScope };
}

test('guest playlists are fully local: create, dedupe, list, tracks, delete', async () => {
  const { store, stored } = await fixture();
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
    'delete purges immediately, no tombstone left behind');
});

test('older scopes in the same profile consolidate into the local scope', async () => {
  const { store, stored, seedScope, recordOf } = await fixture();
  seedScope('former-account', [
    { id: 'p1', name: 'Da conta antiga', updatedAt: 2000, tracks: [track('abcdefghijk')] },
    { id: 'shared', name: 'Versão antiga', updatedAt: 1000, tracks: [] },
    { id: 'gone', name: 'Apagada', deleted: true, deletedAt: 3000, updatedAt: 3000, tracks: [] },
  ]);
  seedScope('guest', [
    { id: 'shared', name: 'Versão local', updatedAt: 2000, tracks: [] },
    { id: 'gone', name: 'Cópia local antiga', updatedAt: 1000, tracks: [] },
  ]);
  const { playlists } = await store.listLocalPlaylists('usr_guestlocal');
  assert.deepEqual(playlists.map(p => p.name).sort(),
    ['Da conta antiga', 'Versão local'],
    'newer record wins; newer deletion still deletes');
  assert.equal(recordOf('guest', 'p1').tracks.length, 1);
  assert.equal(recordOf('guest', 'gone'), null);
  assert.ok(![...stored.keys()].some(k => k.includes('former-account')),
    'emptied older scope keys are removed');
  // A stored non-guest id keeps naming its existing scope.
  const kept = await fixture({ localUserId: 'former-account' });
  kept.seedScope('former-account', [{ id: 'p9', name: 'Guardada', updatedAt: 1, tracks: [] }]);
  assert.deepEqual(
    (await kept.store.listLocalPlaylists('usr_guestlocal')).playlists.map(p => p.name),
    ['Guardada']);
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
  const { importer, store, events } = await fixture({
    playlist: { success: true, name: 'Importada', skipped: 2,
      snapshot: 'a'.repeat(64), artworkUrl: 'https://lh3.googleusercontent.com/cover=w544-h544',
      tracks },
  });
  const progress = [];
  const result = await importer.importPlaylist('youtube', 'PL01234567890',
    (done, total) => progress.push([done, total]));
  assert.equal(events[0], 'read-public', 'public read happens before any local write');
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

test('delete purges in any scope; legacy sync fields are stripped on rewrite', async () => {
  const { store, stored, seedScope, recordOf } = await fixture({
    localUserId: 'former-account',
  });
  seedScope('former-account', [{
    id: 'p1', name: 'Antiga', updatedAt: 1000, pendingSync: true,
    cloudSyncedAt: 900, tracks: [track('abcdefghijk')],
  }]);
  await store.addTrackToLocalPlaylist('former-account', 'p1', track('bcdefghijkl'));
  const record = recordOf('former-account', 'p1');
  assert.equal(record.tracks.length, 2);
  assert.equal(record.pendingSync, undefined);
  assert.equal(record.cloudSyncedAt, undefined);
  await store.deleteLocalPlaylist('former-account', 'p1');
  assert.equal(recordOf('former-account', 'p1'), null);
  assert.equal((await store.listLocalPlaylists('former-account')).count, 0);
  assert.ok(![...stored.keys()].some(k => k.includes('/playlist/')));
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
