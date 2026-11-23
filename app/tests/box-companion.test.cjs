const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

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
  const native = {
    cancelAudio: () => {},
    pair: async (ip, code) => {
      assert.equal(ip, address);
      assert.equal(code, pin);
      return JSON.stringify({ key });
    },
    state: async () => JSON.stringify({ version: 1, sd: true, audio: true, request: nextRequest }),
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
      AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    },
    '../native/YtDlpBridge': {
      getAudioStream: async () => {
        ++extracts;
        return { success: true, url: 'https://example.test/source.wav', http_headers: { 'User-Agent': 'LomaTunes-test' } };
      },
    },
    '../utils/streamMetadata': { normalizePlayerHeaders: () => undefined },
    './searchService': {
      searchTracks: async (query, options) => {
        assert.equal(options.type, 'music');
        assert.equal(options.forceLocal, true);
        queries.push(query);
        return { success: true, tracks: [{ videoId: id, title: 'Faixa', artist: 'Artista' }] };
      },
    },
  };
  const code = new vm.SourceTextModule(readFileSync(join(__dirname, '../src/services/boxCompanion.js'), 'utf8'), { context });
  await code.link((name) => new vm.SyntheticModule(Object.keys(dependencies[name]), function () {
    for (const [key, value] of Object.entries(dependencies[name])) this.setExport(key, value);
  }, { context }));
  await code.evaluate();
  const app = code.namespace;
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
    await app.forgetBox();
    assert.equal(app.boxState().address, '');
    assert.equal(storage.size, 0);
  } finally { stop(); }
});
