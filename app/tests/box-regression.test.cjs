const assert = require('node:assert/strict');
const { harness } = require('./regression.cjs');
const path = require('node:path');
const deps = process.env.LOMA_TEST_DEPS || path.join(__dirname, 'node_modules');
const React = require(path.join(deps, 'react'));
const renderer = require(path.join(deps, 'react-test-renderer'));
const { act } = renderer;

const uri = 'https://www.youtube.com/watch?v=abcdefghijk';
const track = { id: 'abcdefghijk', title: 'Faixa de teste', artist: 'Artista', uri };
const stream = value => ({ success: true, url: 'https://media.test/' + value, ext: 'm4a' });

async function test(label, run) {
  await run();
  console.log('PASS ' + label);
}

(async () => {
  await test('uma extração antiga não sobrescreve a URL de áudio renovada', async () => {
    const h = harness();
    const waiting = [];
    h.bridge.getAudioStream = () => new Promise(resolve => waiting.push(resolve));
    const media = h.load('src/services/mediaService.js');
    const old = media.getStreamUrl(uri);
    const fresh = media.getStreamUrl(uri, 'audio', { bypassCache: true });
    const joined = media.getStreamUrl(uri);
    assert.equal(waiting.length, 2);
    waiting[1](stream('fresh'));
    assert.equal((await fresh).url, stream('fresh').url);
    assert.equal((await joined).url, stream('fresh').url);
    waiting[0](stream('stale'));
    await old;
    assert.equal((await media.getStreamUrl(uri)).url, stream('fresh').url);
  });

  await test('a busca explícita remota é respeitada mesmo com o catálogo local disponível', async () => {
    const h = harness();
    h.bridge.search = async () => { throw new Error('chamada local inesperada'); };
    h.remote(async () => ({ tracks: [{ ...track, resultType: 'song' }] }));
    const search = h.load('src/services/searchService.js');
    const result = await search.searchTracks('Faixa de teste', { engine: 'remote' });
    assert.equal(result.success, true);
    assert.equal(result.source, 'remote-server');
    assert.equal(result.tracks[0].id, track.id);
  });

  await test('recomendações excluem transmissões ao vivo', async () => {
    const { isMusicCandidate } = harness().load('src/services/musicContentPolicy.js');
    assert.equal(isMusicCandidate(track), true);
    assert.equal(isMusicCandidate({ ...track, live_status: 'is_live' }), false);
    assert.equal(isMusicCandidate({ ...track, title: 'Podcast sobre música' }), false);
  });

  await test('a biblioteca usa a sessão anônima do Firebase e conserva um ID local estável se estiver offline', async () => {
    let online = true, storageWrites = 0;
    const h = harness({
      'firebase/auth': {}, 'firebase/firestore': {},
      '../config/firebase': { ensurePreferencesSession: async () => {
        if (!online) throw new Error('offline');
        return { uid: 'firebase-visitor' };
      } },
    });
    const storage = h.mocks['@react-native-async-storage/async-storage'];
    const original = storage.setItem;
    storage.setItem = async (...args) => { storageWrites++; return original(...args); };
    const users = h.load('src/services/userService.js');
    assert.equal(await users.getUserId(), 'firebase-visitor');
    online = false;
    const ids = await Promise.all([users.getUserId(), users.getUserId()]);
    assert.match(ids[0], /^usr_/);
    assert.equal(ids[0], ids[1]);
    assert.equal(storageWrites, 1);
  });

  await test('playlist criada com música usa um lote e adicionar novamente mantém o contador', async () => {
    const values = new Map();
    const pathFor = (prefix, ...parts) => [typeof prefix === 'string' ? prefix : '', ...parts].filter(Boolean).join('/');
    const firestore = {
      doc: (prefix, ...parts) => pathFor(prefix, ...parts.length ? parts : ['lista']),
      collection: pathFor, getDocs: async prefix => ({ docs: [...values.entries()]
        .filter(([path]) => path.startsWith(prefix + '/'))
        .map(([path, value]) => ({ id: path.split('/').at(-1), data: () => value })) }),
      query: value => value, orderBy: () => {}, increment: n => n, serverTimestamp: () => 1,
      writeBatch: () => {
        const queued = [];
        return { set: (key, value) => queued.push([key, value]), commit: async () => {
          queued.forEach(([key, value]) => values.set(key, value));
        } };
      },
      runTransaction: async (_db, run) => {
        const writes = [];
        const result = await run({
          get: async key => ({ exists: () => values.has(key) }),
          set: (key, value) => writes.push(() => values.set(key, value)),
          update: (key, data) => writes.push(() => { values.get(key).trackCount += data.trackCount; }),
        });
        writes.forEach(write => write());
        return result;
      },
    };
    const h = harness({ 'firebase/firestore': firestore, '../config/firebase': { getDb: () => ({}) } });
    const music = h.load('src/services/musicService.js');
    const created = await music.createPlaylist('uid', 'Minha lista', '', track);
    assert.equal(created.success, true);
    const playlist = 'users/uid/Playlists/lista';
    assert.equal(values.get(playlist).trackCount, 1);
    assert.equal((await music.addToPlaylist('uid', 'lista', track)).duplicated, true);
    assert.equal(values.get(playlist).trackCount, 1);
    const added = await music.addToPlaylist('uid', 'lista', { ...track, id: 'bcdefghijkl', uri: uri.replace(track.id, 'bcdefghijkl') });
    assert.equal(added.duplicated, false);
    assert.equal(values.get(playlist).trackCount, 2);
    const result = await music.getPlaylistTracks('uid', 'lista');
    assert.equal(result.tracks.length, 2);
    assert.equal(result.tracks[0].uri, uri);
  });

  await test('a Biblioteca abre uma playlist e envia a faixa ao Player', async () => {
    const selected = [];
    const h = harness({
      '../services/userService': { getUserId: async () => 'uid' },
      '../services/musicService': {
        getPlaylists: async () => ({ playlists: [{ id: 'lista', name: 'Minha lista' }] }),
        getHistory: async () => ({ history: [] }),
        getPlaylistTracks: async (_uid, id) => ({ tracks: id === 'lista' ? [track] : [] }),
      },
      '../components/PlaylistItem': props => React.createElement('PlaylistItem', props),
    });
    const Library = h.load('src/screens/Library.js').default;
    let tree;
    await act(async () => {
      tree = renderer.create(React.createElement(Library, { navigation: { navigate: (...args) => selected.push(args) } }));
    });
    await act(async () => tree.root.findByType('PlaylistItem').props.onPress());
    const row = tree.root.findAllByType('TouchableOpacity').find(item =>
      item.findAllByType('Text').some(text => text.props.children === track.title));
    assert.ok(row);
    await act(async () => row.props.onPress());
    assert.equal(selected[0][0], 'Player');
    assert.equal(selected[0][1].track.uri, uri);
    await act(async () => tree.unmount());
  });
})().catch(error => { console.error(error); process.exitCode = 1; });
