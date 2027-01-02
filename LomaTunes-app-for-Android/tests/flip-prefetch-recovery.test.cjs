const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { harness } = require('./regression.cjs');
const song = (id, title = 'Song') => ({ id, uri: `https://youtube.com/watch?v=${id}`, title, resultType: 'song', artist: 'BTS', channel: 'BTS - Topic', duration: '03:19' });
const tick = () => new Promise(r => setTimeout(r, 0));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let count = 0;
async function test(name, fn) { await fn(); count++; console.log(`PASS ${name}`); }
(async () => {
await test('blocked prefetch task backs off instead of re-extracting on every window', async () => {
  const calls = [];
  const h = harness({
    './lyricsService': { prefetchLyricsForTrack: async () => {} },
    './audioSourceService': {
      resolveAudioSource: async t => ({ uri: t.uri, kind: 'topic', fallback: false }),
      resolveVideoSource: async t => ({ uri: t.uri, kind: 'official', fallback: false }),
    },
    './mediaService': { getStreamUrl: async (uri, type, options) => {
      calls.push([uri, type, options]);
      if (uri.includes('abcdefghijk') && type === 'audio') {
        return { success: false, code: 'INNERTUBE_PROVIDER_BLOCKED', category: 'bot',
          extraction_attempts: [{ client: 'visionos', account: false, outcome: 'INNERTUBE_PROVIDER_BLOCKED', category: 'bot' }] };
      }
      return { success: true, url: 'https://media.test/ready', obtainedAt: Date.now() };
    } },
  });
  const p = h.load('src/services/prefetchService.js');
  const q = [song('original123'), song('abcdefghijk'), song('bcdefghijkl'), song('cdefghijklm')];
  p.schedulePrefetch({ queue: q });
  // Blocked cooldown (3s) paces the following tasks; they still run.
  await sleep(3400);
  for (let i = 0; i < 20; i++) await tick();
  const blocked = p.getPrefetchState(q[1], 'audio');
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.errorCode, 'INNERTUBE_PROVIDER_BLOCKED');
  assert.equal(blocked.errorCategory, 'bot');
  assert.ok(blocked.retryAfterAt > Date.now() + 30000, 'blocked task waits out its backoff');
  assert.ok(p.getPrefetchedStream(q[2], 'audio'), 'following tracks still prefetch');
  assert.ok(p.getPrefetchedStream(q[3], 'audio'));
  const callsAfterWindow = calls.length;
  // Rescheduling (queue/playback effects) must not re-extract the
  // blocked task while it is inside its backoff.
  p.schedulePrefetch({ queue: q });
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(calls.length, callsAfterWindow);
  // Prefetch extraction is anonymous-only: purpose must reach
  // mediaService (and from there Python) on every task.
  assert.ok(calls.length > 0);
  assert.ok(calls.every(([, , options]) => options?.purpose === 'prefetch'
    && options?.prefetch === true), 'prefetch purpose propagated');
  p.cancelPrefetch();
});
await test('local video PYTHON_ERROR returns category/attempts without remote wait', async () => {
  const h = harness(); let remoteCalls = 0; const bridgeCalls = [];
  h.bridge.getVideoStream = async (url, quality, options) => {
    bridgeCalls.push([quality, options]);
    return { success: false, code: 'PYTHON_ERROR', category: 'python-bridge',
      extraction_attempts: [], error: 'native throw' };
  };
  h.remote(async () => { remoteCalls++; return { success: true, url: 'https://media.test/hls' }; });
  const media = h.load('src/services/mediaService.js');
  const result = await media.getStreamUrl(song('abcdefghijk').uri, 'video',
    { quality: '720p', bypassCache: true, alternateClient: true });
  assert.equal(result.success, false);
  assert.equal(result.code, 'PYTHON_ERROR');
  assert.equal(result.category, 'python-bridge');
  assert.equal(JSON.stringify(result.extraction_attempts), '[]');
  assert.equal(result.remoteFallback, 'SKIPPED');
  assert.equal(remoteCalls, 0, 'no 30s remote timeout after a local failure');
  assert.equal(JSON.stringify(bridgeCalls), JSON.stringify([['720p', { alternateClient: true, allowRemux: true, purpose: 'playback' }]]));
});
await test('diagnostic carries safe category and whitelisted extraction attempts', async () => {
  const errors = harness().load('src/utils/errors.js');
  const diagnostic = errors.createStreamDiagnostic({
    code: 'INNERTUBE_PROVIDER_BLOCKED',
    extraction_attempts: [
      { client: 'visionos', account: false, outcome: 'INNERTUBE_PROVIDER_BLOCKED',
        category: 'bot', httpStatus: 403, url: 'https://cdn.test/secret?sig=x',
        cookie: 'secret' },
      { client: 'android_vr', account: false, outcome: 'ok', format_id: '18' },
    ],
  }, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: 'audio' });
  assert.equal(diagnostic.category, 'bot');
  assert.equal(diagnostic.extractionAttempts.length, 2);
  assert.equal(diagnostic.extractionAttempts[0].httpStatus, 403);
  assert.ok(!JSON.stringify(diagnostic.extractionAttempts).includes('secret'));
  const bare = errors.createStreamDiagnostic(
    { code: 'PYTHON_ERROR', stage: 'PYTHON' }, { mediaType: 'video' });
  assert.equal(bare.category, 'python');
  assert.equal(JSON.stringify(bare.extractionAttempts), '[]', 'attempts is a list, never null');
});
await test('flip ladder is local-alternate, excluded clip, then preserved/restored audio', async () => {
  const hook = fs.readFileSync(path.join(__dirname, '../src/screens/player/usePlayerPlayback.js'), 'utf8');
  // Alternate local client/format before another-clip search.
  assert.ok(hook.indexOf('alternateVideo: true') < hook.indexOf('Tentando outro videoclipe'));
  assert.match(hook, /alternateClient: opts\.alternateVideo === true/);
  // Remote only when local extraction is unavailable.
  assert.match(hook, /!localAvailable && videoStream\?\.success && rejectedByPlayer/);
  // Audio untouched by a failed extraction is preserved, not reloaded;
  // an applied video source still restores audio in the same chain.
  assert.match(hook, /Platform\.OS !== 'windows' \|\| !videoSourceApplied/);
  assert.match(hook, /loadAndPlay\(track, 'audio', \{ retry: true, _chainId: chainId \}\)/);
  // Stale chains cannot search/restore over current playback.
  assert.match(hook, /generation !== loadGenerationRef\.current \|\| !isCurrentChain\(\)/);
  assert.match(hook, /const chainId = opts\._chainId \|\| \+\+chainCounterRef\.current;/);
  const media = fs.readFileSync(path.join(__dirname, '../src/services/mediaService.js'), 'utf8');
  assert.match(media, /options\.allowRemoteFallback !== true/);
  assert.doesNotMatch(media, /localFailure && type !== 'video'/);
});
await test('prefetch purpose reaches the bridge; AUTH is not permanent', async () => {
  const h = harness(); const bridgeCalls = [];
  h.bridge.getVideoStream = async (url, quality, options) => {
    bridgeCalls.push([quality, options]);
    return { success: false, code: 'INNERTUBE_AUTH_REQUIRED',
      category: 'auth', extraction_attempts: [], error: 'auth' };
  };
  h.bridge.getAudioStream = async (url, quality, options) => {
    bridgeCalls.push(['audio', options]);
    return { success: false, code: 'INNERTUBE_AUTH_REQUIRED',
      category: 'auth', extraction_attempts: [], error: 'auth' };
  };
  const media = h.load('src/services/mediaService.js');
  await media.getStreamUrl(song('abcdefghijk').uri, 'video',
    { quality: '720p', bypassCache: true, prefetch: true });
  await media.getStreamUrl(song('bcdefghijkl').uri, 'audio',
    { quality: 'high', bypassCache: true, purpose: 'prefetch' });
  assert.equal(JSON.stringify(bridgeCalls), JSON.stringify([
    ['720p', { alternateClient: false, allowRemux: false, purpose: 'prefetch' }],
    ['audio', { alternateClient: false, purpose: 'prefetch' }],
  ]));
  // AUTH_REQUIRED must enter the single-renewal ladder in
  // playAudio, not end the track as a permanent error.
  const source = fs.readFileSync(
    path.join(__dirname, '../src/services/mediaService.js'), 'utf8');
  const permanent = source.slice(
    source.indexOf('const PERMANENT_AUDIO_ERRORS'),
    source.indexOf(']);', source.indexOf('const PERMANENT_AUDIO_ERRORS')));
  assert.ok(!permanent.includes('INNERTUBE_AUTH_REQUIRED'));
  // Both bridges forward the purpose param to Python.
  const windowsBridge = fs.readFileSync(path.join(__dirname,
    '../../LomaTunes-app-for-Windows/src/adapters/YtDlpBridge.windows.js'), 'utf8');
  assert.match(windowsBridge, /purpose: options\?\.purpose === 'prefetch'/);
  const androidBridge = fs.readFileSync(
    path.join(__dirname, '../src/native/YtDlpBridge.js'), 'utf8');
  assert.match(androidBridge, /getAudioStreamWithPurpose/);
  assert.match(androidBridge, /getVideoStreamWithPurpose/);
});
console.log(`${count} flip/prefetch recovery groups passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
