// LomaTunesWindows.cpp : Defines the entry point for the application.
//

#include "pch.h"
#include "LomaTunesWindows.h"

#include "AutolinkedNativeModules.g.h"

// Windows App SDK Bootstrapper (unpackaged, framework-dependent): the
// Framework package must join the process package graph before any WinUI 3
// API is touched. Auto-initialization is disabled in the .vcxproj
// (WindowsAppSdkBootstrapInitialize=false) so this explicit call is the
// single initialization point, with real error handling.
#include <MddBootstrap.h>
#include <WindowsAppSDK-VersionInfo.h>
#include <dwmapi.h>
#pragma comment(lib, "gdi32.lib") // CreateSolidBrush (dark window erase)
#include <shlobj.h>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <mutex>
#include <utility>
#include <winrt/Windows.ApplicationModel.Core.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.UI.h>

#include "NativeModules.h"

// Stage 2/3 native modules defined in this app project.
#include "../../native/LomaTunesPython/LomaTunesPythonModule.h"
#include "../../native/LomaTunesPlayer/LomaTunesPlayerModule.h"
#include "../../native/LomaTunesPlayer/LomaTunesVideoView.h"
#include "../../native/LomaTunesMiniPlayer/LomaTunesMiniPlayerModule.h"

// A PackageProvider containing any turbo modules you define within this app project
struct CompReactPackageProvider
    : winrt::implements<CompReactPackageProvider, winrt::Microsoft::ReactNative::IReactPackageProvider> {
 public: // IReactPackageProvider
  void CreatePackage(winrt::Microsoft::ReactNative::IReactPackageBuilder const &packageBuilder) noexcept {
    AddAttributedModules(packageBuilder, true);
    winrt::LomaTunesWindows::implementation::RegisterLomaTunesVideoViewNativeComponent(packageBuilder);
  }
};


// Startup diagnostics: %LOCALAPPDATA%\LomaTunes\logs\startup.log
// Records each initialization stage so a white screen is diagnosable
// from the installed app alone. No tokens/cookies/headers are logged.
namespace {
std::mutex g_logMutex;
std::wstring StartupLogPath() {
  PWSTR localAppData = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData))) {
    return L"";
  }
  std::wstring dir{localAppData};
  CoTaskMemFree(localAppData);
  dir += L"\\LomaTunes";
  CreateDirectoryW(dir.c_str(), nullptr);
  dir += L"\\logs";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\startup.log";
}
void StartupLog(std::wstring const &message) {
  std::lock_guard<std::mutex> lock(g_logMutex);
  std::wstring path = StartupLogPath();
  if (path.empty()) return;
  FILE *file = nullptr;
  if (_wfopen_s(&file, path.c_str(), L"a, ccs=UTF-8") != 0 || !file) return;
  SYSTEMTIME now{};
  GetLocalTime(&now);
  fwprintf(file, L"%04d-%02d-%02d %02d:%02d:%02d.%03d %s\n", now.wYear, now.wMonth,
           now.wDay, now.wHour, now.wMinute, now.wSecond, now.wMilliseconds,
           message.c_str());
  fclose(file);
}
} // namespace

namespace {
// AsyncStorage's Windows implementation falls back to
// ApplicationData::Current().LocalFolder(), which throws without package
// identity. Point it at %LOCALAPPDATA%\LomaTunes (mutable user data,
// outside the install directory) through its documented property instead.
void ConfigureAsyncStoragePath() {
  PWSTR localAppData = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData))) {
    return;
  }
  std::wstring dir{localAppData};
  CoTaskMemFree(localAppData);
  dir += L"\\LomaTunes";
  CreateDirectoryW(dir.c_str(), nullptr);
  auto properties = winrt::Windows::ApplicationModel::Core::CoreApplication::Properties();
  properties.Insert(L"React-Native-Community-Async-Storage-Database-Path",
                    winrt::box_value(winrt::hstring{dir + L"\\AsyncStorage.db"}));
}
} // namespace

namespace {
// Window chrome: custom icon + #121212 title bar, in every presenter.
//
// The .ico embedded in the exe (IDI_ICON1, same artwork the installer
// uses) is NOT picked up by the WinUI/AppWindow window on its own: the
// window showed no icon until SetIcon is called at runtime with the
// embedded resource. Likewise, AppWindowTitleBar colors alone left a
// white title bar: they are ignored on Windows 10, and they were only
// applied once before ReactNativeWin32App::Start() shows the window.
// So ApplyWindowChrome layers every mechanism and is re-applied when
// the window becomes visible and whenever the presenter changes
// (maximized <-> F11 full screen), which keeps the native caption
// buttons and the system icon/menu intact in windowed mode. In full
// screen the presenter hides the title bar entirely; leaving it
// re-applies the chrome to the restored overlapped window.
HINSTANCE g_instance = nullptr;

// All presenter/chrome/geometry work runs deferred on the UI
// dispatcher, coalesced by flag. Davi's 0.5.1 freeze on LEAVING
// full screen had three synchronous reentrancy paths into the same
// window: the WH_KEYBOARD_LL hook did SetPresenter + Maximize +
// SetWindowPos + chrome (SendMessage + file IO) inline; the
// AppWindow.Changed handler answered size/presenter changes with an
// inline SetWindowPos that could raise Changed again (a correction
// the presenter kept undoing would loop forever); and the settle
// timer kept forcing the monitor rect while the presenter was
// restoring. Posting breaks every cycle: the hook only enqueues,
// Changed only enqueues, and leaving full screen stops the settle
// timer before the presenter changes.
winrt::Microsoft::UI::Dispatching::DispatcherQueue g_uiQueue{nullptr};
std::atomic<bool> g_toggleQueued{false};
std::atomic<bool> g_geometryQueued{false};
std::atomic<bool> g_chromeQueued{false};
std::atomic<bool> g_restoreQueued{false};

void CaptureUiQueue() {
  if (g_uiQueue) return;
  try {
    g_uiQueue =
        winrt::Microsoft::UI::Dispatching::DispatcherQueue::
            GetForCurrentThread();
  } catch (...) {
  }
}

template <typename Work>
bool PostToUi(std::atomic<bool> &queued, Work &&work) {
  if (queued.exchange(true)) return true;  // already pending: coalesce
  CaptureUiQueue();
  bool posted = false;
  if (g_uiQueue) {
    try {
      posted = g_uiQueue.TryEnqueue(
          [&queued, work = std::forward<Work>(work)]() mutable {
            queued = false;
            work();
          });
    } catch (...) {
      posted = false;
    }
  }
  if (!posted) queued = false;
  return posted;
}

void ApplyWindowChrome(winrt::Microsoft::UI::Windowing::AppWindow const &appWindow) {
  CaptureUiQueue();
  if (!appWindow) return;
  using namespace winrt::Microsoft::UI::Windowing;
  bool iconApplied = false;
  try {
    // System-drawn title bar (icon, title, caption buttons), never
    // extended content: the React Native canvas stays below it.
    if (auto titleBar = appWindow.TitleBar()) {
      titleBar.ExtendsContentIntoTitleBar(false);
      titleBar.IconShowOptions(IconShowOptions::ShowIconAndSystemMenu);
      // #121212, same as the shared JS theme in App.js.
      winrt::Windows::UI::Color const bg{255, 0x12, 0x12, 0x12};
      winrt::Windows::UI::Color const fg{255, 0xFF, 0xFF, 0xFF};
      winrt::Windows::UI::Color const hover{255, 0x2A, 0x2A, 0x2A};
      winrt::Windows::UI::Color const pressed{255, 0x3A, 0x3A, 0x3A};
      titleBar.BackgroundColor(bg);
      titleBar.ForegroundColor(fg);
      titleBar.InactiveBackgroundColor(bg);
      titleBar.InactiveForegroundColor(fg);
      titleBar.ButtonBackgroundColor(bg);
      titleBar.ButtonForegroundColor(fg);
      titleBar.ButtonHoverBackgroundColor(hover);
      titleBar.ButtonHoverForegroundColor(fg);
      titleBar.ButtonPressedBackgroundColor(pressed);
      titleBar.ButtonPressedForegroundColor(fg);
      titleBar.ButtonInactiveBackgroundColor(bg);
      titleBar.ButtonInactiveForegroundColor(fg);
    }
    // Runtime icon from the resource embedded in this exe (no loose
    // .ico file needs to ship next to LomaTunes.exe). LoadIcon returns
    // a shared handle owned by the system: never DestroyIcon it.
    if (HICON icon = LoadIconW(g_instance, MAKEINTRESOURCEW(IDI_ICON1))) {
      appWindow.SetIcon(winrt::Microsoft::UI::GetIconIdFromIcon(icon));
      iconApplied = true;
      if (HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id())) {
        // Post, never Send: a synchronous WM_SETICON re-enters the
        // RNW window procedure from inside presenter changes.
        PostMessageW(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(icon));
        PostMessageW(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(icon));
      }
    }
  } catch (...) {
    StartupLog(L"window chrome (title bar/icon) setup failed; continuing");
  }
  // DWM layer: immersive dark mode is what actually darkens the
  // caption on Windows 10 (AppWindowTitleBar colors are ignored
  // there); caption/text/border colors pin the exact #121212 on
  // Windows 11. Older builds reject unknown attributes, harmlessly.
  try {
    if (HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id())) {
      // Dark class background: any client area the RN canvas has not
      // repainted yet (presenter switches resize the window before the
      // canvas follows) must erase to the app background, never white.
      // This was the white strip on the right/bottom in full screen.
      static HBRUSH darkBrush = CreateSolidBrush(RGB(0x12, 0x12, 0x12));
      static bool darkBrushSet = false;
      if (!darkBrushSet) {
        SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND,
                         reinterpret_cast<LONG_PTR>(darkBrush));
        darkBrushSet = true;
      }
      // No InvalidateRect(erase) here: ApplyWindowChrome runs on every
      // presenter change, and erasing the whole client to the class
      // brush while the composition surface still has the old size
      // painted a flat band over the not-yet-resized canvas during
      // the F11 switch. The brush only matters for genuinely
      // uncovered client area, which Windows erases on its own.
      BOOL dark = TRUE;
      if (FAILED(DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE,
                                       &dark, sizeof(dark)))) {
        // Pre-20H1 Windows 10 used attribute 19 for the same flag.
        DwmSetWindowAttribute(hwnd, static_cast<DWMWINDOWATTRIBUTE>(19),
                              &dark, sizeof(dark));
      }
      COLORREF const caption = RGB(0x12, 0x12, 0x12);
      COLORREF const text = RGB(0xFF, 0xFF, 0xFF);
      DwmSetWindowAttribute(hwnd, DWMWA_CAPTION_COLOR, &caption, sizeof(caption));
      DwmSetWindowAttribute(hwnd, DWMWA_TEXT_COLOR, &text, sizeof(text));
      DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, &caption, sizeof(caption));
    }
  } catch (...) {
  }
  std::wstring const chromeLog =
      std::wstring(L"window chrome applied: icon=") +
      (iconApplied ? L"embedded IDI_ICON1" : L"FAILED") +
      L" titlebar=#121212 customizationSupported=" +
      (AppWindowTitleBar::IsCustomizationSupported() ? L"yes" : L"no");
  static std::wstring lastChromeLog;
  if (chromeLog != lastChromeLog) {
    lastChromeLog = chromeLog;
    StartupLog(chromeLog);
  }
}

// F11 toggles true full screen (borderless presenter) and back to the
// overlapped window, keeping minimize/maximize/close in windowed mode.
winrt::Microsoft::UI::Windowing::AppWindow g_appWindow{nullptr};

// Fullscreen must cover the whole monitor, at any aspect ratio and
// DPI (Davi 0.4.5/0.5.0/0.5.1/0.5.3: grey bands on both sides).
// Geometry audit: monitor, window, client and the RN root are four
// different rectangles; this logs the first three in px plus the
// client in DIP and the DPI, deduped per toggle, so one
// startup.log proves which rectangle is short. The JS root logs
// its own DIP size on layout (App.js) and to Diagnostico e Logs,
// completing the chain.
//
// 0.5.3 evidence changed the mechanism: the bands survived the
// budgeted SetWindowPos corrections on entry and on every
// AppWindow.Changed, but rotating the monitor portrait ->
// landscape cured them -- the RN/composition surface had simply
// not resized to the presenter rect until a real, late size
// change forced it. So entry and Changed now do NO geometry
// work at all: SetPresenter + chrome only, a settle observer
// that only logs, and after the presenter settles (~600ms) one
// deliberate late size change -- the rotation equivalent:
//   - window rect != monitor rect: one late MoveAndResize to the
//     monitor rect;
//   - window rect == monitor rect: bounce MoveAndResize to
//     monitor height-1, then restore the full monitor rect on a
//     separate dispatcher turn, forcing DidSizeChange twice.
// No SetWindowPos, no correction budget, no fighting the
// presenter from Changed (that loop was the leave-fullscreen
// freeze). Every toggle bumps a sequence number and resets the
// geometry-log dedupe, and the bounce/restore turns re-check
// sequence + presenter, so leaving fullscreen mid-bounce can
// never resize the restored overlapped window.
int g_fullscreenSeq = 0;
std::wstring g_lastGeometryLog;

std::wstring WindowGeometryLine(
    winrt::Microsoft::UI::Windowing::AppWindow const &appWindow,
    wchar_t const *prefix) {
  using namespace winrt::Microsoft::UI::Windowing;
  HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id());
  if (!hwnd) return L"";
  HMONITOR monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
  if (!monitor) return L"";
  MONITORINFO info{sizeof(MONITORINFO)};
  if (!GetMonitorInfoW(monitor, &info)) return L"";
  RECT const &r = info.rcMonitor;
  RECT windowRect{};
  GetWindowRect(hwnd, &windowRect);
  RECT client{};
  GetClientRect(hwnd, &client);
  UINT const dpi = GetDpiForWindow(hwnd);
  long const clientWidthPx = client.right - client.left;
  long const clientHeightPx = client.bottom - client.top;
  long const clientWidthDip =
      dpi ? MulDiv(clientWidthPx, 96, static_cast<int>(dpi)) : clientWidthPx;
  long const clientHeightDip =
      dpi ? MulDiv(clientHeightPx, 96, static_cast<int>(dpi)) : clientHeightPx;
  auto const kind = appWindow.Presenter().Kind();
  wchar_t const *presenter =
      kind == AppWindowPresenterKind::FullScreen ? L"fullscreen"
      : kind == AppWindowPresenterKind::Overlapped ? L"overlapped"
                                                   : L"other";
  return std::wstring(prefix) + L" seq=" +
         std::to_wstring(g_fullscreenSeq) + L" monitor=" +
         std::to_wstring(r.left) + L"," + std::to_wstring(r.top) +
         L" " + std::to_wstring(r.right - r.left) + L"x" +
         std::to_wstring(r.bottom - r.top) + L" window=" +
         std::to_wstring(windowRect.left) + L"," +
         std::to_wstring(windowRect.top) + L" " +
         std::to_wstring(windowRect.right - windowRect.left) + L"x" +
         std::to_wstring(windowRect.bottom - windowRect.top) +
         L" clientPx=" + std::to_wstring(clientWidthPx) + L"x" +
         std::to_wstring(clientHeightPx) + L" clientDip=" +
         std::to_wstring(clientWidthDip) + L"x" +
         std::to_wstring(clientHeightDip) + L" dpi=" +
         std::to_wstring(dpi) + L" presenter=" + presenter +
         L" fg=" + (GetForegroundWindow() == hwnd ? L"1" : L"0");
}

void LogWindowGeometry(
    winrt::Microsoft::UI::Windowing::AppWindow const &appWindow,
    wchar_t const *prefix) {
  std::wstring const line = WindowGeometryLine(appWindow, prefix);
  if (!line.empty() && line != g_lastGeometryLog) {
    g_lastGeometryLog = line;
    StartupLog(line);
  }
}

// One late size change after the presenter settles (see above).
// Runs on the UI dispatcher; the restore half of the bounce is a
// separate dispatcher turn so each size is really delivered.
std::atomic<bool> g_bounceQueued{false};
void FullscreenLateResize(int seq) {
  using namespace winrt::Microsoft::UI::Windowing;
  try {
    if (!g_appWindow || seq != g_fullscreenSeq ||
        g_appWindow.Presenter().Kind() !=
            AppWindowPresenterKind::FullScreen) {
      return;
    }
    HWND hwnd =
        winrt::Microsoft::UI::GetWindowFromWindowId(g_appWindow.Id());
    if (!hwnd) return;
    HMONITOR monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    if (!monitor) return;
    MONITORINFO info{sizeof(MONITORINFO)};
    if (!GetMonitorInfoW(monitor, &info)) return;
    RECT const &r = info.rcMonitor;
    RECT windowRect{};
    GetWindowRect(hwnd, &windowRect);
    bool const mismatch =
        windowRect.left != r.left || windowRect.top != r.top ||
        windowRect.right != r.right || windowRect.bottom != r.bottom;
    LogWindowGeometry(g_appWindow, L"fullscreen geometry");
    if (mismatch) {
      // Single late correction to the monitor rect; the size
      // change itself is what forces the surface relayout.
      StartupLog(L"fullscreen late correction seq=" +
                 std::to_wstring(seq) + L" MoveAndResize monitor=" +
                 std::to_wstring(r.right - r.left) + L"x" +
                 std::to_wstring(r.bottom - r.top));
      g_appWindow.MoveAndResize(winrt::Windows::Graphics::RectInt32{
          static_cast<int32_t>(r.left), static_cast<int32_t>(r.top),
          static_cast<int32_t>(r.right - r.left),
          static_cast<int32_t>(r.bottom - r.top)});
      LogWindowGeometry(g_appWindow, L"fullscreen geometry after");
      return;
    }
    // Rect already exact: bounce height-1 and restore, the
    // portrait->landscape rotation equivalent that cured the
    // bands in Davi's 0.5.3 test.
    StartupLog(L"fullscreen bounce seq=" + std::to_wstring(seq) +
               L" MoveAndResize monitor=" +
               std::to_wstring(r.right - r.left) + L"x" +
               std::to_wstring(r.bottom - r.top - 1) +
               L" then restore");
    g_appWindow.MoveAndResize(winrt::Windows::Graphics::RectInt32{
          static_cast<int32_t>(r.left), static_cast<int32_t>(r.top),
          static_cast<int32_t>(r.right - r.left),
          static_cast<int32_t>(r.bottom - r.top - 1)});
    PostToUi(g_bounceQueued, [seq, r] {
      using namespace winrt::Microsoft::UI::Windowing;
      try {
        if (!g_appWindow || seq != g_fullscreenSeq ||
            g_appWindow.Presenter().Kind() !=
                AppWindowPresenterKind::FullScreen) {
          return;  // left fullscreen mid-bounce: never resize back
        }
        g_appWindow.MoveAndResize(winrt::Windows::Graphics::RectInt32{
          static_cast<int32_t>(r.left), static_cast<int32_t>(r.top),
          static_cast<int32_t>(r.right - r.left),
          static_cast<int32_t>(r.bottom - r.top)});
        StartupLog(L"fullscreen bounce restore seq=" +
                   std::to_wstring(seq));
        LogWindowGeometry(g_appWindow, L"fullscreen geometry after");
      } catch (...) {
      }
    });
  } catch (...) {
  }
}

// Settle observer: the FullScreen presenter resizes
// asynchronously. Ticks only log geometry (deduped); at ~600ms
// the single late resize above runs once. Leaving full screen
// stops the timer before the presenter restores, and the
// sequence check makes a stale settle harmless.
winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer
    g_fullscreenSettleTimer{nullptr};
int g_fullscreenSettleTicks = 0;
int g_fullscreenSettleSeq = 0;
void StopFullscreenSettle() {
  try {
    if (g_fullscreenSettleTimer) g_fullscreenSettleTimer.Stop();
  } catch (...) {
  }
}
void ScheduleFullscreenSettle() {
  try {
    CaptureUiQueue();
    if (!g_uiQueue) return;
    if (!g_fullscreenSettleTimer) {
      g_fullscreenSettleTimer = g_uiQueue.CreateTimer();
      g_fullscreenSettleTimer.Interval(
          winrt::Windows::Foundation::TimeSpan{
              std::chrono::milliseconds(120)});
      g_fullscreenSettleTimer.IsRepeating(true);
      g_fullscreenSettleTimer.Tick(
          [](winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer const
                 &timer,
             winrt::Windows::Foundation::IInspectable const &) {
            using namespace winrt::Microsoft::UI::Windowing;
            if (!g_appWindow ||
                g_appWindow.Presenter().Kind() !=
                    AppWindowPresenterKind::FullScreen ||
                g_fullscreenSettleSeq != g_fullscreenSeq) {
              timer.Stop();
              return;
            }
            LogWindowGeometry(g_appWindow, L"fullscreen geometry");
            if (++g_fullscreenSettleTicks >= 5) {
              timer.Stop();
              FullscreenLateResize(g_fullscreenSettleSeq);
            }
          });
    }
    g_fullscreenSettleTicks = 0;
    g_fullscreenSettleSeq = g_fullscreenSeq;
    g_fullscreenSettleTimer.Start();
  } catch (...) {
  }
}

// Presenter toggle, always deferred on the UI dispatcher (never in
// the keyboard hook, never re-entrant inside Changed). Entry is
// SetPresenter + chrome + settle observer only -- no SetWindowPos
// or geometry correction inline (0.5.3: they did not cure the
// bands and fighting the presenter froze leaving). Leaving:
// stop the settle timer first, switch presenter, and maximize +
// re-pin chrome on the next dispatcher turn. Every toggle bumps
// the sequence and resets the geometry dedupe so each entry's
// rects log fresh. Esc keeps its JS meaning (close modal / go
// back) and X keeps the native close; neither is intercepted.
void ToggleFullscreen() {
  if (!g_appWindow) return;
  try {
    using namespace winrt::Microsoft::UI::Windowing;
    ++g_fullscreenSeq;
    g_lastGeometryLog.clear();
    if (g_appWindow.Presenter().Kind() == AppWindowPresenterKind::FullScreen) {
      StopFullscreenSettle();
      g_appWindow.SetPresenter(AppWindowPresenterKind::Overlapped);
      PostToUi(g_restoreQueued, [] {
        try {
          using namespace winrt::Microsoft::UI::Windowing;
          if (g_appWindow &&
              g_appWindow.Presenter().Kind() !=
                  AppWindowPresenterKind::FullScreen) {
            if (auto overlapped =
                    g_appWindow.Presenter().try_as<OverlappedPresenter>()) {
              overlapped.Maximize();
            }
            ApplyWindowChrome(g_appWindow);
            LogWindowGeometry(g_appWindow, L"window geometry");
          }
        } catch (...) {
        }
      });
    } else {
      g_appWindow.SetPresenter(AppWindowPresenterKind::FullScreen);
      ScheduleFullscreenSettle();
      PostToUi(g_chromeQueued, [] {
        if (g_appWindow) ApplyWindowChrome(g_appWindow);
      });
    }
  } catch (...) {
  }
}


HHOOK g_keyboardHook = nullptr;
LRESULT CALLBACK KeyboardHookProc(int code, WPARAM wParam, LPARAM lParam) {
  if (code == HC_ACTION && wParam == WM_KEYDOWN && g_appWindow) {
    auto const *info = reinterpret_cast<KBDLLHOOKSTRUCT const *>(lParam);
    // This is a GLOBAL low-level hook: without a foreground check, F11
    // pressed in another app (or while LomaTunes is minimized in the
    // background) toggled OUR window to full screen. Only react when our
    // window is the foreground window, visible and not minimized; in
    // every other case the key passes through untouched.
    HWND const ourHwnd = winrt::Microsoft::UI::GetWindowFromWindowId(g_appWindow.Id());
    bool const oursForeground = ourHwnd && GetForegroundWindow() == ourHwnd &&
                                IsWindowVisible(ourHwnd) && !IsIconic(ourHwnd);
    if (info && info->vkCode == VK_F11 && oursForeground) {
      // Enqueue only: a low-level hook must return immediately.
      // Doing presenter/window/file work inline blocked input and
      // re-entered the window procedure (leave-fullscreen freeze);
      // Windows also drops hooks that exceed its timeout. Swallow
      // the key only when the toggle was actually queued.
      if (PostToUi(g_toggleQueued, [] { ToggleFullscreen(); })) {
        return 1;
      }
    }
  }
  return CallNextHookEx(g_keyboardHook, code, wParam, lParam);
}
} // namespace

// The entry point of the Win32 application
_Use_decl_annotations_ int CALLBACK WinMain(HINSTANCE instance, HINSTANCE, PSTR /* commandLine */, int showCmd) {
  // COM must be initialized on this thread before the Bootstrapper call.
  StartupLog(L"process start");
#ifdef BUNDLE
  StartupLog(L"BUNDLE macro: defined (load bundle file from disk)");
#else
  StartupLog(L"BUNDLE macro: NOT defined (Metro dev server expected)");
#endif
  g_instance = instance;
  // Per-monitor DPI awareness must be set before ANY window exists
  // and before the Bootstrapper can set a lesser awareness: there is
  // no manifest declaring it, and SetProcessDpiAwarenessContext
  // fails silently once awareness is already fixed. A virtualized
  // process gets scaled monitor/window rects, so the fullscreen
  // rect math and the RN canvas disagree by the scale factor and
  // bands appear on scaled monitors. Log the outcome so Davi's
  // startup.log proves the awareness actually took.
  BOOL const dpiSet = SetProcessDpiAwarenessContext(
      DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  StartupLog(std::wstring(L"dpi awareness per-monitor-v2 set=") +
             (dpiSet ? L"yes" : L"NO error=" +
                                   std::to_wstring(GetLastError())));
  // Explicit AppUserModelID: without it this unpackaged Win32 app is
  // identified by its exe file name in the taskbar grouping and in the
  // SMTC volume flyout ("LomaTunes.exe"). The installer stamps the same
  // ID on the Start Menu/desktop shortcuts so Windows resolves the app
  // name and icon from them.
  SetCurrentProcessExplicitAppUserModelID(L"ThisIsLoma.LomaTunes");
  winrt::init_apartment(winrt::apartment_type::single_threaded);

  // Join the Windows App SDK Framework package (1.8) to this process.
  // The runtime itself is installed by LomaTunes-Setup.exe; if it is
  // missing or incompatible, fail with a clear message instead of a
  // class-not-registered crash deep inside WinUI.
  const HRESULT bootstrapHr = MddBootstrapInitialize2(
      WINDOWSAPPSDK_RELEASE_MAJORMINOR, WINDOWSAPPSDK_RELEASE_VERSION_TAG_W,
      PACKAGE_VERSION{WINDOWSAPPSDK_RUNTIME_VERSION_UINT64}, MddBootstrapInitializeOptions_None);
  StartupLog(L"Windows App SDK Bootstrapper HRESULT=0x" +
             std::to_wstring(static_cast<unsigned long>(bootstrapHr)));
  if (FAILED(bootstrapHr)) {
    MessageBoxW(nullptr,
                L"O LomaTunes nao conseguiu inicializar o Windows App SDK 1.8. "
                L"Reinstale o LomaTunes para reparar as dependencias.",
                L"LomaTunes", MB_OK | MB_ICONERROR);
    return static_cast<int>(bootstrapHr);
  }

  ConfigureAsyncStoragePath();

  // Find the path hosting the app exe file
  WCHAR appDirectory[MAX_PATH];
  GetModuleFileNameW(NULL, appDirectory, MAX_PATH);
  PathCchRemoveFileSpec(appDirectory, MAX_PATH);

  // Create a ReactNativeWin32App with the ReactNativeAppBuilder
  auto reactNativeWin32App{winrt::Microsoft::ReactNative::ReactNativeAppBuilder().Build()};

  // Configure the initial InstanceSettings for the app's ReactNativeHost
  auto settings{reactNativeWin32App.ReactNativeHost().InstanceSettings()};
  // Register any autolinked native modules
  RegisterAutolinkedNativeModulePackages(settings.PackageProviders());
  // Register any native modules defined within this app project
  settings.PackageProviders().Append(winrt::make<CompReactPackageProvider>());

    // When loading the JS bundle from a file (not Metro):
  // Set the path (on disk) where the .bundle file is located
  settings.BundleRootPath(std::wstring(L"file://").append(appDirectory).append(L"\\Bundle\\").c_str());

  // Set the name of the bundle file (without the .bundle extension)
  settings.JavaScriptBundleFile(L"index.windows");
  {
    std::wstring bundlePath =
        std::wstring(appDirectory) + L"\\Bundle\\index.windows.bundle";
    WIN32_FILE_ATTRIBUTE_DATA attrs{};
    bool exists = GetFileAttributesExW(bundlePath.c_str(), GetFileExInfoStandard, &attrs);
    long long size = exists ? (static_cast<long long>(attrs.nFileSizeHigh) << 32) +
                                  attrs.nFileSizeLow
                            : -1;
    StartupLog(L"exe directory: " + std::wstring(appDirectory));
    StartupLog(L"BundleRootPath: " + std::wstring(settings.BundleRootPath()));
    StartupLog(L"JavaScriptBundleFile: index.windows");
    StartupLog(L"bundle file: " + bundlePath + L" exists=" +
               (exists ? L"yes" : L"NO") + L" size=" + std::to_wstring(size));
    StartupLog(L"component: LomaTunesWindows");
  }
  settings.NativeLogger([](winrt::Microsoft::ReactNative::LogLevel level,
                           winrt::hstring const &message) {
    StartupLog(L"JS log level=" + std::to_wstring(static_cast<int>(level)) + L": " +
               std::wstring(message));
  });
  settings.InstanceCreated([](winrt::Windows::Foundation::IInspectable const &,
                              winrt::Microsoft::ReactNative::InstanceCreatedEventArgs const &) {
    StartupLog(L"React instance created (Hermes up, JS not loaded yet)");
  });
  settings.InstanceLoaded([](winrt::Windows::Foundation::IInspectable const &,
                             winrt::Microsoft::ReactNative::InstanceLoadedEventArgs const &args) {
    StartupLog(args.Failed() ? L"JS bundle load FAILED"
                             : L"JS bundle loaded successfully");
  });

  // JS Entry file to use when loading from Metro:
  settings.DebugBundlePath(L"index");

#if BUNDLE
  // Disable hot reload - bundle will be loaded from prebuilt bundle file.
  settings.UseFastRefresh(false);
  StartupLog(L"UseFastRefresh=false (offline bundle)");
#else
  // Enable hot reload - load the JS bundle from Metro
  settings.UseFastRefresh(true);
  StartupLog(L"UseFastRefresh=true (Metro)");
#endif
#if _DEBUG
  // For Debug builds
  // Enable Direct Debugging of JS
  settings.UseDirectDebugger(true);
  // Enable the Developer Menu
  settings.UseDeveloperSupport(true);
#else
  // For Release builds:
  // Disable Direct Debugging of JS
  settings.UseDirectDebugger(false);
  // Disable the Developer Menu
  settings.UseDeveloperSupport(false);
#endif

  // Get the AppWindow so we can configure its initial title and size
  auto appWindow{reactNativeWin32App.AppWindow()};
  appWindow.Title(L"LomaTunes");
  g_appWindow = appWindow;
  CaptureUiQueue();
  // Re-apply the chrome after Start() actually shows the window and on
  // every presenter change (F11 full screen <-> maximized), so neither
  // the initial show nor a presenter switch can bring back the white
  // title bar or drop the icon. Size/position changes are ignored.
  // Changed only enqueues (coalesced): answering it inline with
  // geometry/chrome re-entered this handler and could loop
  // against the presenter -- the leave-fullscreen freeze. The
  // deferred geometry work is log-only; the single late resize
  // lives in the settle observer.
  auto chromeChangedToken = appWindow.Changed(
      [](winrt::Microsoft::UI::Windowing::AppWindow const &sender,
         winrt::Microsoft::UI::Windowing::AppWindowChangedEventArgs const &args) {
        CaptureUiQueue();
        if (args.DidPresenterChange() || args.DidVisibilityChange()) {
          PostToUi(g_chromeQueued, [sender] { ApplyWindowChrome(sender); });
        }
        if (args.DidPresenterChange() || args.DidSizeChange()) {
          // Observer only: log the rects, never correct geometry
          // from Changed (0.5.3 -- corrections there did not cure
          // the bands; the settle bounce is the one late resize).
          PostToUi(g_geometryQueued, [sender] {
            LogWindowGeometry(sender, L"fullscreen geometry");
          });
        }
        if (args.DidPresenterChange()) {
          using namespace winrt::Microsoft::UI::Windowing;
          if (sender.Presenter().Kind() ==
              AppWindowPresenterKind::FullScreen) {
            ScheduleFullscreenSettle();
          } else {
            StopFullscreenSettle();
          }
        }
      });
  try {
    using namespace winrt::Microsoft::UI::Windowing;
    ApplyWindowChrome(appWindow);
    // Start maximized (full work area) before the window is shown, so it
    // never appears small first. Restore/minimize/close stay native.
    if (auto overlapped = appWindow.Presenter().try_as<OverlappedPresenter>()) {
      overlapped.Maximize();
    }
  } catch (...) {
    StartupLog(L"window presenter/titlebar setup failed; continuing windowed");
  }
  g_keyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, KeyboardHookProc, instance, 0);

  // Get the ReactViewOptions so we can set the initial RN component to load
  auto viewOptions{reactNativeWin32App.ReactViewOptions()};
  viewOptions.ComponentName(L"LomaTunesWindows");

  StartupLog(L"starting ReactNativeWin32App");
  reactNativeWin32App.Start();
  // Close (X) from any presenter: stop deferred window work before
  // the app window and dispatcher go away.
  StopFullscreenSettle();
  appWindow.Changed(chromeChangedToken);
  if (g_keyboardHook) UnhookWindowsHookEx(g_keyboardHook);
  g_appWindow = nullptr;
  g_uiQueue = nullptr;
  StartupLog(L"ReactNativeWin32App exited");

  MddBootstrapShutdown();
  return 0;
}
