'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function fixture() {
  const docs = new Map();
  const data = { success: true, name: 'Uma lista', skipped: 2, snapshot: 'a'.repeat(64), tracks: [] };
  for (let i = 0; i < 405; i++) data.tracks.push({ id: String(i % 400).padStart(11, '0'), title: 'Faixa ' + i });
  const db = { failAt: 200, loads: 0 };
  const ref = (...parts) => parts.filter(p => p !== db).join('/');
  const api = {
    'firebase/firestore': {
      doc: ref, serverTimestamp: () => 1,
      runTransaction: async (_, run) => {
        const staged = new Map();
        const result = await run({ get: async key => ({ data: () => docs.get(key), exists: () => docs.has(key) }),
          set: (key, value) => staged.set(key, { ...docs.get(key), ...value }) });
        if (db.failAt && result.count > db.failAt) throw new Error('conexão interrompida');
        for (const [key, value] of staged) docs.set(key, value);
        return result;
      },
    },
    '../config/firebase': { getDb: () => db, ensurePreferencesSession: async () => ({ uid: 'uid' }) },
    '../native/YtDlpBridge': { readPublicPlaylist: async () => { db.loads++; return data; } },
  };
  const module = new vm.SourceTextModule(readFileSync(path.join(__dirname, '../src/services/playlistImport.js'), 'utf8'));
  await module.link(async name => new vm.SyntheticModule(Object.keys(api[name]), function() {
    for (const [key, value] of Object.entries(api[name])) this.setExport(key, value);
  }));
  await module.evaluate();
  return { docs, db, service: module.namespace.importPlaylist, sources: module.namespace.playlistSources };
}

test('all sources use just the ID, with no network read for malformed input', async () => {
  const { db, service } = await fixture();
  for (const [source, id] of [['youtube', 'https://youtube.com/playlist?list=PLtest'], ['deezer', 'abc'],
      ['listenbrainz', '42'], ['unknown', '12345678901234']]) {
    await assert.rejects(service(source, id), /ID/);
  }
  assert.equal(db.loads, 0);
});

test('large import resumes at its committed cursor; order, repeats and reimport are preserved', async () => {
  const { db, docs, service } = await fixture();
  const run = () => service('youtube', 'PL01234567890');
  await assert.rejects(run(), /interrompida/);
  const parent = [...docs.keys()].find(key => !key.includes('/Tracks/'));
  assert.equal(docs.get(parent).importPending, true);
  assert.equal(docs.get(parent).trackCount, 200);
  db.failAt = 0;
  const result = await run();
  assert.equal(result.count, 405);
  assert.equal(result.skipped, 2);
  assert.equal(docs.get(parent).importPending, false);
  assert.equal(docs.size, 406);
  const duplicate = docs.get(parent + '/Tracks/00000000000-400');
  assert.equal(duplicate.videoId, '00000000000');
  assert.equal(duplicate.importPosition, 400);
  assert.equal((await run()).existing, true);
  assert.equal(docs.size, 406);
});

test('Library plays manual and imported tracks, and submits only the ID to import', async () => {
  const React = require('react');
  const { act, create } = require('react-test-renderer');
  const { harness } = require('./regression.cjs');
  const { sources } = await fixture();
  const focusable = ({ children, ...props }) => React.createElement('Focusable', props, children);
  const tracks = [{ id: 'abcdefghijk', title: 'Canção', artist: 'Artista' }];
  const calls = [], navigated = [], alerts = [], playlists = [{ id: 'manual', name: 'Criada no app' }];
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
  await press('library-playlist-0');
  assert.ok(textIncludes('1. Canção'));
  await press('library-import-track-0');
  assert.equal(navigated.pop()[1].track.id, 'abcdefghijk');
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
  await press('library-playlist-1');
  assert.ok(textIncludes('1. Canção'));
  await press('library-import-track-0');
  assert.equal(navigated[0][0], 'Player');
  assert.equal(navigated[0][1].track.id, 'abcdefghijk');
  await act(async () => tree.unmount());
});
