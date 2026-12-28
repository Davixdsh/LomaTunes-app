const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const A = 'LomaTunes-app-for-Android/';
const W = 'LomaTunes-app-for-Windows/';

test('queue accepts all 50 account tracks, grid is account, no local fill', () => {
  const hook = read(A + 'src/screens/player/usePlayerQueue.js');
  assert.match(hook, /const QUEUE_PAGE_SIZE = 50;/);
  assert.doesNotMatch(hook, /QUEUE_PAGE_SIZE = 10/);
  assert.match(hook, /allowFallback: queueList\.length - index <= 1/);
  assert.match(hook, /Grade de recomendações do Player/);
  const service = read(A + 'src/services/recommendationService.js');
  // Never request 50 and slice to 10 again.
  assert.doesNotMatch(service, /youtubeRadio\(\s*seedVideoId, 50, reset\)/);
  assert.match(service, /Math\.min\(50, wanted/);
  // Proven account queue: no local fill (exact order). An expired
  // stored session no longer blocks the local fill either.
  assert.match(service, /!shouldFillLocalQueue\(radio, maxResults\)/);
  assert.doesNotMatch(service, /maxResults \|\| radio\.accountState/);
  assert.match(service, /gridSourceOf\(radio\)/);
  assert.match(service, /source: 'local'/);
  assert.match(service, /isAccountQueueSource\(queueSource\)/);
  // Clicking an account next song keeps the following order.
  const playback = read(A + 'src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /\['web-account', 'web-youtube'\]\.includes\(meta\.radioSource\)/);
  const list = read(A + 'src/screens/player/PlayerQueueList.js');
  assert.match(list, /da sua conta do YouTube Music/);
});

test('videoclip failure: native stage in diagnostics, audio restored, no advance', () => {
  const gate = read(A + 'src/utils/videoLoadGate.js');
  assert.match(gate, /VIDEO_LOAD_TIMEOUT_MS = 50000/);
  assert.match(gate, /VIDEO_FIRST_FRAME_TIMEOUT_MS = 20000/);
  const playback = read(A + 'src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /nativeLog: String\(err\.nativeLog/);
  assert.match(playback, /video-failed-audio-restored/);
  assert.match(playback, /Platform\.OS !== 'windows'/);
  assert.match(playback, /reason: loaded\?\.reason/);
  const engine = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /adaptiveFailed generation=/);
  assert.match(engine, /adaptiveBitrates generation=/);
  assert.match(engine, /nativeLog/);
  const log = read(W + 'native/LomaTunesPlayer/PlayerLog.h');
  assert.match(log, /RecentLines/);
  const view = read(W + 'native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  assert.match(view, /video-surface core ready element=/);
  // Clip failure stages come from the WebView2 engine now.
  const web = read(W + 'native/LomaTunesPlayer/WebVideoEngine.cpp');
  assert.match(web, /webvideo load error code=/);
  assert.match(web, /webvideo loaded natural=/);
  const adapter = read(W + 'src/adapters/expo-av.windows.js');
  // Error payload (nativeLog included) is built once in playerLogic.
  assert.match(adapter, /videoErrorPayload\(error\)/);
});

test('fullscreen: explicit backdrop geometry and late bounce resize', () => {
  const audio = read(W + 'src/adapters/PlayerAudioView.windows.js');
  // Explicit DIP geometry (384 overscan, measured viewport width),
  // not ScrollView percentages: '100%' inside the RNW ScrollView is
  // measured against children and left grey side bands fullscreen.
  assert.match(audio, /top: -384, left: -384/);
  assert.match(audio, /screenHeight \+ overscan \* 2/);
  assert.match(audio, /width: viewportWidth, minWidth: viewportWidth, alignSelf: 'stretch'/);
  assert.doesNotMatch(audio, /maxWidth: viewportWidth/);
  const shell = read(W + 'windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(shell, /FullscreenLateResize/);
  assert.doesNotMatch(shell, /SetWindowPos\(/);
  assert.match(shell, /DidSizeChange\(\)/);
  assert.match(shell, /GetClientRect\(hwnd, &client\)/);
  assert.match(shell, /ScheduleFullscreenSettle\(\)/);
  assert.doesNotMatch(shell, /SendMessageW\(hwnd, WM_SIZE/);
});

test('miniplayer line transition, persistence and profile close', () => {
  const cpp = read(W + 'native/LomaTunesMiniPlayer/MiniPlayerWindow.cpp');
  assert.match(cpp, /animatedIndex/);
  assert.match(cpp, /LyricEasing/);
  assert.match(cpp, /elapsed \/ 300\.0/);
  assert.match(cpp, /g_karaokeCaches\[2\]/);
  assert.match(cpp, /g_lyricTransition\.active/);
  const service = read(A + 'src/services/miniPlayerService.js');
  assert.match(service, /registerPlayerSession/);
  assert.match(service, /detachPlayerSession/);
  assert.match(service, /clearPlayerSession/);
  const player = read(A + 'src/screens/Player.js');
  assert.match(player, /detachPlayerSession\(\);/);
  const app = read(W + 'src/App.js');
  assert.match(app, /clearPlayerSession\(\);/);
  assert.match(app, /snapshot\.activeId !== knownActiveId/);
});

test('rectangular cover whole in Player and play centered', () => {
  const player = read(A + 'src/screens/Player.js');
  assert.match(player, /const narrowArtwork = screenWidth < 900;/);
  // Davi 0.1.6Testing: rectangular cover whole in Player, never
  // center-cropped square -- frame height follows the real ratio.
  assert.match(player, /height: artworkDisplayWidth \/ Math\.max\(0\.4, artworkRatio\)/);
  assert.doesNotMatch(player, /height: narrowArtwork \?/);
  // Ratio no longer resets square on track change (LomaMix fade
  // frame must hold still); incoming art reports its real aspect.
  assert.doesNotMatch(player, /setArtworkRatio\(1\)/);
  for (const view of [A + 'src/screens/player/PlayerAudioView.js',
    W + 'src/adapters/PlayerAudioView.windows.js']) {
    assert.match(read(view), /resizeMode="contain"/);
    assert.match(read(view), /narrow=\{adaptiveLayout\?\.width < 900\}/);
  }
  const controls = read(A + 'src/components/PlayerControls.js');
  assert.match(controls, /containerNarrow/);
  assert.match(controls, /backNarrow/);
  assert.match(controls, /mediaNarrow/);
});

test('natural end autoplays, manual pause does not', () => {
  const playback = read(A + 'src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /desiredPlayingRef/);
  assert.match(playback, /missedFinish/);
  assert.match(playback, /desiredPlayingRef\.current = !isPlayingRef\.current/);
  assert.match(playback, /advanceAfterFinishRef\.current\(\)/);
  // Outside the Player the detached session receives status.
  const service = read(A + 'src/services/miniPlayerService.js');
  assert.match(service, /onPlaybackStatusChange/);
  assert.match(service, /didJustFinish: status\.didJustFinish/);
});
