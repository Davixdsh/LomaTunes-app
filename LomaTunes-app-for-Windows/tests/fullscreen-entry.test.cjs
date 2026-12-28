// F11 entry contract (Davi 0.6.3: "F11 nem entra em tela cheia",
// and when it used to enter it left white borders). The post-0.5.6
// containment replaced the global keyboard hook with a subclass on
// the top-level HWND only, but keyboard focus lives in the React
// Native island child window, so WM_KEYDOWN never reached it.
// The subclass tree plus a WH_GETMESSAGE hook on the app's own UI
// thread (never global) cover queued keys to any child window;
// the subclass (sent messages, wheel, erase) and the WebView2
// page callback (focus in another process) stay as their own
// paths, and QueueFullscreenKey dedupes one press reported twice.
// Only a real Windows build proves the pixels; these pin the
// mechanism: whole own window tree subclassed, thread-only hook,
// no resize bounce, dark erase to the edges, one bounded geometry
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
  assert.match(src, /SetWindowSubclass\(child, WindowSubclassProc, kLomaSubclassId, 0\)/);
  assert.match(src, /kLomaSubclassId = 0x4C4F4D41/);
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
  // Every path funnels through HandleFullscreenKey: presses
  // queue typed (Esc stays exit-only, revalidated at drain),
  // deferred off the proc; a failed post drops the press.
  assert.match(proc, /HandleFullscreenKey\(wParam == VK_ESCAPE, 1\)/);
  const handle = src.slice(src.indexOf('bool HandleFullscreenKey(bool escape, int source = 0)'),
    src.indexOf('// Own-window paths only'));
  assert.match(handle, /if \(!QueueFullscreenKey\(escape, source\)\) return true;/);
  assert.match(handle, /PostToUi\(g_toggleQueued, \[\] \{ DrainPendingToggles\(\); \}\)/);
  assert.match(handle, /DropLastFullscreenKey\(\);\s+return false;/);
  assert.match(src, /while \(DequeueFullscreenKey\(escape\)\)/);
  assert.match(src, /Exit-only, revalidated now/);
  // WebView2 page path kept: focus inside the clip surface is in
  // another process, unreachable by subclass and thread hook.
  assert.match(src, /SetFullscreenKeyCallback\(/);
  assert.match(src, /if \(escape && !isFullscreen\) return false;\s+return HandleFullscreenKey\(escape, 3\);/);
  // No global/low-level keyboard hook, ever: the only hook
  // installed is WH_GETMESSAGE on this UI thread (below).
  assert.doesNotMatch(src, /SetWindowsHookExW\(WH_KEYBOARD/);
  assert.equal(src.match(/SetWindowsHookExW\(/g).length, 1);
  const toggle = src.slice(src.indexOf('void ToggleFullscreen()'),
    src.indexOf('// Own-window paths only'));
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
  assert.match(proc, /message == WM_ERASEBKGND && hwnd == g_mainHwnd/);
  assert.match(proc, /CreateSolidBrush\(RGB\(0x12, 0x12, 0x12\)\)/);
  assert.match(proc, /FillRect\(reinterpret_cast<HDC>\(wParam\), &client, darkBrush\)/);
  assert.doesNotMatch(src, /SetClassLongPtrW\(/);
  // Four MoveAndResize: three in the settled late-resize
  // (correct to the monitor rect when short, or one height-1
  // bounce + restore when the window covers the monitor but the
  // RN surface did not follow, Davi 0.6.5) plus the windowed
  // WM_DPICHANGED suggested-rect apply, deferred and coalesced
  // with the LATEST rect winning. No SetWindowPos, no loop.
  assert.equal(src.match(/MoveAndResize\(/g).length, 4);
  const dpi = proc.slice(proc.indexOf('WM_DPICHANGED'),
    proc.indexOf('WM_KEYDOWN'));
  assert.match(dpi, /PostToUi\(g_dpiQueued/);
  assert.match(dpi, /g_dpiSuggestedRect = suggested/);
  assert.match(dpi, /suggested = g_dpiSuggestedRect/);
  assert.equal(dpi.match(/MoveAndResize\(/g).length, 1);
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

test('WH_GETMESSAGE hook is own-UI-thread only and consumes handled keys', () => {
  // Installed for the message-loop thread before Start(),
  // removed after it returns; thread id is never 0 (global).
  assert.match(src,
    /g_getMessageHook = SetWindowsHookExW\(WH_GETMESSAGE, GetMessageHookProc,\s+nullptr, GetCurrentThreadId\(\)\);/);
  assert.doesNotMatch(src, /SetWindowsHookExW\([^)]*,\s*0\)/);
  assert.ok(src.indexOf('SetWindowsHookExW(WH_GETMESSAGE') <
    src.indexOf('reactNativeWin32App.Start()'));
  assert.ok(src.indexOf('reactNativeWin32App.Start()') <
    src.indexOf('UnhookWindowsHookEx(g_getMessageHook)'));
  assert.match(src, /WH_GETMESSAGE thread hook installed=/);
  const hook = src.slice(
    src.indexOf('LRESULT CALLBACK GetMessageHookProc'),
    src.indexOf('// The entry point of the Win32 application'));
  // Only messages being removed from this thread's queue, only
  // F11/Esc key-downs, auto-repeat ignored.
  assert.match(hook, /code >= 0 && wParam == PM_REMOVE/);
  assert.match(hook, /msg->message == WM_KEYDOWN/);
  assert.match(hook, /msg->wParam == VK_F11 \|\| msg->wParam == VK_ESCAPE/);
  assert.match(hook, /!\(msg->lParam & \(1LL << 30\)\)/);
  // Only our main window, foreground, visible, not minimized:
  // F11 never fires minimized, in background, or for another
  // own window (miniplayer) sharing the thread.
  assert.match(hook, /GetAncestor\(msg->hwnd, GA_ROOT\)/);
  assert.match(hook, /root == g_mainHwnd/);
  assert.match(hook, /GetForegroundWindow\(\) == root/);
  assert.match(hook, /IsWindowVisible\(root\)/);
  assert.match(hook, /!IsIconic\(root\)/);
  // Esc only leaves full screen (windowed Esc keeps its JS
  // meaning); a handled press is consumed so it cannot also
  // reach JS, and the chain always continues.
  assert.match(hook, /bool const escape = msg->wParam == VK_ESCAPE;/);
  assert.match(hook, /if \(\(!escape \|\| isFullscreen\) && HandleFullscreenKey\(escape, 2\)\)/);
  assert.match(hook, /msg->message = WM_NULL;/);
  assert.match(hook, /return CallNextHookEx\(g_getMessageHook, code, wParam, lParam\);/);
  // No presenter/window/file work inline in the hook: it only
  // queues through HandleFullscreenKey (deferred drain).
  assert.doesNotMatch(hook, /SetPresenter|SetWindowPos|StartupLog|MoveAndResize/);
});

test('QueueFullscreenKey dedupes one press reported twice (~150ms)', () => {
  const queue = src.slice(src.indexOf('bool QueueFullscreenKey(bool escape, int source) {'),
    src.indexOf('bool DequeueFullscreenKey'));
  assert.match(queue, /GetTickCount64\(\)/);
  assert.match(queue, /g_fullscreenKeyDedupe\.Accept\(\s+escape, source,/);
  assert.doesNotMatch(queue, /g_lastFullscreenKey/);
  assert.match(queue, /return false;/);
  const drop = src.slice(src.indexOf('void DropLastFullscreenKey() {'),
    src.indexOf('void DrainPendingToggles()'));
  // A failed post clears the mark: the second report of that
  // press must queue for real, not be deduped away.
  assert.match(drop, /g_fullscreenKeyDedupe\.Invalidate\(\);/);
  // Key-up releases into a tombstone, never clears the mark.
  assert.match(queue, /g_fullscreenKeyDedupe\.Release\(escape\);/);
  // Behavioral transcription of the queue/dedupe/drop rules,
  // tied to the C++ window constant read from the source.
  const windowMs = Number(fs.readFileSync(path.join(root,
    'native/LomaTunesPlayer/WebVideoPolicy.h'), 'utf8')
    .match(/kWindowMs = (\d+);/)[1]);
  assert.equal(windowMs, 150);
  let now = 0;
  const pending = [];
  let last = null;
  const queueKey = (escape, source = 2) => {
    if (last && last.escape === escape && last.source !== source &&
        now - last.tick < windowMs) {
      return false;
    }
    pending.push(escape);
    last = {escape, source, tick: now};
    return true;
  };
  const dropLast = () => {
    if (!pending.length) return;
    const escape = pending.pop();
    if (last && last.escape === escape) last = null;
  };
  // One F11 press reported by hook + subclass: queued once.
  assert.equal(queueKey(false), true);
  now = 40;
  assert.equal(queueKey(false, 1), false, 'duplicate report dropped');
  assert.deepEqual(pending, [false]);
  // A different key inside the window still queues typed.
  now = 60;
  assert.equal(queueKey(true), true, 'Esc after F11 queues');
  assert.deepEqual(pending, [false, true]);
  // The same key after the window is a new press (enter+leave).
  now = 60 + windowMs;
  assert.equal(queueKey(true), true, 'Esc after the window queues');
  now += windowMs;
  assert.equal(queueKey(false), true);
  assert.deepEqual(pending, [false, true, true, false]);
  // Failed post: dropped press can be reported again at once.
  dropLast();
  assert.deepEqual(pending, [false, true, true]);
  assert.equal(queueKey(false), true, 're-report after drop queues');
  assert.deepEqual(pending, [false, true, true, false]);
  // Same source fast repeat is a real second press; a report
  // of it from another source inside the window is not.
  now += 10;
  assert.equal(queueKey(false, 2), true, 'same-source repeat queues');
  now += 10;
  assert.equal(queueKey(false, 1), false, 'cross-source duplicate dropped');
  assert.deepEqual(pending, [false, true, true, false, false]);
  // Key-up tombstone: the mark survives release, so a late
  // other-source duplicate inside the window stays dropped
  // while a same-source fast second tap queues.
  const releaseKey = (escape) => {
    if (last && last.escape === escape) last.released = true;
  };
  releaseKey(false);
  now += 10;
  assert.equal(queueKey(false, 1), false,
    'late duplicate after key-up dropped');
  assert.equal(queueKey(false, 2), true,
    'same-source second tap after key-up queues');
  assert.deepEqual(pending, [false, true, true, false, false, false]);
});
