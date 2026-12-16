// Windows player following the Android player: shared UI/logic contracts,
// native-state truth for controls, generation guards and range-stream CPU.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');
const S = require('../src/player/playerSession.cjs');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const readAndroid = p => fs.readFileSync(path.join(root, '..', 'LomaTunes-app-for-Android', p), 'utf8');

test('shared Android player is the Windows player (no simplified copy)', () => {
  const app = read('src/App.js');
  assert.match(app, /screens\/Player/);
  const player = readAndroid('src/screens/Player.js');
  for (const shared of ['PlayerAudioView', 'PlayerVideoView', 'PlayerQueueList',
    'PlayerLyricsPanel', 'usePlayerPlayback', 'usePlayerQueue']) {
    assert.ok(player.includes(shared), `shared Player missing ${shared}`);
  }
  const audio = readAndroid('src/screens/player/PlayerAudioView.js');
  for (const shared of ['TrackArtwork', 'PlayerControls', 'progressBar',
    'autoLyrics', 'queueContent', 'playbackErrorPanel']) {
    assert.ok(audio.includes(shared), `audio view missing ${shared}`);
  }
  const controls = readAndroid('src/components/PlayerControls.js');
  for (const id of ['player-back', 'player-previous', 'player-play-pause',
    'player-next', 'player-media-toggle']) {
    assert.ok(controls.includes(id), `controls missing ${id}`);
  }
});

test('session: loading/buffering/pause/error are never playing', () => {
  const s = S.createSession();
  const g = S.beginLoad(s, {id: 'a'}, [{id: 'a'}], 0);
  assert.equal(s.state, 'loading');
  S.applyNativeStatus(s, g, {isLoaded: false, isPlaying: true, isBuffering: true});
  assert.notEqual(s.state, 'playing');
  S.applyNativeStatus(s, g, {isLoaded: true, isPlaying: false, positionMillis: 0, durationMillis: 1000});
  assert.equal(s.state, 'paused');
  S.applyNativeStatus(s, g, {isLoaded: true, isPlaying: true, isBuffering: true, positionMillis: 10});
  assert.equal(s.state, 'playing');
  S.applyNativeStatus(s, g, {isLoaded: false, isPlaying: false, error: 'x'});
  assert.equal(s.state, 'error');
  const old = s.generation;
  S.invalidateSession(s);
  assert.equal(S.applyNativeStatus(s, old, {isLoaded: true, isPlaying: true}), false);
  assert.equal(s.state, 'idle');
});

test('controls auto-hide only on real advancing playback', () => {
  const hook = read('src/adapters/usePlayerControls.windows.js');
  assert.match(hook, /session\.state === 'playing'/);
  assert.match(hook, /session\.positionMs >= expected\.positionMs \+ 500/);
  assert.match(hook, /isLoadingRef\.current/);
  assert.match(hook, /useNativeDriver: false/);
  assert.match(hook, /hudOpacity\.setValue\(1\)/);
  assert.match(hook, /lyricsVisible/);
  assert.match(hook, /showAddToPlaylist/);
  const metro = read('metro.config.js');
  assert.match(metro, /player\\\/usePlayerControls/);
  assert.match(metro, /usePlayerControls\.windows\.js/);
});

test('windows shell activates player focus, keyboard, mouse and SMTC queue', () => {
  const app = read('src/App.js');
  // Exclusive 'player' focus group comes from the shared Android
  // RemoteControlProvider driven by the current route name.
  assert.match(app, /RemoteControlProvider/);
  assert.match(app, /routeName=\{currentRoute\}/);
  const provider = readAndroid('src/components/RemoteControlProvider.js');
  assert.match(provider, /isExclusiveFocusRoute/);
  assert.match(app, /FocusManager\.focus\('player-play-pause'\)/);
  assert.match(app, /onKeyDown=\{handleKeyDown\}/);
  assert.match(app, /keyDownEvents=/);
  assert.match(app, /\{code: 'ArrowUp'\}/);
  assert.match(app, /onPointerMove=\{handlePointerMove\}/);
  assert.match(app, /controls\?\.next\?\.\(\)/);
  assert.match(app, /controls\?\.previous\?\.\(\)/);
  assert.match(app, /setPlayerVolume/);
  assert.match(app, /togglePlayerMute/);
});

test('adapter echoes generation, corrects optimistic state, no status polling', () => {
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /generation\}/);
  assert.match(adapter, /status\?\.generation \|\| session\.generation/);
  assert.match(adapter, /scheduleNativeCorrection/);
  assert.match(adapter, /invalidateSession\(session\)/);
  assert.match(adapter, /owner\.generation !== generation/);
  assert.ok(!adapter.includes('}, 250)'));
  assert.ok(adapter.includes('}, 1000)'), 'only slow fallback if events unavailable');
  // setStatus ordering for audio<->video position preservation.
  const pause = adapter.indexOf("if (status.shouldPlay === false) result = await this.pauseAsync()");
  const seek = adapter.indexOf('result = await this.setPositionAsync(status.positionMillis)');
  const play = adapter.indexOf("if (status.shouldPlay === true) result = await this.playAsync()");
  assert.ok(pause >= 0 && pause < seek && seek < play);
});

test('native engine confirms only the pending source and waits without polling', () => {
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /!SameSource\(openedSource, m_pendingSource\)/);
  assert.match(engine, /!SameSource\(failedSource, m_pendingSource\)/);
  assert.match(engine, /m_clientGeneration/);
  assert.match(engine, /m_loadCv\.wait_for/);
  assert.ok(engine.includes('AdaptiveTimer'), 'resume_after only as adaptive timeout timer, not load polling');
  assert.match(engine, /sameLoadedSource/);
  assert.match(engine, /m_lastEmittedStatus/);
  assert.match(engine, /Contains\(protocol, "dash"\)/);
  assert.match(engine, /windowsPath/);
  // Commands during loading remember intent instead of acting on old source.
  assert.match(engine, /if \(loaded\) m_player\.Play\(\)/);
  assert.match(engine, /if \(loaded\) m_player\.Pause\(\)/);
});

test('range stream: per-instance position, bounded reads, exact slice', () => {
  const header = read('native/LomaTunesPlayer/HttpRangeStream.h');
  const cpp = read('native/LomaTunesPlayer/HttpRangeStream.cpp');
  assert.match(header, /std::atomic<uint64_t> m_position/);
  assert.match(header, /std::atomic<bool> m_closed/);
  assert.ok(!header.includes('uint64_t position = 0;'));
  assert.match(cpp, /ParseContentRangeFull/);
  assert.match(cpp, /rangeStart != start/);
  assert.match(cpp, /ReadAsInputStreamAsync/);
  assert.ok(!cpp.includes('ReadAsBufferAsync()'));
  assert.match(cpp, /compare_exchange_strong/);
});

test('content-range full parser compiles and validates slices', t => {
  const compiler = ['g++', 'clang++', 'c++'].find(cmd =>
    spawnSync(cmd, ['--version'], {encoding: 'utf8'}).status === 0);
  if (!compiler) { t.skip('no host C++ compiler'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lomatunes-range-'));
  const harness = path.join(dir, 'range_test.cpp');
  fs.writeFileSync(harness, `
#include "HttpRangeProbe.h"
#include <cassert>
#include <iostream>
using namespace lomatunes::http_range;
int main() {
  uint64_t start=0,end=0,total=0; bool unknown=false;
  assert(ParseContentRangeFull(L"bytes 100-199/1000", start,end,total,unknown));
  assert(start==100 && end==199 && total==1000 && !unknown);
  assert(ParseContentRangeFull(L"bytes 0-0/*", start,end,total,unknown));
  assert(unknown);
  assert(!ParseContentRangeFull(L"bytes 200-100/1000", start,end,total,unknown));
  assert(!ParseContentRangeFull(L"bytes 0-1000/1000", start,end,total,unknown));
  std::cout << "range-ok\\n";
}`);
  const exe = path.join(dir, 'range_test');
  execFileSync(compiler, ['-std=c++17', '-I',
    path.join(root, 'native/LomaTunesPlayer'), harness, '-o', exe]);
  assert.match(execFileSync(exe, {encoding: 'utf8'}), /range-ok/);
});

test('windows python retries current clients after auth/format/probe rejection', () => {
  const stream = read('python/ytdlp/stream.py');
  assert.match(stream, /"audio": \("visionos", "android_vr"\)/); assert.match(stream, /"video": \("android_vr", "visionos"\)/); assert.ok(!stream.includes('android_music')); assert.match(stream, /_probe_stream_url/); assert.match(stream, /probe_status in \(403, 410\)/);
  assert.match(stream, /def _retry_after_block/);
  assert.match(stream, /_retry_after_block\(url, format_spec, "audio", result\)/);
  assert.match(stream, /_retry_after_block\(url, progressive, "video", result\)/);
  // Behavioural check with a stub yt_dlp module: no network, no real media.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lomatunes-py-'));
  const script = path.join(dir, 'check_retry.py');
  fs.writeFileSync(script, `
import importlib.util, sys, types
sys.modules['yt_dlp'] = types.ModuleType('yt_dlp')
spec = importlib.util.spec_from_file_location('stream', ${JSON.stringify(path.join(root, 'python/ytdlp/stream.py'))})
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
calls = []
def fake_extract(url, fmt, media_type, player_client=None):
    calls.append(player_client)
    if player_client == 'android_vr':
        return {'success': True, 'url': 'https://cdn.example/a.m4a', 'extraction_ms': 3}
    return {'success': False, 'code': 'YTDLP_AUTH_REQUIRED', 'extraction_ms': 1}
mod._extract = fake_extract
result = mod.get_audio_stream_url('https://www.youtube.com/watch?v=x')
assert result['success'], result
assert calls == [None, 'visionos', 'android_vr'], calls
assert [a['client'] for a in result['extraction_attempts']] == ['default', 'visionos', 'android_vr']
print('retry-ok')
`);
  assert.match(execFileSync('python3', [script], {encoding: 'utf8'}), /retry-ok/);
});

test('player audio view layers backdrop behind full-height content on Windows', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const view = fs.readFileSync(path.join(__dirname, '..', 'src/adapters/PlayerAudioView.windows.js'), 'utf8');
  const metro = fs.readFileSync(path.join(__dirname, '..', 'metro.config.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'src/App.js'), 'utf8');
  const checkUi = fs.readFileSync(path.join(__dirname, '..', 'scripts/check-ui.ps1'), 'utf8');
  // Same Android components/styles, explicit RNW stacking.
  assert.match(view, /TrackArtwork/);
  assert.match(view, /PlayerControls/);
  assert.match(view, /backdrop: \{position: 'absolute'[^}]*zIndex: 0/);
  // Backdrop must live inside the ScrollView content, not as its sibling:
  // as a sibling the Composition image painted over the XAML scroll content.
  assert.ok(view.indexOf('<ScrollView') < view.indexOf('layerStyles.backdrop'), 'backdrop inside ScrollView');
  assert.match(view, /translateY: scrollY/);
  assert.match(view, /scroll: \{flex: 1, zIndex: 1/);
  assert.match(view, /modals: \{zIndex: 2/);
  assert.match(metro, /PlayerAudioView\.windows\.js/);
  // Render errors surface instead of a blank/gray screen.
  assert.match(app, /PlayerErrorBoundary/);
  assert.match(app, /PlayerScreen render error/);
  // CI proves visible pixels, not only UIA tree presence.
  assert.match(checkUi, /brightRatio/);
  assert.match(checkUi, /nearWhiteRatio/);
  assert.match(checkUi, /backdrop-only player/);
  assert.match(checkUi, /visual gate FAILED/);
});

test('player video view layers HUD above the native surface on Windows', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const view = fs.readFileSync(path.join(__dirname, '..', 'src/adapters/PlayerVideoView.windows.js'), 'utf8');
  const metro = fs.readFileSync(path.join(__dirname, '..', 'metro.config.js'), 'utf8');
  // Same Android components/styles, explicit RNW stacking.
  assert.match(view, /PlayerControls/);
  assert.match(view, /surface: \{zIndex: 0/);
  assert.match(view, /hud: \{zIndex: 1/);
  assert.match(view, /modals: \{zIndex: 2/);
  assert.match(metro, /PlayerVideoView\.windows\.js/);
});
