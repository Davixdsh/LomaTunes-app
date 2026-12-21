// F11 entry contract (Davi 0.6.3: "F11 nem entra em tela cheia",
// and when it used to enter it left white borders). The post-0.5.6
// containment replaced the global keyboard hook with a subclass on
// the top-level HWND only, but keyboard focus lives in the React
// Native island child window, so WM_KEYDOWN never reached it.
// Only a real Windows build proves the pixels; these pin the
// mechanism: whole own window tree subclassed, no global hook, no
// resize bounce, dark erase to the edges, one bounded geometry
// correction, and safe key/presenter/geometry logging.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(
  path.join(root, 'windows/LomaTunesWindows/LomaTunesWindows.cpp'), 'utf8');
const proc = src.slice(src.indexOf('LRESULT CALLBACK WindowSubclassProc(HWND hwnd, UINT message'),
  src.indexOf('// The entry point of the Win32 application'));

test('subclass covers the whole own window tree, not just the parent', () => {
  assert.match(src, /void SubclassWindowTree\(HWND root\)/);
  assert.match(src, /EnumChildWindows\(/);
  assert.match(src, /SetWindowSubclass\(child, WindowSubclassProc, 1, 0\)/);
  // New children, activation and show/presenter changes re-cover
  // the tree, coalesced on the dispatcher.
  assert.match(proc, /WM_PARENTNOTIFY/);
  assert.match(proc, /WM_ACTIVATE/);
  assert.match(src, /QueueSubclassWindowTree\(\)/);
  assert.match(src, /g_mainHwnd = hwnd;\s+SubclassWindowTree\(hwnd\);/);
  // Guards resolve the root window: foreground, visible, not
  // minimized -- F11 never fires minimized or in background.
  assert.match(proc, /GetAncestor\(hwnd, GA_ROOT\)/);
  assert.match(proc, /GetForegroundWindow\(\) == root/);
  assert.match(proc, /IsWindowVisible\(root\)/);
  assert.match(proc, /!IsIconic\(root\)/);
});

test('F11 enters, F11/Esc leave, auto-repeat ignored, no global hook', () => {
  assert.match(proc, /message == WM_KEYDOWN/);
  assert.match(proc, /wParam == VK_F11/);
  // Esc only leaves full screen; windowed Esc keeps its JS meaning.
  assert.match(proc, /wParam == VK_ESCAPE && isFullscreen/);
  assert.match(proc, /!\(lParam & \(1LL << 30\)\)/);
  // One coalesced transition per key press, deferred off the proc.
  assert.match(proc, /PostToUi\(g_toggleQueued, \[\] \{ ToggleFullscreen\(\); \}\)/);
  assert.doesNotMatch(src, /SetWindowsHookExW/);
  assert.doesNotMatch(src, /SetWindowsHookExW\(WH_KEYBOARD/);
  const toggle = src.slice(src.indexOf('void ToggleFullscreen()'),
    src.indexOf('// Own-window subclass only.'));
  assert.match(toggle, /SetPresenter\(AppWindowPresenterKind::FullScreen\)/);
  assert.match(toggle, /SetPresenter\(AppWindowPresenterKind::Overlapped\)/);
  assert.match(toggle, /overlapped\.Maximize\(\)/);
  // Safe diagnostics: key, presenter before/after, failure HRESULT.
  assert.match(toggle, /fullscreen key received presenterBefore=/);
  assert.match(toggle, /fullscreen presenterAfter=/);
  assert.match(toggle, /fullscreen toggle FAILED hr=0x/);
});

test('no white/grey borders: dark erase + bounded correction + surface bounce', () => {
  // Uncovered client area paints #121212, never the white class
  // brush; per-window erase, no shared class mutation.
  assert.match(proc, /message == WM_ERASEBKGND && root == g_mainHwnd/);
  assert.match(proc, /CreateSolidBrush\(RGB\(0x12, 0x12, 0x12\)\)/);
  assert.match(proc, /FillRect\(reinterpret_cast<HDC>\(wParam\), &client, darkBrush\)/);
  assert.doesNotMatch(src, /SetClassLongPtrW\(/);
  // Three MoveAndResize, all in the settled late-resize: correct
  // to the monitor rect when short, or one height-1 bounce +
  // restore when the window covers the monitor but the RN surface
  // did not follow (dark grey bands, Davi 0.6.5). No SetWindowPos,
  // no correction loop.
  assert.equal(src.match(/MoveAndResize\(/g).length, 3);
  assert.match(src, /bounce\.Height -= 1/);
  assert.match(src, /!EqualRect\(&windowRect, &info\.rcMonitor\)/);
  assert.doesNotMatch(src, /SetWindowPos\(/);
  const late = src.slice(src.indexOf('void FullscreenLateResize(int seq)'),
    src.indexOf('// Settle observer:'));
  assert.match(late, /seq != g_fullscreenSeq/);
  assert.match(late, /AppWindowPresenterKind::FullScreen/);
  assert.match(late, /fullscreen geometry corrected once to monitor rect/);
  assert.match(late, /fullscreen geometry settled/);
});

test('Home wheel and F11 share the subclass without conflict', () => {
  assert.match(proc, /WM_MOUSEWHEEL \|\| message == WM_MOUSEHWHEEL/);
  assert.match(proc, /home_scroll::IsActive\(\)/);
  assert.match(proc, /MK_CONTROL/);
  assert.match(proc, /ScreenToClient\(root, &point\)/);
  assert.match(proc, /home_scroll::ForwardWheel\(payload\)/);
  // Wheel payload coordinates are root-client DIP, as JS expects.
  assert.match(proc, /GetDpiForWindow\(root\)/);
});
