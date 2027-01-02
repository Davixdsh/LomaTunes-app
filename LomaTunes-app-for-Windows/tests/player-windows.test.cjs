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
  const metro = read('metro-resolver.cjs');
  assert.match(metro, /src\/screens\/player\/usePlayerControls\.js/);
  assert.match(metro, /usePlayerControls\.windows\.js/);
});

test('windows shell keyboard, mouse and SMTC queue without remote focus', () => {
  const app = read('src/App.js');
  assert.doesNotMatch(app, /RemoteControlProvider|moveFocus|selectFocused/);
  const focusable = readAndroid('src/components/Focusable.js');
  assert.match(focusable, /Platform\.OS === 'windows'/);
  assert.match(app, /onKeyDown=\{handleKeyDown\}/);
  assert.match(app, /keyDownEvents=/);
  assert.match(app, /\{code: 'ArrowUp'\}/);
  // Mouse MOVE must not reveal controls/hide lyrics; only a click does.
  assert.match(app, /onPointerDown=\{handlePointerDown\}/);
  assert.doesNotMatch(app, /onPointerMove/);
  assert.match(app, /controls\?\.next\?\.\(\)/);
  assert.match(app, /controls\?\.previous\?\.\(\)/);
  assert.match(app, /setPlayerVolume/);
  assert.match(app, /togglePlayerMute/);
});

test('adapter echoes generation, corrects optimistic state, no status polling', () => {
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /generation\}/);
  // Explicit generation only: generation 0/missing is a stale
  // idle event, never re-stamped with the session generation.
  assert.doesNotMatch(adapter, /status\?\.generation \|\| session\.generation/);
  assert.match(adapter, /function dispatch\(status, generation = status\?\.generation, force = false\)/);
  assert.match(adapter, /if \(!generation \|\| !status\?\.generation\) return false;/);
  assert.match(adapter, /dispatch\(status, status\.generation\)/);
  assert.match(adapter, /scheduleNativeCorrection/);
  assert.match(adapter, /invalidateSession\(session\)/);
  assert.match(adapter, /owner\.generation !== generation/);
  assert.ok(!adapter.includes('}, 250)'));
  assert.ok(adapter.includes('clampProgressUpdateIntervalMillis(requestedIntervalMs, 1000)'), 'only fallback poll if events unavailable');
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
  // 50ms position samples for the karaoke anchor; SMTC timeline
  // at most 1s and PlaybackStatus only on change (0.5.3 CPU).
  assert.match(engine, /now - m_lastEmitMs >= 50/);
  assert.match(engine, /now - m_lastTransportMs >= 1000/);
  assert.match(engine, /m_lastTransportStatus/);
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

test('shared python InnerTube rotates PO-exempt clients first', () => {
  const stream = read('../shared/python/ytdlp/stream.py');
  const inner = read('../shared/python/ytdlp/innertube.py');
  assert.match(stream, /alternate_client: bool = False/);
  assert.match(inner, /"VISIONOS", "IOS_PRODUCER", "ANDROID_VR",\s*"IOS", "ANDROID"/);
  assert.doesNotMatch(stream + inner, /import yt_dlp|from yt_dlp|ytmusicapi/);
});
test('player audio view layers backdrop behind full-height content on Windows', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const view = fs.readFileSync(path.join(__dirname, '..', 'src/adapters/PlayerAudioView.windows.js'), 'utf8');
  const metro = fs.readFileSync(path.join(__dirname, '..', 'metro-resolver.cjs'), 'utf8');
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
  assert.match(view, /scroll: \{flex: 1, width: '100%', alignSelf: 'stretch', zIndex: 1/);
  // Playlist/preferences windows inside the ScrollView content too:
  // as ScrollView siblings they painted under the scroll content, so
  // the + and VERSÕES/GOSTOS buttons looked dead (window behind the
  // Player). Counter-translated like the backdrop, no elevation.
  assert.match(view, /modals: \{position: 'absolute'[^}]*zIndex: 10, elevation: 0/);
  assert.ok(view.indexOf('<ScrollView') < view.indexOf('layerStyles.modals'), 'modals inside ScrollView');
  assert.ok(view.indexOf('layerStyles.modals') < view.indexOf('</ScrollView>'), 'modals inside ScrollView');
  assert.doesNotMatch(view, /absoluteFillObject, layerStyles\.modals/);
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
  const metro = fs.readFileSync(path.join(__dirname, '..', 'metro-resolver.cjs'), 'utf8');
  // Same Android components/styles, explicit RNW stacking.
  assert.match(view, /PlayerControls/);
  assert.match(view, /surface: \{\s*position: 'absolute',\s*top: 0,\s*left: 0,\s*width: '100%',\s*height: '100%',\s*zIndex: 1,/);
  // HUD above surface (1) AND above the cover/lyrics loading
  // overlay (2), explicitly clickable over the island.
  assert.match(view, /hud: \{zIndex: 10, pointerEvents: 'auto'\}/);
  assert.match(view, /modals: \{zIndex: 4/);
  assert.match(metro, /PlayerVideoView\.windows\.js/);
  // No elevation/full-screen modal wrapper painting gray over the clip.
  assert.doesNotMatch(view, /elevation: [0-9]/);
  assert.doesNotMatch(view, /absoluteFillObject, layerStyles\.modals/);
  // Flip opens at the aligned position, not the HLS live edge.
  assert.match(view, /positionMillis=\{videoSource\.initialPositionMillis/);
});

test('bottom now-playing bar; top brand never duplicates the song', () => {
  const top = readAndroid('src/components/TopTabBar.js');
  const bar = readAndroid('src/components/NowPlayingBar.js');
  // Brand centered in its half, always LomaTunes; the playing song
  // moved to the bottom bar (Davi, YouTube Music style).
  assert.match(top, /brand: \{[^}]*justifyContent: 'center',\s*flex: 1/);
  assert.doesNotMatch(top, /nowPlayingTrack|tab-now-playing/);
  assert.match(bar, /NOW_PLAYING_BAR_HEIGHT = 76/);
  assert.match(bar, /requestPlaybackAction\('toggle'\)/);
  assert.doesNotMatch(bar, /Animated\.loop/);
  assert.doesNotMatch(bar, /rotate:/);
  assert.doesNotMatch(bar, /borderRadius: 999/);
  assert.match(bar, /resizeMode="cover"/);
  // The + (add to playlist) glyph is white, not black on dark.
  const styles = readAndroid('src/screens/player/Player.styles.js');
  assert.match(styles, /muteButtonText: \{ fontSize: 24, color: '#fff' \}/);
});

test('windows recommendations grid full-width below cover/panel', () => {
  const view = read('src/adapters/PlayerAudioView.windows.js');
  // Grid below the audio layout (not inside the controls panel column),
  // mirrored from Android, inside scroll content above the backdrop.
  assert.match(view, /recommendationsWrap/);
  assert.ok(view.indexOf('recommendationsWrap') > view.indexOf('audioLayout'));
  assert.ok(view.indexOf('{queueContent}') > view.indexOf('recommendationsWrap'));
  assert.equal((view.match(/\{queueContent\}/g) || []).length, 1);
});


test('lyrics only idle: interaction hides, mouse move does not', () => {
  const hook = read('src/adapters/usePlayerControls.windows.js');
  const audio = read('src/adapters/PlayerAudioView.windows.js');
  const app = read('src/App.js');
  assert.match(audio, /lyricsVisible && !controlsVisible && autoLyrics/);
  assert.doesNotMatch(audio, /\|\| stackedLyrics\) && autoLyrics/);
  assert.match(audio, /onTouchStart=\{touchVisibleControls\}/);
  assert.match(audio, /touchVisibleControls\('scroll'\)/);
  assert.match(hook, /lyricsVisibleRef\.current = false;\s*setLyricsVisible\(false\);\s*}\s*restartControlsTimer/);
  assert.match(app, /controls\?\.touchControls\?\.\(\);/);
  assert.doesNotMatch(app, /onPointerMove/);
});

test('account recommendations and history button contracts', () => {
  const inner = read('../shared/python/ytdlp/innertube.py');
  const authPy = read('../shared/python/ytdlp/auth.py');
  const home = readAndroid('src/screens/Home.js');
  const authScreen = readAndroid('src/screens/AuthScreen.js');
  assert.match(inner, /"TVHTML5": \{/);
  assert.match(inner, /"FEwhat_to_watch", "oauth", True/);
  assert.match(inner, /"FEmusic_home", "web", True/);
  assert.match(inner, /account\/accounts_list", "TVHTML5"/);
  assert.match(authPy, /client_name == "TVHTML5"/);
  assert.match(home, /addListener\?\.\('focus'/);
  assert.match(authScreen, /Desativar salvamento no histórico/);
  assert.match(authScreen, /ytHistoryChoice == null/);
});
