// Static contracts for the 0.5.1 video-surface/fullscreen audit.
// Davi's log proved: XamlControlsResources E_FAIL on a bare
// Application (manager initialized first), element Loaded at
// 1366x0, InitialBitrate(1400000) E_INVALIDARG against
// 191880,643977,798755,2513631,5160587, mediaFailed error=4
// hr=3222091467, grey bands on both sides in full screen, and a
// freeze leaving full screen. Only a real Windows build proves
// pixels/responsiveness; these pin the mechanisms and the exact
// bitrate arithmetic so they cannot silently regress.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const view = () => read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
const engine = () => read('native/LomaTunesPlayer/PlayerEngine.cpp');
const win = () => read('windows/LomaTunesWindows/LomaTunesWindows.cpp');

test('xaml application carries metadata provider and is created before the manager', () => {
  const src = view();
  assert.match(src, /ApplicationT<\s*VideoXamlApplication,\s*winrt::Microsoft::UI::Xaml::Markup::IXamlMetadataProvider>/);
  assert.match(src, /XamlControlsXamlMetaDataProvider m_provider/);
  assert.match(src, /winrt::make<VideoXamlApplication>\(\)/);
  // Order in EnsureXamlApplication: Application first, manager second.
  const appAt = src.indexOf('static winrt::Microsoft::UI::Xaml::Application app');
  const managerAt = src.indexOf('WindowsXamlManager manager');
  assert.ok(appAt > -1 && managerAt > appAt, 'application before manager');
  // Existing-application log distinguishes provider presence; the
  // resources merge is stage-tagged and bounded to two attempts.
  assert.match(src, /xaml application existing provider=/);
  assert.match(src, /controls resources failed stage=/);
  assert.match(src, /g_controlsResourcesAttempts >= 2/);
});

test('video element fills a root grid pinned to the Fabric frame size', () => {
  const src = view();
  const header = read('native/LomaTunesPlayer/LomaTunesVideoView.h');
  assert.match(header, /Controls::Grid m_root/);
  assert.match(header, /UpdateLayoutMetrics\(/);
  assert.match(src, /m_root\.Children\(\)\.Append\(m_element\)/);
  assert.match(src, /m_island\.Content\(m_root\)/);
  assert.doesNotMatch(src, /m_island\.Content\(m_element\)/);
  // Explicit DIP size from LayoutMetrics on root + element, logged.
  assert.match(src, /newLayoutMetrics\.Frame\.Width/);
  assert.match(src, /newLayoutMetrics\.Frame\.Height/);
  assert.match(src, /m_root\.Width\(m_frameWidth\)/);
  assert.match(src, /m_element\.Height\(m_frameHeight\)/);
  assert.match(src, /video-surface frame dip=/);
  assert.match(src, /island=/);
  // Force-frame never consumes its one shot at height 0.
  assert.match(src, /elementWidth > 0 && elementHeight > 0/);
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
  const hook = src.slice(src.indexOf('KeyboardHookProc'));
  assert.match(hook, /PostToUi\(g_toggleQueued/);
  // No presenter/window/file work inline in the low-level hook.
  const hookBody = hook.slice(0, hook.indexOf('CallNextHookEx'));
  assert.doesNotMatch(hookBody, /SetPresenter|SetWindowPos|ApplyWindowChrome|StartupLog/);
  // Leaving stops settle first and maximizes deferred.
  const toggle = src.slice(src.indexOf('void ToggleFullscreen()'),
    src.indexOf('HHOOK g_keyboardHook'));
  assert.ok(toggle.indexOf('StopFullscreenSettle()') <
    toggle.indexOf('SetPresenter(AppWindowPresenterKind::Overlapped)'));
  assert.match(toggle, /PostToUi\(g_restoreQueued/);
  assert.match(toggle, /overlapped\.Maximize\(\)/);
  // Changed only enqueues chrome/geometry.
  assert.match(src, /PostToUi\(g_chromeQueued, \[sender\] \{ ApplyWindowChrome\(sender\); \}\)/);
  assert.match(src, /PostToUi\(g_geometryQueued,/);
  // Correction budget + reentrancy guard stop resize loops.
  assert.match(src, /g_fullscreenCorrections < 3/);
  assert.match(src, /if \(g_inGeometryForce\) return;/);
  assert.match(src, /correction budget exhausted/);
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
  const audio = read('src/adapters/PlayerAudioView.windows.js');
  assert.match(audio, /alignSelf: 'stretch', marginHorizontal: 0/);
  assert.match(audio, /containerFull: \{flex: 1, width: '100%', alignSelf: 'stretch'/);
});
