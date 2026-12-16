// Performance/stability contracts: Python lanes, player WinRT/HTTP bounds,
// Firebase env inlining without requiring keys at build time.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const repo = path.join(root, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('python scheduler separates playback, catalog x2 and lyrics', () => {
  const h = read('native/LomaTunesPython/EmbeddedPython.h');
  const cpp = read('native/LomaTunesPython/EmbeddedPython.cpp');
  assert.match(h, /Playback = 0/);
  assert.match(h, /Catalog = 1/);
  assert.match(h, /Lyrics = 2/);
  assert.equal((cpp.match(/Lane::Catalog\)/g) || []).length >= 2, true);
  assert.match(cpp, /workers_\.emplace_back\(&EmbeddedPython::workerLoop, this, Lane::Playback\)/);
  assert.equal((cpp.match(/workerLoop, this, Lane::Catalog/g) || []).length, 2);
  assert.match(cpp, /workerLoop, this, Lane::Lyrics/);
  assert.match(cpp, /IsPlaybackAction/);
  assert.match(cpp, /search_suggestions/);
  assert.match(cpp, /cancelQueuedLocked\(Lane::Catalog, "search_suggestions"/);
  assert.match(cpp, /inFlight_/);
  assert.match(cpp, /queueMs/);
  assert.match(cpp, /execMs/);
  // Player cancel must not kill catalog search.
  const cancel = cpp.slice(cpp.indexOf('void EmbeddedPython::cancelCurrent'));
  assert.match(cancel, /Lane::Playback/);
  assert.match(cancel, /Lane::Lyrics/);
  assert.doesNotMatch(cancel.slice(0, 900), /cancelQueuedLocked\(Lane::Catalog/);
});

test('js bridge dedupes identical requests and drops stale suggestions', () => {
  const js = read('src/adapters/YtDlpBridge.windows.js');
  assert.match(js, /inFlightRequests/);
  assert.match(js, /suggestionSequence/);
  assert.match(js, /sequence !== suggestionSequence/);
  assert.match(js, /\[python\] lane=/);
});

test('player load thread initializes MTA and cannot throw detached', () => {
  const h = read('native/LomaTunesPlayer/LomaTunesPlayerModule.h');
  assert.match(h, /init_apartment\(winrt::apartment_type::multi_threaded\)/);
  assert.match(h, /uninit_apartment\(\)/);
  assert.match(h, /PLAYER_WINRT_ERROR/);
  assert.match(h, /PLAYER_LOAD_ERROR/);
});

test('http probe/read and adaptive creation have timeout + cancellation', () => {
  const range = read('native/LomaTunesPlayer/HttpRangeStream.cpp');
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(range, /kHttpTimeoutMs = 15000/);
  assert.match(range, /when_any\(operation, timer\)/);
  assert.match(range, /operation\.Cancel\(\)/);
  assert.match(range, /ReadChunkWithTimeout/);
  assert.match(range, /probe_begin/);
  assert.match(range, /probe_end/);
  assert.match(engine, /CreateAdaptiveWithTimeout/);
  assert.match(engine, /load_begin/);
  assert.match(engine, /media_source_set/);
  assert.match(engine, /load_cancelled/);
  assert.match(engine, /m_rangeState->Cancel\(\)/);
  assert.match(engine, /(?:superseded|timedOut|unloading)Adaptive\.Close\(\)/);
});

test('firebase env inlines only allowlisted public keys, absence is safe', () => {
  const plugin = require('../tools/inlinePublicEnvPlugin');
  assert.deepEqual([...plugin.ALLOWED].sort(), [
    'EXPO_PUBLIC_FIREBASE_API_KEY',
    'EXPO_PUBLIC_FIREBASE_APP_ID',
    'EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN',
    'EXPO_PUBLIC_FIREBASE_PROJECT_ID',
  ]);
  const babel = read('babel.config.js');
  assert.match(babel, /inlinePublicEnvPlugin/);
  const wf = fs.readFileSync(
    path.join(repo, '.github/workflows/lomatunes-windows.yml'), 'utf8');
  for (const name of plugin.ALLOWED) {
    assert.ok(wf.includes(`vars.${name} || secrets.${name}`), name);
  }
  assert.match(wf, /absence does not fail the build/);
  assert.doesNotMatch(wf, /echo.*EXPO_PUBLIC_FIREBASE|Write-Host.*\$env:EXPO_PUBLIC/);
});

test('profile firebase message is platform-neutral on windows', () => {
  const adapter = read('src/adapters/useProfileData.windows.js');
  assert.match(adapter, /configuração do aplicativo/);
  assert.doesNotMatch(adapter, /configuração do APK/);
  assert.match(read('metro.config.js'), /useProfileData\.windows\.js/);
});
