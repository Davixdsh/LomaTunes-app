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
  assert.doesNotMatch(cpp, /search_suggestions/);
  assert.match(cpp, /inFlight_/);
  assert.match(cpp, /queueMs/);
  assert.match(cpp, /execMs/);
  // Player cancel must not kill catalog search.
  const cancel = cpp.slice(cpp.indexOf('void EmbeddedPython::cancelCurrent'));
  assert.match(cancel, /Lane::Playback/);
  assert.match(cancel, /Lane::Lyrics/);
  assert.doesNotMatch(cancel.slice(0, 900), /cancelQueuedLocked\(Lane::Catalog/);
});

test('js bridge dedupes identical requests', () => {
  const js = read('src/adapters/YtDlpBridge.windows.js');
  assert.match(js, /inFlightRequests/);
  assert.doesNotMatch(js, /search_suggestions|getSearchSuggestions/);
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

test('0.5.3 CPU: prefetch window, breaker, scaleX, memo, throttles', () => {
  const android = rel => fs.readFileSync(
    path.join(repo, 'LomaTunes-app-for-Android', rel), 'utf8');
  // Prefetch audio mode: audio next3, video only next1 at 720p;
  // global 5min breaker on PROVIDER_BLOCKED/AUTH; retryAttempts
  // reset only for a different window key.
  const prefetch = android('src/services/prefetchService.js');
  assert.match(prefetch, /mode === 'video' \|\| index === 0/);
  assert.match(prefetch, /\? '720p' : null/);
  assert.match(prefetch, /CIRCUIT_BREAKER_MS = 5 \* 60 \* 1000/);
  assert.match(prefetch, /tripCircuitBreaker\(result\?\.code\)/);
  assert.match(prefetch, /scheduleBreakerRetry\(payload\)/);
  assert.match(prefetch, /if \(key !== lastScheduleKey\) retryAttempts = 0;/);
  assert.doesNotMatch(prefetch, /retryAttempts = 0;\n    retryPayload = null;/);
  // Progress fill: transform scaleX origin left, native driver
  // (the JS rAF loop that used to write it is gone; see the
  // playing-CPU contract below).
  const player = android('src/screens/Player.js');
  assert.match(player, /transform: \[\{ scaleX: fillValue \}\]/);
  assert.doesNotMatch(player, /\{ width: fillValue \}/);
  assert.doesNotMatch(player, /requestFrame\(loop\)/);
  const styles = android('src/screens/player/Player.styles.js');
  assert.match(styles, /progressFill: \{ width: '100%'/);
  assert.match(styles, /transformOrigin: 'left'/);
  // Memo: artwork, queue list, Windows audio view, upcomingQueue.
  assert.match(android('src/components/TrackArtwork.js'),
    /export default React\.memo\(TrackArtwork\)/);
  assert.match(android('src/screens/player/PlayerQueueList.js'),
    /export default React\.memo\(PlayerQueueList\)/);
  assert.match(read('src/adapters/PlayerAudioView.windows.js'),
    /export default React\.memo\(PlayerAudioView\)/);
  assert.match(player, /const upcomingQueue = useMemo\(/);
  assert.match(android('src/screens/player/usePlayerQueue.js'),
    /const renderQueueItem = useCallback\(/);
  // Position publish 1000ms: progress/lyrics interpolate from the
  // shared clock, so 2 whole-Player renders/s bought nothing.
  assert.match(android('src/screens/player/usePlayerPlayback.js'),
    /publishNow - lastPublished\.at >= 1000/);
  // History: videoId cached by track identity, throttle first.
  const history = android('src/services/youtubeHistoryService.js');
  assert.match(history, /videoIdByTrack = new WeakMap\(\)/);
  assert.ok(history.indexOf('track === lastTrackRef') <
    history.indexOf("match(/[?&]v="), 'throttle before regex');
  // Diagnostics persist 10s, scheduled once.
  const diag = android('src/services/diagnosticsService.js');
  assert.match(diag, /PERSIST_DELAY_MS = 10000/);
  assert.doesNotMatch(diag, /ensureLoaded\(\)\.then\(schedulePersist\)/);
  // Backdrop: shared cap stays 512 (Android keeps its blur);
  // Windows pre-blurs by upscaling a 128px rendition, no
  // blurRadius effect and no tint layer to recompose per frame.
  const artwork = android('src/utils/artworkUrl.js');
  assert.match(artwork, /backdropArtworkUrl\(uri, maxPx = 512\)/);
  const audioView = read('src/adapters/PlayerAudioView.windows.js');
  assert.match(audioView, /backdropArtworkUrl\(currentTrack\.artworkUrl, 128\)/);
  assert.doesNotMatch(audioView, /blurRadius=/);
  assert.doesNotMatch(audioView, /backdropTint/);
  assert.match(audioView, /opacity: 0\.26/);
  assert.match(audioView, /const overscan = 384;/);
});

test('playing-only CPU: no per-frame setState, hidden bar idle, prefetch never remuxes', () => {
  const android = rel => fs.readFileSync(
    path.join(repo, 'LomaTunes-app-for-Android', rel), 'utf8');
  const player = android('src/screens/Player.js');
  // Progress time text: guard by second BEFORE setState (the updater
  // form still rendered the subtree 60x/s while playing).
  assert.match(player, /shownSecondRef/);
  assert.doesNotMatch(player, /setShownSecondMs\(\(previous\)/);
  // Bottom bar does not re-render while hidden behind the Player;
  // it resyncs once when it becomes visible again.
  const bar = android('src/components/NowPlayingBar.js');
  assert.match(bar, /HIDDEN_ROUTES\.has\(routeNameRef\.current\)/);
  assert.match(bar, /getPlaybackStatus\(\)/);
  // Lyrics active-line timer is not torn down on every position publish.
  const lyrics = android('src/components/LyricsView.js');
  assert.match(lyrics, /positionMsRef/);
  assert.doesNotMatch(lyrics, /\[isPlaying, synced, lines, positionMs\]/);
  // Prefetch must never download+remux a whole clip during playback.
  const prefetch = android('src/services/prefetchService.js');
  assert.match(prefetch, /prefetch: true/);
  assert.match(prefetch, /WINDOWS_MP4_PREFETCH_REMUX_SKIPPED/);
  const stream = fs.readFileSync(path.join(repo, 'shared/python/ytdlp/stream.py'), 'utf8');
  assert.match(stream, /allow_remux: bool = True/);
  assert.match(stream, /WINDOWS_MP4_PREFETCH_REMUX_SKIPPED/);
  // Miniplayer releases the 1ms system timer resolution when paused.
  const mini = read('native/LomaTunesMiniPlayer/MiniPlayerWindow.cpp');
  assert.match(mini, /SetFrameTimerPeriod\(state->isPlaying/);
});

test('prefetch remux-skip keeps its code end to end (Davi 0.6.3)', async () => {
  const android = rel => fs.readFileSync(
    path.join(repo, 'LomaTunes-app-for-Android', rel), 'utf8');
  // mediaService returns the skip before the failure log/classify.
  const media = android('src/services/mediaService.js');
  const skipAt = media.indexOf(
    "result?.code === 'WINDOWS_MP4_PREFETCH_REMUX_SKIPPED'");
  assert.ok(skipAt > 0);
  assert.ok(skipAt < media.indexOf('Extração local (${type}) falhou'));
  // Prefetch settles it unavailable: no error state, no retry, and
  // unavailable tasks are excluded from later windows.
  const prefetch = android('src/services/prefetchService.js');
  assert.match(prefetch, /unavailableReason: 'prefetch-remux-skipped'/);
  assert.match(prefetch, /state\?\.status === 'unavailable'/);
  // The diagnostic layer preserves the specific code (it used to
  // become YTDLP_EXTRACTION_ERROR, which prefetch retried).
  const errors = await import(
    `file://${path.join(repo, 'LomaTunes-app-for-Android/src/utils/errors.js')}`);
  const diagnostic = errors.createStreamDiagnostic(
    {code: 'WINDOWS_MP4_PREFETCH_REMUX_SKIPPED',
     error: 'Videoclipe separado não é pré-carregado'},
    {stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: 'video'});
  assert.equal(diagnostic.code, 'WINDOWS_MP4_PREFETCH_REMUX_SKIPPED');
  assert.equal(diagnostic.category, 'prefetch-skip');
  for (const code of ['WINDOWS_MP4_INVALID_OUTPUT', 'FFMPEG_REMUX_FAILED',
                      'WEBVIDEO_DECODE_ERROR', 'LOCAL_MP4_MISSING']) {
    assert.equal(errors.createStreamDiagnostic(
      {code, error: 'x'}, {stage: 'PLAYER_LOAD'}).code, code);
  }
  // FFmpeg subprocess: no console window, controlled stdio.
  const windowsVideo = fs.readFileSync(
    path.join(repo, 'shared/python/ytdlp/windows_video.py'), 'utf8');
  assert.match(windowsVideo, /CREATE_NO_WINDOW/);
  assert.match(windowsVideo, /\*\*_no_window_kwargs\(\)/);
  assert.match(windowsVideo, /stdin=subprocess\.DEVNULL/);
  // One contained Windows recovery for decode/invalid remux: same
  // clip at 720p, alternateVideo bars a second attempt.
  const playback = android('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /WEBVIDEO_DECODE_ERROR/);
  assert.match(playback, /WINDOWS_MP4_INVALID_OUTPUT/);
  assert.match(playback, /expiredUrl \|\| decodeRejected \|\| invalidRemux/);
  assert.match(playback, /!opts\.alternateVideo/);
});

test('playing CPU: zero JS Animated commits per frame (native driver only)', async () => {
  const android = rel => fs.readFileSync(
    path.join(repo, 'LomaTunes-app-for-Android', rel), 'utf8');
  const karaoke = android('src/components/LyricsKaraoke.js');
  const player = android('src/screens/Player.js');
  // No rAF paint loop remains in either per-frame surface: the old
  // loops wrote Animated values from JS every display frame, and
  // each write was a Fabric commit (+ Yoga layout for the karaoke
  // clip width) over the full-screen backdrop -- 40-50% CPU
  // playing vs 0-0.7% paused in Davi's 0.6.3 test.
  for (const [name, source] of [['karaoke', karaoke], ['player', player]]) {
    assert.doesNotMatch(source, /requestFrame\(/, `${name}: no rAF loop`);
    assert.doesNotMatch(source, /requestAnimationFrame\(/, `${name}: no rAF loop`);
  }
  // Karaoke reveal is counter-translated transforms driven by one
  // native-driver timing per segment; no layout property animates.
  assert.doesNotMatch(karaoke, /width: fillValue/);
  assert.match(karaoke, /outputRange: \[-width, 0\]/);
  assert.match(karaoke, /outputRange: \[width, 0\]/);
  assert.match(karaoke, /Animated\.timing\(value, \{[\s\S]*?useNativeDriver: true/);
  assert.match(karaoke, /easing: Easing\.linear/);
  // Drift correction is a 500ms check that only reschedules on a
  // real clock disagreement (seek/buffering), never per frame.
  assert.match(karaoke, /Math\.abs\(actual - expected\) > 180/);
  assert.match(karaoke, /\}, 500\);/);
  // Progress fill: one native-driver timing over the remaining
  // duration, re-anchored on publish; elapsed text checks 5x/s
  // and renders only when the second changes.
  assert.match(player, /Animated\.timing\(fillValue, \{[\s\S]*?useNativeDriver: true/);
  assert.match(player, /duration: Math\.max\(0, duration - displayMs\)/);
  assert.match(player, /\}, 200\);/);
  // Frequency budget while playing, by construction: JS Animated
  // writes happen only on publish (1x/s), line change, seek and
  // pause -- the per-frame work is compositor-only. Count the
  // setValue call sites so a per-frame writer cannot sneak back.
  const karaokeWrites = (karaoke.match(/\.setValue\(/g) || []).length;
  assert.equal(karaokeWrites, 1, 'karaoke setValue only inside schedule()');
  const progressWrites = (player.match(/fillValue\.setValue\(/g) || []).length;
  assert.equal(progressWrites, 3, 'progress setValue only seek/pause/re-anchor');
  // Segment progress math the schedule seeds from (pure engine).
  const engine = await import(
    `file://${path.join(repo, 'LomaTunes-app-for-Android/src/services/lyricsEngine.js')}`);
  const segment = {startMs: 1000, endMs: 2000};
  assert.equal(engine.segmentProgress(segment, 500), 0);
  assert.equal(engine.segmentProgress(segment, 1500), 0.5);
  assert.equal(engine.segmentProgress(segment, 2500), 1);
  // Backdrop rendition caps: shared default unchanged, Windows
  // 128px pre-blurred upscale.
  const artwork = await import(
    `file://${path.join(repo, 'LomaTunes-app-for-Android/src/utils/artworkUrl.js')}`);
  assert.match(
    artwork.backdropArtworkUrl('https://lh3.googleusercontent.com/x=w1080-h1080'),
    /w512-h512/);
  assert.match(
    artwork.backdropArtworkUrl('https://lh3.googleusercontent.com/x=w1080-h1080', 128),
    /w128-h128/);
  assert.match(
    artwork.backdropArtworkUrl('https://i.ytimg.com/vi/abc/maxresdefault.jpg', 128),
    /\/default\.jpg/);
  assert.match(
    artwork.backdropArtworkUrl('https://i.ytimg.com/vi/abc/maxresdefault.jpg'),
    /\/hqdefault\.jpg/);
});

test('sibling per-sample work stays throttled or guarded', () => {
  const readRepo = p => fs.readFileSync(path.join(repo, p), 'utf8');
  const miniService = readRepo('LomaTunes-app-for-Android/src/services/miniPlayerService.js');
  const nowPlayingBar = readRepo('LomaTunes-app-for-Android/src/components/NowPlayingBar.js');
  const windowsApp = read('src/App.js');
  const playerEngine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  const miniWindow = read('native/LomaTunesMiniPlayer/MiniPlayerWindow.cpp');
  // Detached session: whole-queue copy+clean at most every 5s
  // (snapshot has no position), plus finish/pause/error.
  assert.match(miniService, /now - lastQueueSaveAt >= 5000/);
  assert.equal((miniService.match(/playerSession\.saveQueue/g) || []).length, 1);
  // Bottom bar / shell: identity guarded before setState, so no
  // updater runs on every status sample.
  assert.match(nowPlayingBar, /if \(!sameTrack\(trackRef\.current, nextTrack\)\)/);
  assert.doesNotMatch(nowPlayingBar, /setTrack\(\(previous\)/);
  assert.match(windowsApp, /hasTrackRef\.current !== next/);
  // Native log (80 lines) only on error/finish, never per emit.
  assert.doesNotMatch(playerEngine, /mediaType == "video"\) \{\s*out <</);
  assert.equal((playerEngine.match(/nativeLog/g) || []).length, 2);
  // Miniplayer frame timer starts on show and dies on hide/close.
  assert.equal((miniWindow.match(/KillTimer\(hwnd, kTimerId\)/g) || []).length, 2);
  assert.doesNotMatch(miniWindow, /SetTimer\(g_hwnd/);
});
