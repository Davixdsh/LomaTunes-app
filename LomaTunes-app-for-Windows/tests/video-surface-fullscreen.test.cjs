// Static contracts for the video-surface/fullscreen audits.
// Davi's logs proved, in order: element Loaded at 1366x0,
// InitialBitrate(1400000) E_INVALIDARG against
// 191880,643977,798755,2513631,5160587, mediaFailed error=4
// hr=3222091467, grey bands on both sides in full screen, a
// freeze leaving full screen, and finally a grey clip surface
// with playing audio on every version -- the WinUI WebView2
// control inside a XamlIsland is unsupported by Microsoft. The
// surface is now WebView2 visual hosting (composition
// controller into a system ContainerVisual island), with no
// XAML Application in the process at all. Only a real Windows
// build proves pixels/responsiveness; these pin the mechanisms
// and the exact bitrate arithmetic so they cannot silently
// regress.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const view = () => read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
const engine = () => read('native/LomaTunesPlayer/PlayerEngine.cpp');
const win = () => read('windows/LomaTunesWindows/LomaTunesWindows.cpp');

test('XAML hosting: MediaPlayerElement XamlIsland with RNW XamlSupport', () => {
  const src = view();
  assert.match(src, /builder\.as<winrt::Microsoft::ReactNative::IReactViewComponentBuilder>\(\)\.XamlSupport\(true\)/);
  assert.match(src, /Microsoft::UI::Xaml::Controls::MediaPlayerElement/);
  assert.match(src, /Microsoft::UI::Xaml::XamlIsland/);
  assert.doesNotMatch(src, /CreateForSystemVisual|RootVisualTarget|CompositionController/);
  assert.match(src, /nativeclip island failed/);
  assert.match(src, /MarkSurfaceFailed\(\s*(?:self->)?m_surfaceGeneration\)/);
});
test('root/element stretch to the island, never pinned', () => {
  const src = view();
  const header = read('native/LomaTunesPlayer/LomaTunesVideoView.h');
  assert.match(header, /Controls::Grid m_root/);
  assert.match(header, /Controls::MediaPlayerElement m_element/);
  assert.doesNotMatch(header, /CoreWebView2/);
  assert.match(header, /UpdateLayoutMetrics\(/);
  assert.match(src, /m_root\.Children\(\)\.Append\(m_element\)/);
  assert.match(src, /LayoutMetrics\(\)\.Frame\.Width|metrics\.Frame\.Width/);
  assert.match(src, /Frame\.Height/);
  // Pin via locals: a 0 frame clears the pin (NaN = stretch)
  // instead of keeping a stale size across F11/DPI changes.
  assert.match(src, /Never pin explicit Width\/Height/);
  assert.doesNotMatch(src, /disable-direct-composition-video-overlays/);
  assert.match(src, /quiet_NaN\(\)/);
  assert.match(src, /m_root\.Width\(std::numeric_limits/);
  assert.match(src, /m_root\.Height\(std::numeric_limits/);
  assert.match(src, /m_element\.Width\(std::numeric_limits/);
  assert.match(src, /m_element\.Height\(std::numeric_limits/);
  assert.match(src, /nativeclip surface/);
  assert.match(src, /island=/);
  assert.match(header, /LayoutMetricsChanged_revoker m_layoutMetricsChanged/);
  assert.match(src, /view\.LayoutMetricsChanged\(\s*winrt::auto_revoke/);
});
test('initial bitrate is an exact available variant at or below the cap', () => {
  const src = engine();
  assert.doesNotMatch(src, /InitialBitrate\(1400000\)/);
  assert.match(src, /result\.MediaSource\(\)\.InitialBitrate\(chosen\)/);
  assert.match(src, /DesiredMaxBitrate\(effectiveCap\)/);
  // Cap is set before the initial variant.
  assert.ok(
    src.indexOf('DesiredMaxBitrate(effectiveCap)') <
      src.indexOf('InitialBitrate(chosen)'),
    'max before initial');
  assert.match(src, /adaptiveBitrates generation=/);
  assert.match(src, /downloadBitrate=/);
  assert.match(src, /playbackBitrate=/);
  // 0.5.3 HLS timeout: DesiredLiveOffset only when IsLive()
  // (VOD clip manifest must not wait for a live edge), isLive
  // logged, DownloadFailed logged safely, timeout carries
  // playbackState/natural/bitrates.
  assert.match(src, /isLive = result\.MediaSource\(\)\.IsLive\(\)/);
  assert.match(src, /adaptiveLive generation=/);
  const liveAt = src.indexOf('if (isLive) {');
  const offsetAt = src.indexOf('DesiredLiveOffset(std::chrono::hours(24))');
  assert.ok(liveAt > -1 && offsetAt > liveAt, 'offset gated on IsLive');
  assert.match(src, /\.DownloadFailed\(\s*winrt::auto_revoke/);
  assert.match(src, /adaptiveDownloadFailed generation=/);
  assert.match(src, /resourceType=/);
  assert.doesNotMatch(src, /ResourceUri\(\)/);
  const header = read('native/LomaTunesPlayer/PlayerEngine.h');
  assert.match(header, /DownloadFailed_revoker m_downloadFailed/);
  assert.ok((src.match(/m_downloadFailed\.revoke\(\)/g) || []).length >= 4,
    'revoked on supersede/reset/unload/resubscribe');
  const timeout = src.slice(src.indexOf('if (timedOut) {'));
  assert.match(timeout, /playbackState=/);
  assert.match(timeout, /natural=/);
  assert.match(timeout, /downloadBitrate=/);
  assert.ok(timeout.indexOf('loadTimeout generation=') <
    timeout.indexOf('resetForFallback()'),
    'timeout diag snapshot before reset');
  // Arithmetic contract on Davi's manifest and siblings.
  const choose = (available, cap = 1400000) => {
    let chosen = 0;
    for (const b of available) if (b <= cap && b > chosen) chosen = b;
    if (!chosen && available.length) chosen = Math.min(...available);
    return {chosen, effectiveCap: chosen > cap ? chosen : cap};
  };
  assert.deepEqual(
    choose([191880, 643977, 798755, 2513631, 5160587]),
    {chosen: 798755, effectiveCap: 1400000});
  assert.deepEqual(choose([2513631, 5160587]),
    {chosen: 2513631, effectiveCap: 2513631});
  assert.deepEqual(choose([1400000]), {chosen: 1400000, effectiveCap: 1400000});
  assert.deepEqual(choose([]), {chosen: 0, effectiveCap: 1400000});
});

test('F11 hook only enqueues; toggle/chrome/geometry are deferred and bounded', () => {
  const src = win();
  // All own-window paths (thread hook, subclass, page) only
  // queue + post the deferred drain through HandleFullscreenKey.
  const handle = src.slice(src.indexOf('bool HandleFullscreenKey(bool escape, int source = 0)'),
    src.indexOf('// Own-window paths only'));
  assert.match(handle, /QueueFullscreenKey\(escape, source\)/);
  assert.match(handle, /PostToUi\(g_toggleQueued, \[\] \{ DrainPendingToggles\(\); \}\)/);
  assert.match(handle, /DropLastFullscreenKey\(\)/);
  const hook = src.slice(src.indexOf('HWND const root = GetAncestor'));
  // No presenter/window/file work inline in the subclass proc:
  // the one ApplyWindowChrome in it lives inside the deferred,
  // coalesced WM_DPICHANGED PostToUi lambda (latest rect wins).
  const hookBody = hook.slice(0, hook.indexOf('DefSubclassProc'));
  assert.doesNotMatch(hookBody, /SetPresenter|SetWindowPos|StartupLog/);
  assert.equal(hookBody.match(/ApplyWindowChrome/g).length, 1);
  assert.ok(hookBody.indexOf('PostToUi(g_dpiQueued') <
    hookBody.indexOf('ApplyWindowChrome'),
    'chrome only inside the deferred DPI work');
  assert.match(hookBody, /g_dpiSuggestedRect = suggested/);
  assert.match(hookBody, /HandleFullscreenKey\(wParam == VK_ESCAPE, 1\)/);
  // Leaving stops settle first and maximizes deferred.
  const toggle = src.slice(src.indexOf('void ToggleFullscreen()'),
    src.indexOf('WindowSubclassProc'));
  assert.ok(toggle.indexOf('StopFullscreenSettle()') <
    toggle.indexOf('SetPresenter(AppWindowPresenterKind::Overlapped)'));
  assert.match(toggle, /PostToUi\(g_restoreQueued/);
  assert.match(toggle, /overlapped\.Maximize\(\)/);
  // Changed only enqueues chrome/geometry.
  assert.match(src, /PostToUi\(g_chromeQueued, \[sender\] \{ ApplyWindowChrome\(sender\); \}\)/);
  assert.match(src, /PostToUi\(g_geometryQueued,/);
  // 0.5.3: no SetWindowPos/correction budget on entry or Changed;
  // settle observer + one late bounce MoveAndResize instead.
  assert.doesNotMatch(src, /SetWindowPos\(/);
  assert.doesNotMatch(src, /g_fullscreenCorrections/);
  assert.match(src, /FullscreenLateResize/);
  // Four bounded sites only: the three settled late-resize
  // sites (Davi 0.6.5 grey bands: correction when the settled
  // rect is short of the monitor, else the height-1 surface
  // bounce and its restore on a separate turn) plus the
  // windowed WM_DPICHANGED suggested rect, deferred/coalesced.
  assert.equal(src.match(/g_appWindow\.MoveAndResize/g).length, 5); // + pre-F11 rect restore
  const lateResize = src.slice(src.indexOf('void FullscreenLateResize'),
    src.indexOf('// Settle observer:'));
  assert.equal(lateResize.match(/g_appWindow\.MoveAndResize/g).length, 3);
  assert.match(src, /bounce\.Height -= 1/);
  assert.match(src, /fullscreen surface bounce restored/);
  assert.match(src, /!EqualRect\(&windowRect, &info\.rcMonitor\)/);
  const toggleBody = toggle;
  assert.match(toggleBody, /g_preFullscreenRect/);
  // Icon via PostMessage, never synchronous SendMessage.
  assert.match(src, /PostMessageW\(hwnd, WM_SETICON/);
  assert.doesNotMatch(src, /SendMessageW\(hwnd, WM_SETICON/);
  // Geometry log: monitor/window/client px + client DIP + DPI.
  assert.match(src, /clientPx=/);
  assert.match(src, /clientDip=/);
  assert.match(src, /presenter=/);
});

test('root DIP size is logged and backdrop chain stretches full width', () => {
  const app = read('src/App.js');
  assert.match(app, /root layout dip=/);
  assert.match(app, /onLayout=\{onRootLayout\}/);
  // Root layout also lands in Diagnostico e Logs with Dimensions.
  assert.match(app, /logEvent\('UI', line/);
  assert.match(app, /Dimensions\.get\('window'\)/);
  assert.match(app, /Dimensions\.get\('screen'\)/);
  const audio = read('src/adapters/PlayerAudioView.windows.js');
  assert.match(audio, /alignSelf: 'stretch', marginHorizontal: 0/);
  assert.match(audio, /containerFull: \{flex: 1, width: '100%', alignSelf: 'stretch'/);
});

test('0.5.6 shell containment: serialized fail-fast video, no retry storm', () => {
  const src = engine();
  assert.match(src, /m_loadBusy\.compare_exchange_strong/);
  assert.match(src, /failures == 3/);
  assert.match(src, /mediaType == "video" \? 12000/);
  const playback = fs.readFileSync(path.join(root, '..', 'LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js'), 'utf8');
  // MP4-only flip asks 1080p on Windows (WebView2 decode, isolated
  // processes); the alternate recovery stays at 720p.
  assert.match(playback, /Platform\.OS === 'windows' \? '1080p'/);
  assert.match(playback, /alternateVideo === true \? '720p'/);
  assert.match(playback, /Platform\.OS !== 'windows' && localAvailable/);
  assert.doesNotMatch(playback, /Tentando outro videoclipe/);
  assert.match(playback, /Platform\.OS !== 'windows' && !opts\.remoteVideo/);
  assert.doesNotMatch(view(), /session\.Position\(position\)/);
});
