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
  assert.match(src, /LoadIconW\(g_instance, MAKEINTRESOURCEW\(IDI_ICON1\)\)/);
  assert.match(src, /appWindow\.SetIcon\(winrt::Microsoft::UI::GetIconIdFromIcon\(icon\)\)/);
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
  assert.match(read('installer/LomaTunes.iss'),
    /SetupIconFile=\.\.\\windows\\LomaTunesWindows\\LomaTunesWindows\.ico/);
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
  assert.match(src, /info->vkCode == VK_F11/);
  // Global hook must ignore F11 when LomaTunes is minimized/background:
  // only our foreground, visible, non-minimized window reacts.
  assert.match(src, /GetForegroundWindow\(\) == ourHwnd/);
  assert.match(src, /!IsIconic\(ourHwnd\)/);
  assert.match(src, /vkCode == VK_F11 && oursForeground/);
  assert.match(src, /SetPresenter\(AppWindowPresenterKind::FullScreen\)/);
  assert.match(src, /SetPresenter\(AppWindowPresenterKind::Overlapped\)/);
  assert.match(src, /overlapped\.Maximize\(\)/);
  assert.match(src, /ApplyWindowChrome\(g_appWindow\)/);
  assert.doesNotMatch(src, /SetBorderAndTitleBar\(false/);
  assert.doesNotMatch(src, /HideIconAndSystemMenu/);
});

test('full screen erases dark and forces monitor-size relayout (no white strip)', () => {
  const src = cpp();
  assert.match(src, /GCLP_HBRBACKGROUND/);
  assert.match(src, /CreateSolidBrush\(RGB\(0x12, 0x12, 0x12\)\)/);
  assert.match(src, /GetMonitorInfoW\(monitor, &info\)/);
  assert.match(src, /SWP_FRAMECHANGED \| SWP_SHOWWINDOW/);
  assert.match(src, /SendMessageW\(hwnd, WM_SIZE/);
});
