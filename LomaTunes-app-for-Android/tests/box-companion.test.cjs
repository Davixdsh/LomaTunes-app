const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

async function loadService(filename, dependencies, context = vm.createContext({})) {
  const code = new vm.SourceTextModule(readFileSync(join(__dirname, '../src/services', filename), 'utf8'), { context });
  await code.link((name) => new vm.SyntheticModule(Object.keys(dependencies[name]), function () {
    for (const [key, value] of Object.entries(dependencies[name])) this.setExport(key, value);
  }, { context }));
  await code.evaluate();
  return code.namespace;
}

test('busca pedida pela caixa, resposta reenviada e faixa já salva', async () => {
  const requests = [];
  const queries = [];
  const timers = new Set();
  const id = 'AbCd1234_-a';
  const pin = '123456';
  const address = '192.168.1.20';
  const key = 'a'.repeat(32);
  const storage = new Map();
  let failReply = true;
  let nextRequest = { seq: 4, type: 'search', query: 'Música de estúdio' };
  let cached = true;
  let extracts = 0;
  let catalogRevision = '';
  let lyricsFor = null;
  const content = [];
  let stopBackground;
  let catalogLoads = 0;
  const appState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
  const native = {
    cancelAudio: () => {},
    pair: async (ip, code) => {
      assert.equal(ip, address);
      assert.equal(code, pin);
      return JSON.stringify({ key });
    },
    state: async () => JSON.stringify({
      version: 1, content: 1, catalogRevision, lyricsFor, sd: true, audio: true, request: nextRequest,
    }),
    publishContent: async (ip, secret, kind, raw) => {
      assert.equal(ip, address);
      assert.equal(secret, key);
      const packet = JSON.parse(raw);
      content.push([kind, packet]);
      if (kind === 'catalog') catalogRevision = packet.revision;
      else lyricsFor = null;
      return '{}';
    },
    setBackground: async () => {},
    waitForBackgroundStop: (runId) => new Promise((resolve) => {
      assert.equal(runId, 'background-test');
      stopBackground = resolve;
    }),
    reply: async (ip, secret, raw) => {
      assert.equal(ip, address);
      assert.equal(secret, key);
      requests.push(JSON.parse(raw));
      if (failReply) {
        failReply = false;
        throw Error('Queda da rede');
      }
      nextRequest = null;
      return '{}';
    },
    playSaved: async () => JSON.stringify({ cached }),
    sendAudio: async (ip, secret, url, headers, track) => {
      assert.equal(url, 'https://example.test/source.wav');
      assert.equal(JSON.parse(track).id, id);
      assert.deepEqual(Object.keys(headers), []);
      return '{}';
    },
  };
  const context = vm.createContext({
    setTimeout: (fn) => { timers.add(fn); return fn; },
    clearTimeout: (fn) => timers.delete(fn),
  });
  const dependencies = {
    '@react-native-async-storage/async-storage': {
      default: {
        getItem: async (key) => storage.get(key),
        setItem: async (key, value) => storage.set(key, value),
        removeItem: async (key) => storage.delete(key),
      },
    },
    'react-native': {
      NativeModules: { LomaTunesBox: native },
      AppState: appState,
    },
    '../native/YtDlpBridge': {
      getAudioStream: async () => {
        ++extracts;
        return { success: true, url: 'https://example.test/source.wav', http_headers: { 'User-Agent': 'LomaTunes-test' } };
      },
    },
    '../utils/streamMetadata': { normalizePlayerHeaders: () => undefined },
    './boxContent': {
      toBoxTrack: (item) => item ? { id: item.videoId || item.id, title: item.title, artist: item.artist || '' } : null,
      loadBoxCatalog: async () => { catalogLoads += 1; return { revision: 'a1-12' }; },
      catalogPacket: JSON.stringify,
      loadBoxRecommendations: async () => [],
      loadBoxLyrics: async ({ id }) => ({ id, timed: true, lines: [{ ms: 1250, text: 'Letra' }] }),
    },
    './searchService': {
      searchTracks: async (query, options) => {
        assert.equal(options.type, 'music');
        assert.equal(options.forceLocal, true);
        queries.push(query);
        return { success: true, tracks: [{ videoId: id, title: 'Faixa', artist: 'Artista' }] };
      },
    },
  };
  const app = await loadService('boxCompanion.js', dependencies, context);
  const stop = app.startBoxCompanion();
  const tick = async () => {
    const job = timers.values().next().value;
    assert.ok(job);
    timers.delete(job);
    await job();
    await new Promise(setImmediate);
  };
  try {
    await app.pairBox(address, pin);
    await new Promise(setImmediate);
    assert.equal(app.boxState().online, true);
    await tick();
    assert.equal(app.boxState().online, false);
    await tick();
    await tick();
    assert.equal(queries.length, 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.deepEqual(requests[1], { seq: 4, tracks: [{ id, title: 'Faixa', artist: 'Artista' }] });

    await app.sendTrackToBox({ id, title: 'Salva' });
    assert.equal(extracts, 0);
    cached = false;
    await app.sendTrackToBox({ id, title: 'Nova' });
    assert.equal(extracts, 1);
    assert.equal(app.boxState().sending, '');
    assert.equal(content.length, 1);
    await app.refreshBoxCatalog();
    assert.equal(catalogLoads, 2);
    assert.equal(content.length, 1); // The revision stayed the same.

    appState.currentState = 'background';
    const backgroundTask = app.runBoxBackground({ runId: 'background-test' });
    await new Promise(setImmediate);
    assert.equal(app.boxState().background, true);
    assert.equal(timers.size, 1);
    lyricsFor = { id, title: 'Faixa', artist: 'Artista' };
    nextRequest = { seq: 5, type: 'search', query: 'Busca com tela apagada' };
    await tick();
    await tick();
    assert.equal(queries.at(-1), 'Busca com tela apagada');
    assert.deepEqual(content.at(-1), ['lyrics', { id, timed: true, lines: [{ ms: 1250, text: 'Letra' }] }]);
    stopBackground();
    await backgroundTask;
    assert.equal(app.boxState().background, false);
    assert.equal(app.boxState().online, false);

    await app.forgetBox();
    assert.equal(app.boxState().address, '');
    assert.equal(storage.size, 0);
  } finally { stop(); }
});

test('catálogo preserva a revisão e a biblioteca após falha transitória; a letra conserva os tempos', async () => {
  const uid = 'private-uid';
  const id = 'AbCd1234_-a';
  const user = { uid, email: 'usuario@example.test', displayName: 'Davi', isAnonymous: false };
  const track = { id: 'firestore-document', uri: `https://www.youtube.com/watch?v=${id}`, title: 'Música', artist: 'Artista' };
  let fail = false;
  const app = await loadService('boxContent.js', {
    '../config/firebase': {
      initializeFirebase: () => ({ auth: { currentUser: user } }),
      ensurePreferencesSession: async () => user,
    },
    './artistService': { getVideoId: (item) => item?.uri?.split('=')[1] || item?.id },
    './lyricsService': {
      fetchLyricsForTrack: async () => ({ ok: true, data: { synced: true, lines: [{ time: 1.25, text: '안녕' }] } }),
      romanizeLyricsData: async () => ({ success: true, lines: ['annyeong'] }),
    },
    './musicService': {
      getMostPlayed: async () => ({ tracks: [track, track] }),
      getHistory: async () => fail ? { error: 'Rede' } : { history: [track] },
      getPlaylists: async () => ({ playlists: [{ id: 'private-playlist-id', name: 'Minha lista' }] }),
      getPlaylistTracks: async () => fail ? { error: 'Rede' } : { tracks: [track] },
    },
    './userService': { getCurrentUser: async () => user },
    './recommendationService': {
      buildAutomaticQueue: async (seed, options) => {
        assert.equal(seed.videoId, id);
        assert.equal(options.userId, uid);
        return { tracks: [track, { id: 'AcCd1234_-a', title: 'Relacionada' }] };
      },
    },
  });
  const first = await app.loadBoxCatalog();
  const recommendations = await app.loadBoxRecommendations({ id }, uid);
  assert.equal(recommendations.map(item => item.id).join(','), 'AcCd1234_-a');
  const raw = app.catalogPacket(first);
  const parsed = JSON.parse(raw);
  assert.doesNotMatch(raw, /private-|example.test/);
  assert.equal(parsed.mostPlayed.length, 1);
  assert.equal(parsed.history[0].id, id);
  assert.equal(parsed.playlists[0].tracks[0].id, id);
  assert.deepEqual(parsed.profile, { name: 'Davi', guest: false, plays: 0 });

  fail = true;
  const retained = await app.loadBoxCatalog(first);
  assert.equal(retained.complete, false);
  assert.equal(app.catalogPacket(retained), raw);
  assert.deepEqual(JSON.parse(JSON.stringify(await app.loadBoxLyrics({ id }))), {
    id, timed: true, lines: [{ ms: 1250, text: 'annyeong' }],
  });
});

test('o código gerado no app só salva o dispositivo após confirmação física', async () => {
  const address = '192.168.1.20';
  const ticket = 'a'.repeat(32);
  const key = 'b'.repeat(32);
  const storage = new Map();
  const shown = [];
  let attempts = 0;
  const native = {
    beginPhonePairing: async ip => {
      assert.equal(ip, address);
      return JSON.stringify({ pin: '012345', ticket });
    },
    checkPhonePairing: async (ip, candidate) => {
      assert.equal(ip, address);
      assert.equal(candidate, ticket);
      assert.deepEqual(shown, ['012345']);
      assert.equal(storage.size, 0);
      attempts++;
      return JSON.stringify(attempts === 1 ? { pending: true } : { key });
    },
    cancelAudio() {},
    state: async () => JSON.stringify({ version: 1 }),
  };
  const box = await loadService('boxCompanion.js', {
    '@react-native-async-storage/async-storage': { default: {
      getItem: async name => storage.get(name),
      setItem: async (name, value) => { storage.set(name, value); },
    } },
    'react-native': { NativeModules: { LomaTunesBox: native }, AppState: { currentState: 'active' } },
    '../native/YtDlpBridge': {},
    '../utils/streamMetadata': { normalizePlayerHeaders() {} },
    './searchService': { searchTracks() {} },
    './boxContent': { catalogPacket() {}, loadBoxCatalog() {}, loadBoxLyrics() {}, loadBoxRecommendations() {}, toBoxTrack() {} },
  }, vm.createContext({ setTimeout: callback => queueMicrotask(callback) }));
  await box.pairWithPhoneCode(address, code => shown.push(code), { aborted: true });
  assert.equal(shown.length, 0);
  await box.pairWithPhoneCode(address, code => shown.push(code), { aborted: false });
  assert.equal(attempts, 2);
  assert.deepEqual(JSON.parse([...storage.values()][0]), { address, key });
  assert.equal(box.boxState().address, address);
});
