'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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

async function fixture() {
  // Real playlistStore + playlistImport over in-memory AsyncStorage.
  // Firebase doubles record any touch: import must not need them.
  const stored = new Map();
  const data = { success: true, name: 'Uma lista', skipped: 2, snapshot: 'a'.repeat(64),
    artworkUrl: 'https://lh3.googleusercontent.com/cover=w544-h544', tracks: [] };
  for (let i = 0; i < 405; i++) data.tracks.push({ id: String(i % 400).padStart(11, '0'), title: 'Faixa ' + i });
  const db = { loads: 0, firebaseTouches: 0, failNextRecordWrite: false };
  const storage = {
    getItem: async key => stored.get(key) ?? null,
    setItem: async (key, value) => {
      if (db.failNextRecordWrite && key.includes('/playlist/')) {
        db.failNextRecordWrite = false;
        throw new Error('armazenamento interrompido');
      }
      stored.set(key, value);
    },
    removeItem: async key => stored.delete(key),
    getAllKeys: async () => [...stored.keys()],
  };
  const store = await loadModule('src/services/playlistStore.js', {
    '@react-native-async-storage/async-storage': { default: storage },
    'firebase/firestore': {
      collection: () => { db.firebaseTouches++; },
      doc: () => { db.firebaseTouches++; },
      getDocs: async () => { db.firebaseTouches++; throw new Error('offline'); },
      writeBatch: () => { db.firebaseTouches++; throw new Error('offline'); },
      deleteDoc: async () => { db.firebaseTouches++; },
    },
    '../config/firebase': {
      getDb: () => { db.firebaseTouches++; return {}; },
      getFirebaseAuth: () => ({ currentUser: null }),
    },
    './userService': { getUserId: async () => 'usr_guestlocal' },
    './profileService': {
      profileScopedScope: scope => scope,
      isDefaultProfile: () => true,
    },
    './artistService': await loadModule('src/services/artistService.js', {}),
  });
  db.data = data;
  const service = await loadModule('src/services/playlistImport.js', {
    '../native/YtDlpBridge': { readPublicPlaylist: async () => { db.loads++; return db.data; } },
    './playlistStore': store,
    './recommendationProfileService': { recordRecommendationSignals: async () => null },
  });
  return { stored, db, store, service: service.importPlaylist, sources: service.playlistSources,
    refresh: service.refreshImportedPlaylists };
}

test('all sources use just the ID, with no network read for malformed input', async () => {
  const { db, service } = await fixture();
  for (const [source, id] of [['youtube', 'https://youtube.com/playlist?list=PLtest'], ['deezer', 'abc'],
      ['listenbrainz', '42'], ['unknown', '12345678901234']]) {
    await assert.rejects(service(source, id), /ID/);
  }
  assert.equal(db.loads, 0);
});

test('large import saves locally without Firebase; order, repeats and reimport are preserved', async () => {
  const { db, store, service } = await fixture();
  const run = () => service('youtube', 'PL01234567890');
  db.failNextRecordWrite = true;
  await assert.rejects(run(), /interrompido/);
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).count, 0,
    'a failed local save leaves no partial playlist behind');
  const result = await run();
  assert.equal(result.count, 405);
  assert.equal(result.skipped, 2);
  assert.equal(result.existing, false);
  assert.equal(db.firebaseTouches, 0, 'import never touches Firebase');
  const { playlists } = await store.listLocalPlaylists('usr_guestlocal');
  assert.equal(playlists.length, 1);
  assert.equal(playlists[0].trackCount, 405);
  assert.equal(playlists[0].artworkUrl, 'https://lh3.googleusercontent.com/cover=w544-h544');
  const { tracks } = await store.getLocalPlaylistTracks('usr_guestlocal', result.playlistId);
  assert.equal(tracks.length, 405);
  assert.equal(tracks[400].id, '00000000000');
  assert.equal(tracks[400].videoId, '00000000000');
  assert.equal(tracks[400].importPosition, 400);
  assert.equal((await run()).existing, true, 'same snapshot dedupes instead of duplicating');
  assert.equal((await store.listLocalPlaylists('usr_guestlocal')).count, 1);
});

test('Library opens the platform chooser, submits only the ID, and opens the playlist page', async () => {
  const React = require('react');
  const { act, create } = require('react-test-renderer');
  const { harness } = require('./regression.cjs');
  const { sources } = await fixture();
  const focusable = ({ children, ...props }) => React.createElement('Focusable', props, children);
  const tracks = [{ id: 'abcdefghijk', title: 'Canção', artist: 'Artista' }];
  const calls = [], navigated = [], alerts = [], playlists = [];
  const h = harness({
    './Focusable': focusable, '../components/Focusable': focusable,
    '../components/PlaylistItem': () => null,
    '../native/FocusManager': { focus() {} },
    '../services/userService': { getUserId: async () => 'uid' },
    '../services/artistService': { onIdentified: () => () => {} },
    '../services/musicService': {
      getHistory: async () => ({ history: [] }), getPlaylists: async () => ({ playlists: [...playlists] }),
      getPlaylistTracks: async () => ({ tracks }),
    },
    '../services/playlistImport': {
      playlistSources: sources,
      importPlaylist: async (platform, id) => {
        calls.push([platform, id]);
        if (id !== '42') throw Error('Confira o ID.');
        playlists.push({ id: 'import-42', name: 'Favoritas', importSource: platform });
        return { name: 'Favoritas', count: 1, skipped: 1 };
      },
    },
  });
  h.mocks['react-native'].Alert = { alert: (...message) => alerts.push(message) };
  const Screen = h.load('src/screens/Library.js').default;
  let tree;
  await act(async () => { tree = create(React.createElement(Screen, { navigation: { navigate: (...args) => navigated.push(args) } })); });
  const byId = id => tree.root.findAllByType('Focusable').find(node => node.props.id === id);
  const press = id => act(async () => { await byId(id).props.onPress(); });
  const textIncludes = expected => tree.root.findAllByType('Text').some(node => node.children.join('').includes(expected));
  await press('library-import-playlist');
  assert.ok(textIncludes('pública ou não listada'));
  for (const source of sources) assert.ok(byId('import-' + source.key));
  await press('import-youtube');
  assert.ok(textIncludes('youtube.com/playlist?list='));
  await press('import-platform');
  await press('import-deezer');
  assert.ok(textIncludes('deezer.com/playlist/'));
  await press('import-submit');
  assert.ok(textIncludes('Confira o ID.'));
  await act(async () => tree.root.findByType('TextInput').props.onChangeText('42'));
  await press('import-submit');
  assert.deepEqual(calls, [['deezer', ''], ['deezer', '42']]);
  assert.match(alerts[0][1], /1 faixa ficou de fora/);
  // A playlist opens on its own page now, not expanded inline.
  await press('library-playlist-0');
  assert.equal(navigated[0][0], 'PlaylistDetail');
  assert.equal(navigated[0][1].playlist.id, 'import-42');
  assert.equal(navigated[0][1].playlist.name, 'Favoritas');
  await act(async () => tree.unmount());
});

test('app-open refresh merges source news without deleting local tracks', async () => {
  const { db, store, service, refresh } = await fixture();
  db.data = { success: true, name: 'Original', skipped: 0, snapshot: 'a'.repeat(64),
    artworkUrl: '', tracks: [
      { id: 'aaaaaaaaaaa', title: 'A' },
      { id: 'bbbbbbbbbbb', title: 'B' },
      { id: 'ccccccccccc', title: 'C' },
    ] };
  const imported = await service('youtube', 'PL01234567890');
  // A track Davi added by hand to the imported playlist.
  await store.addTrackToLocalPlaylist('usr_guestlocal', imported.playlistId,
    { id: 'ddddddddddd', title: 'Manual' });

  // Same snapshot at the source: checked, nothing rewritten.
  let summary = await refresh('usr_guestlocal');
  assert.deepEqual(summary, { checked: 1, updated: 0, unchanged: 1, failed: 0, added: 0 });

  // Source renamed, reordered, dropped C and gained E.
  db.data = { success: true, name: 'Renomeada', skipped: 0, snapshot: 'b'.repeat(64),
    artworkUrl: '', tracks: [
      { id: 'bbbbbbbbbbb', title: 'B' },
      { id: 'eeeeeeeeeee', title: 'E' },
      { id: 'aaaaaaaaaaa', title: 'A' },
    ] };
  summary = await refresh('usr_guestlocal', { force: true });
  assert.deepEqual(summary, { checked: 1, updated: 1, unchanged: 0, failed: 0, added: 1 });
  const { playlists } = await store.listLocalPlaylists('usr_guestlocal');
  assert.equal(playlists.length, 1, 'same local playlist, no duplicate');
  assert.equal(playlists[0].id, imported.playlistId);
  assert.equal(playlists[0].name, 'Renomeada');
  const { tracks } = await store.getLocalPlaylistTracks('usr_guestlocal', imported.playlistId);
  // Source order first; C (removed upstream) and the manual track stay.
  assert.deepEqual(tracks.map(track => track.id),
    ['bbbbbbbbbbb', 'eeeeeeeeeee', 'aaaaaaaaaaa', 'ccccccccccc', 'ddddddddddd']);

  // Source unreachable/invalid on a later open: local copy untouched.
  db.data = { success: false, tracks: [], snapshot: '' };
  summary = await refresh('usr_guestlocal', { force: true });
  assert.equal(summary.failed, 1);
  const after = await store.getLocalPlaylistTracks('usr_guestlocal', imported.playlistId);
  assert.equal(after.tracks.length, 5);
});
