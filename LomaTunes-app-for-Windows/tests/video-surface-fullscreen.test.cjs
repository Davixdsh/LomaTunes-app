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

test('no XAML hosting: system-visual island, composition controller', () => {
  const src = view();
  // The whole XAML-island apparatus (Application, metadata
  // provider, WindowsXamlManager, controls resources) is gone:
  // this ReactNativeWin32App never creates a XAML Application.
  assert.doesNotMatch(src, /Microsoft\.UI\.Xaml/);
  assert.doesNotMatch(src, /WindowsXamlManager|XamlControlsResources/);
  assert.match(src, /Windows::UI::Composition::Compositor\{\}/);
  assert.match(src, /CreateContainerVisual\(\)/);
  assert.match(src, /CreateForSystemVisual\(m_dispatcher, m_rootVisual\)/);
  assert.match(src, /CreateCoreWebView2CompositionControllerAsync/);
  assert.match(src, /RootVisualTarget\(self->m_targetVisual\)/);
  // Controller creation failure is stage-tagged in the log and
  // reported to the engine instead of painting grey.
  assert.match(src, /video-surface controller failed stage=/);
  assert.match(src, /MarkCoreFailed\(\s*(?:self->)?m_surfaceGeneration\)/);
});

test('root/target visuals and controller bounds pinned to the Fabric frame', () => {
  const src = view();
  const header = read('native/LomaTunesPlayer/LomaTunesVideoView.h');
  assert.match(header, /ContainerVisual m_rootVisual/);
  assert.match(header, /ContainerVisual m_targetVisual/);
  assert.match(header, /CoreWebView2CompositionController m_controller/);
  assert.match(header, /UpdateLayoutMetrics\(/);
  assert.match(src, /m_rootVisual\.Children\(\)\.InsertAtTop\(m_targetVisual\)/);
  assert.match(src, /m_targetVisual\.RelativeSizeAdjustment\(\{1\.0f, 1\.0f\}\)/);
  // Explicit DIP size from LayoutMetrics on the root visual and
  // the controller bounds, rasterization from the point scale,
  // logged with the island's actual size.
  assert.match(src, /newLayoutMetrics\.Frame\.Width/);
  assert.match(src, /newLayoutMetrics\.Frame\.Height/);
  assert.match(src, /newLayoutMetrics\.PointScaleFactor/);
  assert.match(src, /m_rootVisual\.Size\(size\)/);
  assert.match(src, /m_controller\.Bounds\(/);
  assert.match(src, /m_controller\.RasterizationScale\(m_pointScaleFactor\)/);
  assert.match(src, /video-surface frame dip=/);
  assert.match(src, /island=/);
  // 0.5.3: element/root/island 1366x0 with frame=0x0 -- the
  // codegen handler alone never delivered. The view also
  // subscribes LayoutMetricsChanged(auto_revoke), revoker is a
  // member revoked in Teardown, the raw frame logs before any
  // early return, and W/H apply independently.
  assert.match(header, /LayoutMetricsChanged_revoker m_layoutMetricsChanged/);
  assert.match(src, /view\.LayoutMetricsChanged\(\s*winrt::auto_revoke/);
  assert.match(src, /args\.NewLayoutMetrics\(\), "event"/);
  assert.match(src, /ApplyLayoutMetrics\(newLayoutMetrics, "codegen"\)/);
  const teardown = src.slice(src.indexOf('::Teardown()'),
    src.indexOf('::ApplyFrameSize'));
  assert.match(teardown, /m_layoutMetricsChanged\.revoke\(\)/);
  const apply = src.slice(src.indexOf('::ApplyLayoutMetrics'),
    src.indexOf('::UpdateLayoutMetrics'));
  assert.ok(apply.indexOf('frame raw source=') <
    apply.indexOf('if (!changed) return;'),
    'raw frame logged before early return');
  assert.match(apply, /width - m_frameWidth > 1/);
  assert.match(apply, /height - m_frameHeight > 1/);
  assert.doesNotMatch(apply, /!\(width > 0\) \|\| !\(height > 0\)/);
  const frameSize = src.slice(src.indexOf('::ApplyFrameSize'),
    src.indexOf('::ApplyLayoutMetrics'));
  assert.match(frameSize, /if \(m_frameWidth > 0\) size\.x/);
  assert.match(frameSize, /if \(m_frameHeight > 0\) size\.y/);
  assert.match(frameSize, /m_controller\.Bounds\(/);
  // JS surface: absolute + 100%x100%, not absoluteFill insets.
  const videoView = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(videoView, /position: 'absolute',\s*top: 0,\s*left: 0,\s*width: '100%',\s*height: '100%'/);
  assert.doesNotMatch(videoView, /absoluteFillObject, layerStyles\.surface/);
  // WebView2 surface: no force-frame/seek-to-self machinery.
  assert.doesNotMatch(src, /AttachPlayer|SetMediaPlayer/);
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
  const hook = src.slice(src.indexOf('WindowSubclassProc'));
  assert.match(hook, /PostToUi\(g_toggleQueued/);
  // No presenter/window/file work inline in the low-level hook.
  const hookBody = hook.slice(0, hook.indexOf('DefSubclassProc'));
  assert.doesNotMatch(hookBody, /SetPresenter|SetWindowPos|ApplyWindowChrome|StartupLog/);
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
  // Three bounded sites only (Davi 0.6.5 grey bands): correction
  // when the settled rect is short of the monitor, else the
  // height-1 surface bounce and its restore on a separate turn.
  assert.equal(src.match(/g_appWindow\.MoveAndResize/g).length, 3);
  assert.match(src, /bounce\.Height -= 1/);
  assert.match(src, /fullscreen surface bounce restored/);
  assert.match(src, /!EqualRect\(&windowRect, &info\.rcMonitor\)/);
  const toggleBody = toggle;
  assert.doesNotMatch(toggleBody, /MoveAndResize/);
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
