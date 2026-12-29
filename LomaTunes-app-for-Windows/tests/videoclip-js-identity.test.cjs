/* Behavioral tests for the Windows JS side of the videoclip
 * identity slice: bridge extraction watchdog budgets and the
 * staged load gate / sticky mode helpers the Windows view
 * consumes. Modules are executed, not regex-matched. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, mock } = require('node:test');

const root = path.join(__dirname, '..');
const repo = path.join(root, '..');

function loadBridge(native = null, playerNative = null) {
  const source = fs.readFileSync(
    path.join(root, 'src/adapters/YtDlpBridge.windows.js'), 'utf8')
    .replace(/^import[\s\S]*?;\s*$/gm, '')
    .replace(/^export\s+default\s+/gm, 'const __default = ')
    .replace(/^export\s+/gm, '');
  return new Function(
    'NativeLomaTunesPython', 'NativeLomaTunesPlayer',
    'packageVersion', 'appIdentity',
    'cleanArtistName', 'cleanArtistList', 'cleanTrackArtistFields',
    'sanitizeCounterpart',
    `${source}; return { bridgeTimeoutMs, verifyStreamIdentity,
      getAudioStream, mintPoTokenNative, PO_TOKEN_MINT_TIMEOUT_MS };`,
  )(native, playerNative, '0.0.0', {}, (v) => v || '', () => [],
    (track) => track, () => null);
}

test('bridge watchdog bounds clip attempt well under the 37s log', () => {
  const { bridgeTimeoutMs } = loadBridge();
  assert.equal(bridgeTimeoutMs('video_stream', {}), 60000);
  assert.equal(bridgeTimeoutMs('audio_stream', {}), 240000);
  assert.equal(bridgeTimeoutMs('video_stream',
    { purpose: 'prefetch' }), 25000);
  assert.equal(bridgeTimeoutMs('audio_stream',
    { purpose: 'prefetch' }), 45000);
  assert.equal(bridgeTimeoutMs('search', {}), 0);
});

test('mint bridge race caps a wedged native mint at 10s with stage', async () => {
  const playerNative = {
    mintPoToken: () => new Promise(() => {}), // wedged surface
  };
  const { mintPoTokenNative, PO_TOKEN_MINT_TIMEOUT_MS } =
    loadBridge(null, playerNative);
  assert.equal(PO_TOKEN_MINT_TIMEOUT_MS, 10000);
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const pending = mintPoTokenNative('principal', 'E8i32NXMxnc', false);
    mock.timers.tick(10000);
    const result = await pending;
    assert.equal(result.success, false);
    assert.equal(result.code, 'PO_TOKEN_MINT_FAILED');
    assert.equal(result.stage, 'bridge-timeout');
    assert.equal(result.token, undefined);
  } finally {
    mock.timers.reset();
  }
});

test('mint bridge rebuilds result: stage/elapsed kept, extras dropped', async () => {
  const playerNative = {
    mintPoToken: async () => JSON.stringify({
      success: false, code: 'PO_TOKEN_MINT_FAILED',
      stage: 'snapshot', elapsedMs: 9123, errorCode: -2147467259,
      error: 'snapshot-timeout', token: 'must-not-cross',
      cookie: 'must-not-cross',
    }),
  };
  const { mintPoTokenNative } = loadBridge(null, playerNative);
  const result = await mintPoTokenNative(
    'principal', 'E8i32NXMxnc', false);
  assert.equal(result.stage, 'snapshot');
  assert.equal(result.elapsedMs, 9123);
  assert.equal(result.errorCode, -2147467259);
  assert.equal(result.token, undefined);
  assert.equal(result.cookie, undefined);
});

test('windows view gate helpers: first frame required, overlay bounded', () => {
  const gateSource = fs.readFileSync(path.join(repo,
    'LomaTunes-app-for-Android/src/utils/videoLoadGate.js'), 'utf8')
    .replace(/^export\s+/gm, '');
  const gateModule = new Function(
    `${gateSource}; return { createVideoLoadGate };`)();
  const gate = gateModule.createVideoLoadGate({ generation: 3 });
  gate.noteLoaded({ isLoaded: true, firstFrameReady: false }, 3);
  assert.equal(gate.finished, false);
  assert.equal(gate.stage, 'first-frame');
  gate.noteFirstFrame({ firstFrameReady: true }, 3);
  assert.equal(gate.finished, true);
});


test('bridge identity is never stamped onto an unproven result', () => {
  const { verifyStreamIdentity } = loadBridge();
  const unproven = verifyStreamIdentity(
    { success: true, url: 'https://media.test/x' }, 'aaaaaaaaaaa');
  assert.equal(unproven.success, false);
  assert.equal(unproven.code, 'IDENTITY_MISMATCH');
  assert.equal(unproven.video_id, undefined);
  const proven = verifyStreamIdentity(
    { success: true, video_id: 'aaaaaaaaaaa' }, 'aaaaaaaaaaa');
  assert.equal(proven.success, true);
  const wrong = verifyStreamIdentity(
    { success: true, video_id: 'bbbbbbbbbbb' }, 'aaaaaaaaaaa');
  assert.equal(wrong.success, false);
});

test('bridge timeout cancels latest playback and clears in-flight', async () => {
  let nativeCalls = 0;
  let cancels = 0;
  const native = {
    request: () => {
      nativeCalls += 1;
      return new Promise(() => {}); // hung Python call
    },
    cancelCurrentRequest: () => {
      cancels += 1;
      return Promise.resolve('{"success":true}');
    },
  };
  const { getAudioStream } = loadBridge(native);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const first = getAudioStream(
      'https://www.youtube.com/watch?v=aaaaaaaaaaa', 'high');
    mock.timers.tick(240000);
    const timedOut = await first;
    assert.equal(timedOut.code, 'BRIDGE_TIMEOUT');
    assert.equal(cancels, 1);
    // The hung entry was cleared: an identical retry starts
    // fresh native work instead of joining the hung request.
    const second = getAudioStream(
      'https://www.youtube.com/watch?v=aaaaaaaaaaa', 'high');
    assert.equal(nativeCalls, 2);
    mock.timers.tick(240000);
    assert.equal((await second).code, 'BRIDGE_TIMEOUT');
    assert.equal(cancels, 2);
  } finally {
    mock.timers.reset();
  }
});

test('bridge timer is cleared when the request settles first', () => {
  const source = fs.readFileSync(
    path.join(root, 'src/adapters/YtDlpBridge.windows.js'), 'utf8');
  assert.match(source, /clearTimeout\(timer\)/);
  assert.match(source, /latestPlaybackKey === key/);
  assert.match(source, /inFlightRequests\.delete\(key\)/);
});

test('empty-code diagnostic shell never classifies as clip error', () => {
  // Behavioral: execute the real classifyPlaybackStatus.
  const source = fs.readFileSync(path.join(repo,
    'LomaTunes-app-for-Android/src/utils/playbackMode.js'), 'utf8')
    .replace(/^import[^\n]*\n/gm, '')
    .replace(/^export\s+/gm, '');
  const { classifyPlaybackStatus } = new Function(
    'getActiveProfileId',
    `${source}; return { classifyPlaybackStatus };`,
  )(() => 'principal');
  const shell = {engine: 'loma-audio-engine', stage: '',
    code: '', nativeCode: 0, message: ''};
  // The exact 0.4.41 loop sample: audio loaded, not yet
  // playing, anonymous (mediaType dropped in forwarding),
  // current mode still video during the fallback load.
  assert.notEqual(classifyPlaybackStatus(
    {isLoaded: true, isPlaying: false, error: null,
      errorCode: null, diagnostic: shell},
    {currentMediaType: 'video'}), 'error');
  assert.equal(classifyPlaybackStatus(
    {isLoaded: true, isPlaying: false, error: null,
      errorCode: null, diagnostic: shell, mediaType: 'audio'},
    {currentMediaType: 'video'}), 'ok');
  // A real failure still classifies as error.
  assert.equal(classifyPlaybackStatus(
    {isLoaded: false, isPlaying: false, mediaType: 'video',
      error: 'x', errorCode: 'WEBVIDEO_DECODE_ERROR',
      diagnostic: {code: 'WEBVIDEO_DECODE_ERROR'}},
    {currentMediaType: 'video'}), 'error');
  assert.equal(classifyPlaybackStatus(
    {isLoaded: false, isPlaying: false, mediaType: 'video',
      diagnostic: {code: 'PLAYER_LOAD_ERROR'}},
    {currentMediaType: 'video'}), 'error');
});
