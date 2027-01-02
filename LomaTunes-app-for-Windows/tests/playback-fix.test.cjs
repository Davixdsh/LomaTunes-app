// Shared Python + audio playback fix contracts (no build needed).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');
const {
  buildLoadRequest, normalizeStatus, loadingStatus, sanitizeWindowsHeaders,
} = require('../src/adapters/playerLogic.cjs');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

function loadStreamMetadataWindows() {
  const artist = fs.readFileSync(path.join(root, '..',
    'LomaTunes-app-for-Android/src/services/artistService.js'), 'utf8')
    .replace(/^export\s+default\s+/gm, 'const __artistDefault = ')
    .replace(/^export\s+/gm, '');
  const src = artist + '\n' + read('src/adapters/streamMetadata.windows.js')
    .replace(/^import[^;]+;\s*$/m, '')
    .replace(/export function/g, 'function');
  const mod = {exports: {}};
  const fn = new Function('module', 'exports',
    `${src}\nmodule.exports = {normalizePlayerHeaders, getUrlExpiryMs, createPlaybackSource};`);
  fn(mod, mod.exports);
  return mod.exports;
}

test('shared python is complete and runtime prepares from it', () => {
  const sharedPython = path.join(root, '..', 'shared', 'python');
  for (const file of ['requirements.txt', 'ytdlp/__init__.py', 'ytdlp/auth.py',
    'ytdlp/cache.py', 'ytdlp/download.py', 'ytdlp/main.py', 'ytdlp/playlists.py',
    'ytdlp/romanization.py', 'ytdlp/search.py', 'ytdlp/stream.py', 'ytdlp/innertube.py']) {
    assert.ok(fs.existsSync(path.join(sharedPython, file)), `missing shared/python/${file}`);
  }
  assert.ok(!fs.existsSync(path.join(root, 'python')),
    'no Windows-local python copy may come back');
  assert.ok(!fs.existsSync(path.join(root, '..', 'LomaTunes-app-for-Android', 'python')),
    'no Android-local python copy may come back');
  assert.match(fs.readFileSync(path.join(sharedPython, 'ytdlp/main.py'), 'utf8'),
    /def request_json\(/);
  const prep = read('scripts/prepare-python-runtime.ps1');
  assert.ok(!prep.includes('pip install'));
  assert.ok(prep.includes('Copy-Item "$PSScriptRoot\\..\\..\\shared\\python" $appDir'));
  assert.ok(!prep.includes('LomaTunes-app-for-Android'),
    'runtime preparation must not reference the Android folder');
  const workflow = fs.readFileSync(
    path.join(root, '..', '.github/workflows/lomatunes-windows.yml'), 'utf8');
  assert.ok(!workflow.includes('yt-dlp'));
  assert.match(fs.readFileSync(path.join(sharedPython, 'requirements.txt'), 'utf8'),
    /No third-party Python dependencies/);
  assert.ok(!workflow.includes('LomaTunes-app-for-Android/python'));
});

test('windows headers keep User-Agent/Referer/Origin, drop framing headers', () => {
  const {normalizePlayerHeaders} = loadStreamMetadataWindows();
  const headers = normalizePlayerHeaders({
    'User-Agent': 'yt-dlp-agent', Referer: 'https://www.youtube.com/',
    Origin: 'https://www.youtube.com', 'Accept-Encoding': 'gzip',
    Host: 'cdn.example', Range: 'bytes=0-', 'Content-Length': '10',
  });
  assert.equal(headers['User-Agent'], 'yt-dlp-agent');
  assert.equal(headers.Referer, 'https://www.youtube.com/');
  assert.equal(headers.Origin, 'https://www.youtube.com');
  assert.equal(headers['Accept-Encoding'], undefined);
  assert.equal(headers.Host, undefined);
  assert.equal(headers.Range, undefined);
  assert.deepEqual(sanitizeWindowsHeaders({'User-Agent': 'a', Host: 'x'}),
    {'User-Agent': 'a'});
});

test('windows playback source preserves mime/protocol/ext/mediaType', () => {
  const {createPlaybackSource} = loadStreamMetadataWindows();
  const source = createPlaybackSource({
    url: 'https://cdn.example/audio.m4a?expire=1',
    headers: {Referer: 'https://www.youtube.com/'}, // already filtered copy
    format: {
      ext: 'm4a', protocol: 'https', mime_type: 'audio/mp4',
      acodec: 'mp4a', vcodec: 'none',
      http_headers: {'User-Agent': 'yt-dlp-agent'},
    },
  }, 'audio');
  assert.equal(source.mimeType, 'audio/mp4');
  assert.equal(source.protocol, 'https');
  assert.equal(source.ext, 'm4a');
  assert.equal(source.mediaType, 'audio');
  assert.equal(source.headers['User-Agent'], 'yt-dlp-agent');

  const req = buildLoadRequest(source, {shouldPlay: true}, 'audio');
  assert.equal(req.mimeType, 'audio/mp4');
  assert.equal(req.protocol, 'https');
  assert.equal(req.ext, 'm4a');
  assert.equal(req.headers['User-Agent'], 'yt-dlp-agent');
});

test('load request reads nested format metadata and infers mime', () => {
  const req = buildLoadRequest({
    uri: 'https://cdn.example/v.mp4',
    format: {ext: 'mp4', protocol: 'https',
      http_headers: {'User-Agent': 'ua', 'Accept-Encoding': 'gzip'}},
  }, {}, 'video');
  assert.equal(req.mimeType, 'video/mp4');
  assert.equal(req.headers['User-Agent'], 'ua');
  assert.equal(req.headers['Accept-Encoding'], undefined);
});

test('loading status is not loaded/playing; playing requires loaded', () => {
  const loading = loadingStatus('audio', 3);
  assert.equal(loading.isLoaded, false);
  assert.equal(loading.isPlaying, false);
  assert.equal(loading.isBuffering, true);
  const falsePlaying = normalizeStatus({isLoaded: false, isPlaying: true});
  assert.equal(falsePlaying.isPlaying, false);
});

test('adapter: no 250ms polling, loading first, timeout, timers stop', () => {
  const src = read('src/adapters/expo-av.windows.js');
  assert.ok(!src.includes('}, 250)'), 'redundant 250ms polling must be gone');
  assert.ok(src.includes('eventBridgeSubscribed'));
  assert.ok(src.includes('clampProgressUpdateIntervalMillis(requestedIntervalMs, 1000)'), 'fallback poll only, requested interval else 1s');
  assert.ok(src.includes('dispatch(loadingStatus('));
  assert.ok(src.includes('PLAYER_LOAD_TIMEOUT'));
  assert.ok(src.includes('stopPolling()'));
  assert.ok(!src.includes('console.log'));
});

test('metro redirects streamMetadata to the windows adapter', () => {
  const metro = read('metro-resolver.cjs');
  assert.ok(metro.includes('src/utils/streamMetadata.js'));
  assert.ok(metro.includes('streamMetadata.windows.js'));
});

test('native load waits for MediaOpened/MediaFailed with timeout+generation', () => {
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.ok(engine.includes('m_loadedGeneration == generation'));
  assert.ok(engine.includes('modes.size() > 1 ? 15000 : 30000'));
  assert.ok(engine.includes('PLAYER_LOAD_TIMEOUT'));
  assert.ok(engine.includes('m_loadCv.wait_for'), 'load waits on MediaOpened/MediaFailed, no polling');
  assert.ok(engine.includes('AdaptiveTimer'), 'resume_after only as adaptive timeout timer, not load polling');
  assert.ok(engine.includes('generation != m_generation'));
  assert.ok(engine.includes('"mediaOpened generation="'));
  assert.ok(engine.includes('"firstPlaying generation="'));
  // Structured logs carry header names only, never values or the URL.
  assert.ok(engine.includes('headers=" + headerNames'));
  assert.ok(!engine.includes('uriText +'));
});

test('http range probe resolves 206/200/unknown/invalid sizes', (t) => {
  const compiler = ['g++', 'clang++', 'c++'].find(cmd =>
    spawnSync(cmd, ['--version'], {encoding: 'utf8'}).status === 0);
  const range = read('native/LomaTunesPlayer/HttpRangeStream.cpp');
  assert.ok(range.includes('http_range::ResolveProbeSize'));
  assert.ok(range.includes('sizeKnown'));
  if (!compiler) {
    t.skip('no host C++ compiler; source contract checked only');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lomatunes-probe-'));
  const harness = path.join(dir, 'probe_test.cpp');
  fs.writeFileSync(harness, `
#include "HttpRangeProbe.h"
#include <cassert>
#include <iostream>
using namespace lomatunes::http_range;
int main() {
  // 206: Content-Length is the 1-byte slice; total from Content-Range.
  auto a = ResolveProbeSize(206, 1, std::wstring(L"bytes 0-0/5242880"));
  assert(a.valid && a.known && a.total == 5242880);
  // 200: Content-Length is the total.
  auto b = ResolveProbeSize(200, 5242880, std::nullopt);
  assert(b.valid && b.known && b.total == 5242880);
  // Unknown total / unknown length stay explicit.
  auto c = ResolveProbeSize(206, 1, std::wstring(L"bytes 0-0/*"));
  assert(c.valid && !c.known);
  auto d = ResolveProbeSize(200, std::nullopt, std::nullopt);
  assert(d.valid && !d.known);
  // Invalid: missing/malformed Content-Range on 206, total <= slice end.
  assert(!ResolveProbeSize(206, 1, std::nullopt).valid);
  assert(!ResolveProbeSize(206, 1, std::wstring(L"garbage")).valid);
  assert(!ResolveProbeSize(206, 1, std::wstring(L"bytes 5-5/5")).valid);
  assert(!ResolveProbeSize(206, 1, std::wstring(L"bytes 0-0/0")).valid);
  assert(!ResolveProbeSize(403, 0, std::nullopt).valid);
  std::cout << "probe-ok\\n";
}`);
  const exe = path.join(dir, 'probe_test');
  execFileSync(compiler, ['-std=c++17', '-I',
    path.join(root, 'native/LomaTunesPlayer'), harness, '-o', exe]);
  assert.match(execFileSync(exe, {encoding: 'utf8'}), /probe-ok/);
});

test('adapter: stale handle cannot drive the single native engine', () => {
  const src = read('src/adapters/expo-av.windows.js');
  // Audio<->video switch: new mode loads/starts, then shared code stops and
  // unloads the old handle. Only the current owner may reach native calls.
  assert.ok(src.includes('isCurrent()'));
  assert.ok(src.includes('owner === this && this.generation === session.generation'));
  assert.ok(src.includes('if (!this.isCurrent()) return this.staleStatus();'));
  const unload = src.slice(src.indexOf('async unloadAsync()'));
  assert.ok(unload.indexOf('isCurrent') < unload.indexOf("call('unload')"),
    'stale unload returns before the native unload');
  assert.ok(!/owner = this;\r?\n    return this\.command/.test(src),
    'stale playAsync must not reclaim ownership');
});


test('finish is one-shot: adapter dedupes, native play-after-end never restarts', () => {
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /createStatusDispatchGate/);
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /m_endedGeneration/);
  assert.match(engine, /EmitStatus\(true\); \/\/ re-report the end/);
});
