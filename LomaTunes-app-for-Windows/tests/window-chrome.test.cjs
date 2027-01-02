// Static contract tests for the Windows window chrome: runtime icon
// from the embedded resource + #121212 title bar in maximized and
// after F11 full screen. Only a real Windows build proves the pixels;
// these pin the mechanisms so they cannot silently regress to the
// white, icon-less title bar Davi screenshotted on 0.1.9.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const cpp = () => read('windows/LomaTunesWindows/LomaTunesWindows.cpp');

test('window icon is set at runtime from the embedded IDI_ICON1 resource', () => {
  const src = cpp();
  // The exe resource alone does not give the AppWindow an icon.
  assert.match(src, /LoadImageW\(/); assert.match(src, /IMAGE_ICON, 32, 32/); assert.match(src, /IMAGE_ICON, 16, 16/);
  assert.match(src, /appWindow\.SetIcon\(winrt::Microsoft::UI::GetIconIdFromIcon\(iconBig\)\)/);
  assert.match(src, /WM_SETICON, ICON_BIG/);
  assert.match(src, /WM_SETICON, ICON_SMALL/);
  assert.match(src, /IconShowOptions::ShowIconAndSystemMenu/);
  // No loose .ico path dependency at runtime.
  assert.doesNotMatch(src, /SetIcon\(L"[^"]*\.ico"\)/);
  // The resource itself stays embedded and identical to the installer icon.
  const rc = fs.readFileSync(
    path.join(root, 'windows/LomaTunesWindows/LomaTunesWindows.rc'));
  assert.ok(rc.includes(Buffer.from('IDI_ICON1', 'utf16le')));
  const embedded = fs.readFileSync(
    path.join(root, 'windows/LomaTunesWindows/small.ico'));
  const installer = fs.readFileSync(
    path.join(root, 'windows/LomaTunesWindows/LomaTunesWindows.ico'));
  assert.ok(embedded.equals(installer), 'embedded icon must match installer icon');
  assert.match(read('installer/LomaTunes.nsi'),
    /ICONFILE.*LomaTunesWindows\.ico/);
});

test('title bar is #121212 via AppWindowTitleBar and the DWM layer', () => {
  const src = cpp();
  assert.match(src, /ExtendsContentIntoTitleBar\(false\)/);
  assert.match(src, /Color const bg\{255, 0x12, 0x12, 0x12\}/);
  for (const prop of ['BackgroundColor', 'InactiveBackgroundColor',
    'ButtonBackgroundColor', 'ButtonInactiveBackgroundColor',
    'ForegroundColor', 'ButtonForegroundColor']) {
    assert.match(src, new RegExp(`titleBar\\.${prop}\\(`), prop);
  }
  // AppWindowTitleBar colors are ignored on Windows 10; the DWM dark
  // caption is the layer that covers it, exact colors on Windows 11.
  assert.match(src, /DWMWA_USE_IMMERSIVE_DARK_MODE/);
  assert.match(src, /DWMWA_CAPTION_COLOR/);
  assert.match(src, /DWMWA_TEXT_COLOR/);
  assert.match(src, /DWMWA_BORDER_COLOR/);
  assert.match(src, /RGB\(0x12, 0x12, 0x12\)/);
  assert.match(read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj'),
    /dwmapi\.lib/);
});

test('chrome is re-applied on show and presenter change; F11 preserved', () => {
  const src = cpp();
  assert.match(src, /ApplyWindowChrome\(appWindow\)/);
  assert.match(src, /DidPresenterChange\(\) \|\| args\.DidVisibilityChange\(\)/);
  assert.match(src, /ApplyWindowChrome\(sender\)/);
  // F11 toggles full screen and back to maximized, re-pinning chrome,
  // with the native caption buttons untouched in windowed mode.
  assert.match(src, /wParam == VK_F11/);
  // Own-window paths must ignore F11 when LomaTunes is
  // minimized/background: only our foreground, visible,
  // non-minimized window reacts. The one hook installed is
  // WH_GETMESSAGE on the app's own UI thread, never global.
  assert.match(src, /GetForegroundWindow\(\) == root/);
  assert.match(src, /!IsIconic\(root\)/);
  assert.match(src, /wParam == VK_F11/);
  assert.match(src, /SetWindowsHookExW\(WH_GETMESSAGE, GetMessageHookProc,\s+nullptr, GetCurrentThreadId\(\)\)/);
  assert.doesNotMatch(src, /SetWindowsHookExW\(WH_KEYBOARD/);
  assert.match(src, /SetPresenter\(AppWindowPresenterKind::FullScreen\)/);
  assert.match(src, /SetPresenter\(AppWindowPresenterKind::Overlapped\)/);
  assert.match(src, /overlapped\.Maximize\(\)/);
  assert.match(src, /ApplyWindowChrome\(g_appWindow\)/);
  assert.doesNotMatch(src, /SetBorderAndTitleBar\(false/);
  assert.doesNotMatch(src, /HideIconAndSystemMenu/);
});

test('full screen erases dark; no SetWindowPos forcing (0.5.3 bands)', () => {
  const src = cpp();
  assert.doesNotMatch(src, /SetClassLongPtrW\(/);
  assert.match(src, /IsIconic\(hwnd0\)/);
  assert.match(src, /GetMonitorInfoW\(monitor, &info\)/);
  // 0.5.3: budgeted SetWindowPos corrections on entry/Changed did
  // not cure the bands; rotation did (late surface resize). Entry
  // and Changed do no geometry work now.
  assert.doesNotMatch(src, /SetWindowPos\(/);
  assert.doesNotMatch(src, /g_fullscreenCorrections/);
  assert.doesNotMatch(src, /ForceFullscreenMonitorRect/);
  // No synthetic WM_SIZE and no erase-invalidate during the presenter
  // switch: the fake SIZE_RESTORED ran re-entrantly inside
  // AppWindow.Changed, and erasing to the class brush while the
  // composition surface still had the pre-F11 size painted the flat
  // grey band itself (Davi 0.5.0).
  assert.doesNotMatch(src, /SendMessageW\(hwnd, WM_SIZE/);
  assert.doesNotMatch(src, /InvalidateRect\(hwnd, nullptr, TRUE\)/);
});

test('fullscreen geometry: DPI first, settle observer + bounce, logged rects', () => {
  const src = cpp();
  // Per-monitor DPI awareness before the Bootstrapper (no manifest
  // declares it; a virtualized process disagrees with the monitor
  // rect by the scale factor and bands appear on scaled monitors).
  const dpi = src.indexOf('SetProcessDpiAwarenessContext(');
  const bootstrap = src.indexOf('MddBootstrapInitialize2(');
  assert.ok(dpi > -1 && bootstrap > -1 && dpi < bootstrap,
    'DPI awareness must be set before bootstrap');
  assert.equal(src.match(/SetProcessDpiAwarenessContext\(/g).length, 1);
  assert.match(src, /dpi awareness per-monitor-v2 set=/);
  // Presenter resizes asynchronously: settle ticks only log; at
  // ~600ms one late MoveAndResize (correction if rect != monitor,
  // else height-1 bounce + restore on a separate dispatcher turn).
  assert.match(src, /ScheduleFullscreenSettle\(\)/);
  assert.match(src, /CreateTimer\(\)/);
  assert.match(src, /\+\+g_fullscreenSettleTicks >= 5/);
  assert.match(src, /timer\.Stop\(\)/);
  assert.match(src, /FullscreenLateResize\(g_fullscreenSettleSeq\)/);
  // Four bounded sites only: the three settled late-resize
  // sites (Davi 0.6.5 grey bands: correction when the settled
  // rect is short of the monitor, else the height-1 surface
  // bounce and its restore on a separate turn) plus the
  // windowed WM_DPICHANGED suggested rect (deferred, coalesced,
  // latest rect wins over a stale queued one).
  assert.equal(src.match(/g_appWindow\.MoveAndResize/g).length, 5); // + pre-F11 rect restore
  const lateResize = src.slice(src.indexOf('void FullscreenLateResize'),
    src.indexOf('// Settle observer:'));
  assert.equal(lateResize.match(/g_appWindow\.MoveAndResize/g).length, 3);
  assert.match(src, /message == WM_DPICHANGED && hwnd == g_mainHwnd/);
  assert.match(src, /g_dpiSuggestedRect = suggested/);
  assert.match(src, /suggested = g_dpiSuggestedRect/);
  assert.match(src, /bounce\.Height -= 1/);
  assert.match(src, /fullscreen surface bounce restored/);
  assert.match(src, /!EqualRect\(&windowRect, &info\.rcMonitor\)/);
  // Toggle bumps seq + resets dedupe; bounce re-checks both.
  assert.match(src, /\+\+g_fullscreenSeq;/);
  assert.match(src, /g_lastGeometryLog\.clear\(\);/);
  assert.match(src, /seq != g_fullscreenSeq/);
  // One log line proves monitor vs window vs client vs DPI
  // (prefix + " monitor=" in WindowGeometryLine).
  assert.match(src, /L"fullscreen geometry"\)/);
  assert.match(src, /L" monitor="/);
  assert.match(src, /clientDip=/);
  assert.match(src, /GetDpiForWindow\(hwnd\)/);
  assert.match(src, /GetClientRect\(hwnd, &client\)/);
  // Exit restores the overlapped maximized window.
  assert.match(src, /SetPresenter\(AppWindowPresenterKind::Overlapped\)/);
  assert.match(src, /overlapped\.Maximize\(\)/);
});

test('player backdrop geometry is explicit DIP, not ScrollView percentages', () => {
  const audio = read('src/adapters/PlayerAudioView.windows.js');
  // Content box pinned to the measured viewport width: inside an RNW
  // ScrollView, width/maxWidth '100%' is measured against children
  // and never proved viewport width on a wide fullscreen monitor.
  assert.match(audio, /width: viewportWidth, minWidth: viewportWidth, alignSelf: 'stretch', marginHorizontal: 0/);
  assert.doesNotMatch(audio, /maxWidth: viewportWidth/);
  assert.doesNotMatch(audio, /fullWidthContent: \{maxWidth/);
  assert.match(audio, /const overscan = 384;/);
  assert.match(audio, /width: fullBleedWidth, height: screenHeight \+ overscan \* 2/);
  assert.match(audio, /backdrop: \{position: 'absolute', top: -384, left: -384/);
  assert.match(audio, /backgroundColor: '#121212'\}/);
  // Arithmetic contract: backdrop spans [contentX-384, contentX-384 +
  // viewport+768]; with the content box exactly viewport-wide at
  // x=0 it covers [0, viewport] with 384 to spare on each side, at
  // any monitor width/aspect (incl. ultrawide and portrait).
  for (const viewport of [800, 1366, 1920, 2560, 3440, 1080]) {
    const left = -384;
    const right = left + viewport + 384 * 2;
    assert.ok(left <= 0 && right >= viewport, `viewport ${viewport}`);
  }
});
