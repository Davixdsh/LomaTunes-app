// LomaTunesWindows.cpp : Defines the entry point for the application.
//

#include "pch.h"
#include "../../native/LomaTunesPlayer/AppIdentity.h"
#include "../../native/LomaTunesPlayer/HotUpdate.h"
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
#include <commctrl.h>
#include <windowsx.h> // GET_X_LPARAM/GET_WHEEL_DELTA_WPARAM
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "gdi32.lib") // CreateSolidBrush (dark window erase)
#include <shlobj.h>
#include <atomic>
#include <chrono>
#include <deque>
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
#include "../../native/LomaTunesPlayer/NativeClipEngine.h"
#include "../../native/LomaTunesPlayer/NativeClipPolicy.h"
#include "../../native/LomaTunesMiniPlayer/LomaTunesMiniPlayerModule.h"
#include "../../native/LomaTunesHomeScroll/LomaTunesHomeScrollModule.h"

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
  dir += L"\\" + lomatunes_identity::DataFolderName();
  CreateDirectoryW(dir.c_str(), nullptr);
  dir += L"\\logs";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\startup.log";
}
void StartupLog(std::wstring const &message) noexcept {
  try {
    std::lock_guard<std::mutex> lock(g_logMutex);
    std::wstring path = StartupLogPath();
    if (path.empty()) return;
    // Rotation: one previous generation at 2 MiB, checked
    // periodically instead of stating on every line. The log
    // previously grew without bound for the install's life.
    static uint64_t bytesSinceCheck = 0;
    if (bytesSinceCheck > 256 * 1024) {
      bytesSinceCheck = 0;
      WIN32_FILE_ATTRIBUTE_DATA data{};
      if (GetFileAttributesExW(path.c_str(), GetFileExInfoStandard,
                               &data)) {
        uint64_t size =
            (static_cast<uint64_t>(data.nFileSizeHigh) << 32) |
            data.nFileSizeLow;
        if (lomatunes::native_clip::ShouldRotateLog(size)) {
          MoveFileExW(path.c_str(), (path + L".1").c_str(),
                      MOVEFILE_REPLACE_EXISTING);
        }
      }
    }
    // Single bounded line: embedded CR/LF cannot forge lines.
    std::wstring line = message;
    for (auto &c : line) {
      if (c == L'\r' || c == L'\n') c = L' ';
    }
    if (line.size() > 2048) line.resize(2048);
    FILE *file = nullptr;
    if (_wfopen_s(&file, path.c_str(), L"a, ccs=UTF-8") != 0 || !file)
      return;
    SYSTEMTIME now{};
    GetLocalTime(&now);
    int written = fwprintf(
        file, L"%04d-%02d-%02d %02d:%02d:%02d.%03d %s\n", now.wYear,
        now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond,
        now.wMilliseconds, line.c_str());
    if (written > 0) bytesSinceCheck += written * 2;
    fclose(file);
  } catch (...) {
    // Logging must never crash startup.
  }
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
  dir += L"\\" + lomatunes_identity::DataFolderName();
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
// Separate from g_restoreQueued: coalescing the bounce-restore
// with the leave-fullscreen maximize dropped the maximize when
// the user left fullscreen while a bounce restore was pending.
std::atomic<bool> g_bounceRestoreQueued{false};
std::atomic<bool> g_dpiQueued{false};
// Typed pending fullscreen keys, in press order: F11 toggles,
// Esc is exit-only. An untyped count turned a queued Esc into
// a toggle at drain time -- Esc pressed in full screen, then
// F11 (or anything) leaving first, made the drained Esc
// re-enter full screen. Esc is revalidated against the
// presenter when drained, never at press time alone.
std::mutex g_pendingTogglesMutex;
std::deque<bool> g_pendingToggles;  // true = Esc, false = F11
// The same physical press can be reported by more than one
// own-window path (WH_GETMESSAGE thread hook, window subclass,
// island child racing a focus change). QueueFullscreenKey
// dedupes the same key inside this window so one press toggles
// once; a different key, or the same key after the window, still
// queues typed in press order. Guarded by g_pendingTogglesMutex.
lomatunes::native_clip::FullscreenKeyDedupe g_fullscreenKeyDedupe;
bool QueueFullscreenKey(bool escape, int source);
// Desired presenter state, updated synchronously at toggle
// time: reading the async presenter Kind while draining queued
// keys could toggle twice for one intent (or miss the second
// of two real presses).
bool g_fullscreenDesired = false;
// Pre-F11 window rect + maximised state: leaving fullscreen
// restores exactly this (a narrow window returns narrow),
// instead of always maximising.
RECT g_preFullscreenRect{};
bool g_preFullscreenMaximized = false;
bool g_preFullscreenKnown = false;
bool g_fullscreenDesiredKnown = false;
DWORD g_uiThreadId = 0;
HWND g_lastFocusedHwnd = nullptr;
HMONITOR g_lastMonitor = nullptr;
ULONGLONG g_lastMouseMoveTick = 0;
bool g_cursorHiddenByIdle = false;
// Restore the native cursor + page cursor after idle-hide.
// Activity arrives from the window subclass AND from the clip
// clip surface: movement over the
// island child: activity must
// update the idle tick and restore the cursor too.
void RestoreCursorIfHidden() {
  if (!g_cursorHiddenByIdle) return;
  g_cursorHiddenByIdle = false;
  SetCursor(LoadCursorW(nullptr, IDC_ARROW));
  try {
    lomatunes::NativeClipEngine::Instance().SetCursorHidden(false);
  } catch (...) {
  }
}
void NoteMouseActivity() {
  g_lastMouseMoveTick = GetTickCount64();
  RestoreCursorIfHidden();
}
void DropLastFullscreenKey();
// Latest WM_DPICHANGED suggested rect: PostToUi coalesces, so a
// second DPI change while one is queued must replace the rect
// the queued work applies, never leave the stale first rect.
std::mutex g_dpiRectMutex;
RECT g_dpiSuggestedRect{};

void CaptureUiQueue() {
  if (g_uiQueue) return;
  // Only the UI thread may capture: GetForCurrentThread on a
  // worker would capture that worker's queue and every later
  // PostToUi would run window work off the STA.
  if (g_uiThreadId != 0 && GetCurrentThreadId() != g_uiThreadId) return;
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
            try {
              work();
            } catch (...) {
              StartupLog(L"deferred window work failed; continuing");
            }
          });
    } catch (...) {
      posted = false;
    }
  }
  if (!posted) {
    queued = false;
    // Enqueue failure used to silently drop the bounce-restore
    // (window stuck at height-1), maximize, re-subclass and DPI
    // work. On the UI thread itself, running inline is the
    // same STA and safe; off it, log the loss honestly.
    if (g_uiThreadId != 0 && GetCurrentThreadId() == g_uiThreadId) {
      try {
        work();
        return true;
      } catch (...) {
        StartupLog(L"inline window work failed; continuing");
        return false;
      }
    }
    StartupLog(L"PostToUi enqueue failed; work dropped");
  }
  return posted;
}

void ApplyWindowChrome(winrt::Microsoft::UI::Windowing::AppWindow const &appWindow) {
  CaptureUiQueue();
  if (!appWindow) return;
  // Never repaint chrome/icon while minimized: DWM thumbnail
  // showed white/pixelated caption after visibility churn.
  if (HWND hwnd0 = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id());
      hwnd0 && IsIconic(hwnd0)) return;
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
    // Exact sizes avoid DWM scaling a single icon into the
    // pixelated minimized thumbnail Davi reported.
    static HICON iconBig = static_cast<HICON>(LoadImageW(
        g_instance, MAKEINTRESOURCEW(IDI_ICON1), IMAGE_ICON, 32, 32,
        LR_DEFAULTCOLOR | LR_SHARED));
    static HICON iconSmall = static_cast<HICON>(LoadImageW(
        g_instance, MAKEINTRESOURCEW(IDI_ICON1), IMAGE_ICON, 16, 16,
        LR_DEFAULTCOLOR | LR_SHARED));
    if (iconBig) {
      appWindow.SetIcon(winrt::Microsoft::UI::GetIconIdFromIcon(iconBig));
      iconApplied = true;
      if (HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id())) {
        PostMessageW(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(iconBig));
        if (iconSmall) PostMessageW(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(iconSmall));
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
      // No SetClassLongPtr class brush: it mutates the shared
      // window class, not just this HWND.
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
HWND g_mainHwnd = nullptr;  // defined here; subclass section below uses it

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
void FullscreenLateResize(int seq) {
  // One bounded late geometry step, after the presenter settles:
  // if the settled window rect is still short of the monitor rect
  // (white/grey border on the short side, Davi 0.6.3), move/resize
  // once to the monitor rect; if it already covers the monitor but
  // the surface did not follow (dark grey bands, Davi 0.6.5), one
  // height-1 bounce + restore forces the surface resize. Sequence
  // + presenter are re-checked before every step, so leaving
  // fullscreen mid-settle can never resize the restored window.
  if (seq != g_fullscreenSeq || !g_appWindow) return;
  try {
    using namespace winrt::Microsoft::UI::Windowing;
    if (g_appWindow.Presenter().Kind() !=
        AppWindowPresenterKind::FullScreen) {
      return;
    }
    HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(g_appWindow.Id());
    HMONITOR monitor =
        hwnd ? MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) : nullptr;
    MONITORINFO info{sizeof(MONITORINFO)};
    RECT windowRect{};
    if (hwnd && monitor && GetMonitorInfoW(monitor, &info) &&
        GetWindowRect(hwnd, &windowRect)) {
      RECT const &r = info.rcMonitor;
      auto const monitorRect = winrt::Windows::Graphics::RectInt32{
          static_cast<int32_t>(r.left), static_cast<int32_t>(r.top),
          static_cast<int32_t>(r.right - r.left),
          static_cast<int32_t>(r.bottom - r.top)};
      if (!EqualRect(&windowRect, &info.rcMonitor)) {
        g_appWindow.MoveAndResize(monitorRect);
        StartupLog(L"fullscreen geometry corrected once to monitor rect");
      } else {
        // Window already covers the monitor but the RN surface did
        // not follow the presenter (dark grey bands, Davi 0.6.5;
        // rotating the monitor cured it in 0.5.3). One deliberate
        // late size change -- height-1, then restore on a separate
        // dispatcher turn -- forces the surface resize. Sequence +
        // presenter are re-checked before restoring.
        auto bounce = monitorRect;
        bounce.Height -= 1;
        g_appWindow.MoveAndResize(bounce);
        StartupLog(L"fullscreen surface bounce height-1");
        PostToUi(g_bounceRestoreQueued, [seq] {
          try {
            using namespace winrt::Microsoft::UI::Windowing;
            if (seq == g_fullscreenSeq && g_appWindow &&
                g_appWindow.Presenter().Kind() ==
                    AppWindowPresenterKind::FullScreen) {
              // Recompute at restore time: the captured rect is
              // stale after a monitor/DPI move mid-bounce.
              HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(
                  g_appWindow.Id());
              HMONITOR monitor =
                  hwnd ? MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)
                       : nullptr;
              MONITORINFO info{sizeof(MONITORINFO)};
              if (!monitor || !GetMonitorInfoW(monitor, &info)) return;
              RECT const &r = info.rcMonitor;
              g_appWindow.MoveAndResize(
                  winrt::Windows::Graphics::RectInt32{
                      static_cast<int32_t>(r.left),
                      static_cast<int32_t>(r.top),
                      static_cast<int32_t>(r.right - r.left),
                      static_cast<int32_t>(r.bottom - r.top)});
              StartupLog(L"fullscreen surface bounce restored");
              try {
                lomatunes::NativeClipEngine::Instance()
                    .SetWindowOccluded(false);
              } catch (...) {
              }
              LogWindowGeometry(g_appWindow,
                                L"fullscreen geometry settled");
            }
          } catch (...) {
          }
        });
      }
    }
  } catch (...) {
    StartupLog(L"fullscreen geometry correction failed; continuing");
  }
  LogWindowGeometry(g_appWindow, L"fullscreen geometry settled");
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
           try {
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
           } catch (...) {
             try { timer.Stop(); } catch (...) {}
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
  if (!g_appWindow) {
    StartupLog(L"fullscreen key received but no app window; ignored");
    return;
  }
  bool wasFullscreen = false;
  try {
    using namespace winrt::Microsoft::UI::Windowing;
    ++g_fullscreenSeq;
    g_lastGeometryLog.clear();
    wasFullscreen =
        g_fullscreenDesiredKnown
            ? g_fullscreenDesired
            : g_appWindow.Presenter().Kind() ==
                  AppWindowPresenterKind::FullScreen;
    g_fullscreenDesired = !wasFullscreen;
    g_fullscreenDesiredKnown = true;
    StartupLog(std::wstring(L"fullscreen key received presenterBefore=") +
               (wasFullscreen ? L"fullscreen" : L"overlapped"));
    if (wasFullscreen) {
      StopFullscreenSettle();
      g_appWindow.SetPresenter(AppWindowPresenterKind::Overlapped);
      PostToUi(g_restoreQueued, [] {
        try {
          using namespace winrt::Microsoft::UI::Windowing;
          if (g_appWindow &&
              g_appWindow.Presenter().Kind() !=
                  AppWindowPresenterKind::FullScreen) {
            if (g_preFullscreenKnown && g_preFullscreenMaximized) {
              if (auto overlapped =
                      g_appWindow.Presenter()
                          .try_as<OverlappedPresenter>()) {
                overlapped.Maximize();
              }
            } else if (g_preFullscreenKnown) {
              g_appWindow.MoveAndResize(
                  winrt::Windows::Graphics::RectInt32{
                      static_cast<int32_t>(g_preFullscreenRect.left),
                      static_cast<int32_t>(g_preFullscreenRect.top),
                      static_cast<int32_t>(g_preFullscreenRect.right -
                                           g_preFullscreenRect.left),
                      static_cast<int32_t>(g_preFullscreenRect.bottom -
                                           g_preFullscreenRect.top)});
            } else if (auto overlapped =
                           g_appWindow.Presenter()
                               .try_as<OverlappedPresenter>()) {
              overlapped.Maximize();
            }
            // Island revalidates at the restored size (ack
            // was invalidated by the layout change).
            try {
              lomatunes::NativeClipEngine::Instance()
                  .SetWindowOccluded(false);
            } catch (...) {
            }
            ApplyWindowChrome(g_appWindow);
            LogWindowGeometry(g_appWindow, L"window geometry");
          }
          // Presenter switches drop keyboard focus to nowhere;
          // without this F11/Esc stop reaching the window.
          HWND focusTarget = g_lastFocusedHwnd &&
                                     IsWindow(g_lastFocusedHwnd)
                                 ? g_lastFocusedHwnd
                                 : g_mainHwnd;
          if (HWND hwnd = focusTarget
                              ? focusTarget
                              : winrt::Microsoft::UI::
                                    GetWindowFromWindowId(
                                        g_appWindow.Id())) {
            SetForegroundWindow(g_mainHwnd ? g_mainHwnd : hwnd);
            SetFocus(hwnd);
          }
        } catch (...) {
        }
      });
    } else {
      // Capture the exact pre-F11 rect/state first.
      if (g_mainHwnd && GetWindowRect(g_mainHwnd,
                                      &g_preFullscreenRect)) {
        g_preFullscreenMaximized = IsZoomed(g_mainHwnd) != FALSE;
        g_preFullscreenKnown = true;
      }
      g_appWindow.SetPresenter(AppWindowPresenterKind::FullScreen);
      if (g_mainHwnd) {
        SetForegroundWindow(g_mainHwnd);
        SetFocus(g_mainHwnd);
      }
      ScheduleFullscreenSettle();
      PostToUi(g_chromeQueued, [] {
        if (g_appWindow) ApplyWindowChrome(g_appWindow);
      });
    }
    StartupLog(std::wstring(L"fullscreen presenterAfter=") +
               (g_appWindow.Presenter().Kind() ==
                        AppWindowPresenterKind::FullScreen
                    ? L"fullscreen"
                    : L"overlapped"));
    LogWindowGeometry(g_appWindow, L"fullscreen geometry");
  } catch (winrt::hresult_error const &error) {
    // SetPresenter failed: desired was already flipped, and no
    // Changed event will correct it -- revert to the actual
    // presenter so the next F11/Esc toggles the right way.
    try {
      using namespace winrt::Microsoft::UI::Windowing;
      g_fullscreenDesired =
          g_appWindow && g_appWindow.Presenter().Kind() ==
                             AppWindowPresenterKind::FullScreen;
    } catch (...) {
      g_fullscreenDesired = wasFullscreen;
    }
    g_fullscreenDesiredKnown = true;
    StartupLog(L"fullscreen toggle FAILED hr=0x" +
               std::to_wstring(
                   static_cast<unsigned long>(error.code().value)));
  } catch (...) {
    try {
      using namespace winrt::Microsoft::UI::Windowing;
      g_fullscreenDesired =
          g_appWindow && g_appWindow.Presenter().Kind() ==
                             AppWindowPresenterKind::FullScreen;
    } catch (...) {
      g_fullscreenDesired = wasFullscreen;
    }
    g_fullscreenDesiredKnown = true;
    StartupLog(L"fullscreen toggle FAILED unknown");
  }
}


// Returns false only for a duplicate report of the press just
// queued (same key inside the dedupe window): that press is
// already queued or draining, so the caller still consumes the
// key but must not queue or drop anything.
bool QueueFullscreenKey(bool escape, int source) {
  std::lock_guard lock(g_pendingTogglesMutex);
  if (!g_fullscreenKeyDedupe.Accept(
          escape, source,
          static_cast<int64_t>(GetTickCount64()))) {
    return false;
  }
  g_pendingToggles.push_back(escape);
  return true;
}

// Key-up on any own-window path releases the dedupe mark into
// a tombstone: a same-source fast second tap queues even inside
// the dedupe window, while a late duplicate report of the first
// press from a different path, arriving after the key-up but
// inside the window, is still deduped instead of toggling twice.
void ReleaseFullscreenKey(bool escape) {
  std::lock_guard lock(g_pendingTogglesMutex);
  g_fullscreenKeyDedupe.Release(escape);
}

bool DequeueFullscreenKey(bool &escape) {
  std::lock_guard lock(g_pendingTogglesMutex);
  if (g_pendingToggles.empty()) return false;
  escape = g_pendingToggles.front();
  g_pendingToggles.pop_front();
  return true;
}

// Posting the drain failed: drop the press just queued (the
// back), never an older press still waiting its turn. Clearing
// the dedupe mark lets a second report of that same press (the
// subclass after the thread hook, or vice versa) queue it for
// real instead of being deduped away.
void DropLastFullscreenKey() {
  std::lock_guard lock(g_pendingTogglesMutex);
  if (g_pendingToggles.empty()) return;
  g_pendingToggles.pop_back();
  g_fullscreenKeyDedupe.Invalidate();
}

void DrainPendingToggles() {
  bool escape = false;
  while (DequeueFullscreenKey(escape)) {
    if (escape) {
      // Exit-only, revalidated now: if full screen was already
      // left (queued F11 ahead of this Esc, presenter switch),
      // the Esc is spent -- it must never toggle back in.
      using namespace winrt::Microsoft::UI::Windowing;
      bool const fullscreen =
          g_fullscreenDesiredKnown
              ? g_fullscreenDesired
              : g_appWindow &&
                    g_appWindow.Presenter().Kind() ==
                        AppWindowPresenterKind::FullScreen;
      if (!fullscreen) {
        continue;
      }
    }
    ToggleFullscreen();
  }
}

// One entry for every own-window path (thread hook, subclass,
// island child): queue typed, post the deferred drain, consume
// the key. A duplicate report is consumed too (its press is
// already queued); only a failed post leaves the key unconsumed.
bool HandleFullscreenKey(bool escape, int source = 0) {
  if (!QueueFullscreenKey(escape, source)) return true;
  if (PostToUi(g_toggleQueued, [] { DrainPendingToggles(); }))
    return true;
  DropLastFullscreenKey();
  return false;
}

// Own-window paths only: subclass tree + WH_GETMESSAGE hook on
// this UI thread (below). A
// WH_KEYBOARD_LL global hook runs on this UI thread for every
// key system-wide; if video/layout work saturates it, keyboard
// input and the shell appear frozen. The thread hook only sees
// messages already queued for this thread, so it cannot stall
// other apps' input.
//
// The subclass must cover the whole own window TREE, not just the
// top-level HWND: keyboard focus lives in the React Native island
// child window, so WM_KEYDOWN is delivered there and a subclass on
// the parent alone never sees F11 -- that is why F11 stopped
// entering full screen after the post-0.5.6 containment replaced
// the global hook with a parent-only subclass (Davi 0.6.3: "F11
// nem entra"). Descendants are (re)subclassed when a child is
// created (WM_PARENTNOTIFY), when the window activates, and on
// visibility/presenter changes, coalesced on the dispatcher.
// Foreign windows simply refuse the
// subclass and are skipped. The same tree coverage is what lets
// the Home wheel routing see ticks over the island.
std::atomic<bool> g_subclassQueued{false};
LRESULT CALLBACK WindowSubclassProc(HWND hwnd, UINT message, WPARAM wParam,
                                    LPARAM lParam, UINT_PTR subclassId,
                                    DWORD_PTR);

// Unique subclass id ('LOMA'): id 1 collided with RNW's own
// subclassing on the same windows.
constexpr UINT_PTR kLomaSubclassId = 0x4C4F4D41;
void SubclassWindowTree(HWND root) {
  if (!root) return;
  if (!SetWindowSubclass(root, WindowSubclassProc, kLomaSubclassId, 0)) {
    StartupLog(L"window subclass failed on main window");
  }
  EnumChildWindows(
      root,
      [](HWND child, LPARAM) -> BOOL {
        SetWindowSubclass(child, WindowSubclassProc, kLomaSubclassId, 0);
        return TRUE;
      },
      0);
}

void QueueSubclassWindowTree() {
  PostToUi(g_subclassQueued, [] { SubclassWindowTree(g_mainHwnd); });
}
// Re-cover the tree whenever JS (re)arms Home wheel routing.
struct HomeScrollActiveHook {
  HomeScrollActiveHook() {
    lomatunes::home_scroll::SetActiveCallback(
        [] { QueueSubclassWindowTree(); });
  }
};
HomeScrollActiveHook g_homeScrollActiveHook;

LRESULT CALLBACK WindowSubclassProc(HWND hwnd, UINT message, WPARAM wParam,
                                    LPARAM lParam, UINT_PTR subclassId,
                                    DWORD_PTR) {
  HWND const root = GetAncestor(hwnd, GA_ROOT);
  bool const oursForeground =
      root && GetForegroundWindow() == root && IsWindowVisible(root) &&
      !IsIconic(root);
  if (message == WM_PARENTNOTIFY &&
      LOWORD(wParam) == WM_CREATE) {
    // A new island/control child appeared: cover it (deferred and
    // coalesced) before it can take keyboard focus unsubclassed.
    QueueSubclassWindowTree();
  }
  if (message == WM_ACTIVATE && LOWORD(wParam) != WA_INACTIVE) {
    QueueSubclassWindowTree();
  }
  if (message == WM_SETFOCUS) {
    g_lastFocusedHwnd = hwnd;
  }
  if (message == WM_MOUSEMOVE && root == g_mainHwnd) {
    ULONGLONG const now = GetTickCount64();
    if (now - g_lastMouseMoveTick >= 200) {
      NoteMouseActivity();
      // Movement feeds only the cursor idle tick; the HUD
      // wakes on click (WM_LBUTTONDOWN below), never move.
      try {
        lomatunes::NativeClipEngine::Instance().ReportMouseActivity();
      } catch (...) {
      }
    }
  }
  if ((message == WM_LBUTTONDOWN || message == WM_POINTERDOWN) &&
      root == g_mainHwnd) {
    // Stationary click over the clip/HUD: wake the HUD.
    // Movement above deliberately does not. WM_POINTERDOWN
    // is the message WinUI/RNW Composition islands actually
    // receive; legacy WM_LBUTTONDOWN alone never arrived
    // over the clip island (CI 0.4.142 centre-click gate and
    // Davi 0.4.145: no pointer-down log, HUD never woke).
    NoteMouseActivity();
    try {
      lomatunes::NativeClipEngine::Instance().ReportPointerDown(
          message == WM_POINTERDOWN ? "pointer" : "mouse");
    } catch (...) {
    }
  }
  if (message == WM_SETCURSOR && root == g_mainHwnd &&
      g_cursorHiddenByIdle) {
    SetCursor(nullptr);
    return TRUE;
  }
  if (message == WM_SIZE && hwnd == g_mainHwnd) {
    if (wParam == SIZE_MINIMIZED) {
      try {
        lomatunes::NativeClipEngine::Instance().SetWindowOccluded(true);
      } catch (...) {
      }
    } else if (wParam == SIZE_RESTORED || wParam == SIZE_MAXIMIZED) {
      try {
        lomatunes::NativeClipEngine::Instance().SetWindowOccluded(false);
      } catch (...) {
      }
      QueueSubclassWindowTree();
    }
  }
  if ((message == WM_DISPLAYCHANGE || message == WM_SETTINGCHANGE) &&
      hwnd == g_mainHwnd) {
    // Monitor change in fullscreen without a DPI change never
    // re-ran the settle observer.
    PostToUi(g_geometryQueued, [] {
      using namespace winrt::Microsoft::UI::Windowing;
      if (g_appWindow &&
          g_appWindow.Presenter().Kind() ==
              AppWindowPresenterKind::FullScreen) {
        ++g_fullscreenSeq;
        g_lastGeometryLog.clear();
        ScheduleFullscreenSettle();
      }
      if (g_appWindow) LogWindowGeometry(g_appWindow, L"display geometry");
    });
  }
  if (message == WM_WINDOWPOSCHANGED && hwnd == g_mainHwnd &&
      oursForeground) {
    HMONITOR monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    if (monitor && g_lastMonitor && monitor != g_lastMonitor) {
      PostToUi(g_geometryQueued, [] {
        using namespace winrt::Microsoft::UI::Windowing;
        if (g_appWindow &&
            g_appWindow.Presenter().Kind() ==
                AppWindowPresenterKind::FullScreen) {
          ++g_fullscreenSeq;
          g_lastGeometryLog.clear();
          ScheduleFullscreenSettle();
        }
      });
    }
    if (monitor) g_lastMonitor = monitor;
  }
  if (message == WM_DPICHANGED && hwnd == g_mainHwnd) {
    // DPI change (monitor move / scale change): in fullscreen
    // re-run the settle observer so the surface resettles to the
    // new monitor rect; windowed, apply the suggested rect.
    // Deferred + coalesced like all geometry work here.
    RECT suggested{};
    if (lParam) suggested = *reinterpret_cast<RECT const*>(lParam);
    {
      std::lock_guard lock(g_dpiRectMutex);
      g_dpiSuggestedRect = suggested;
    }
    PostToUi(g_dpiQueued, [] {
      RECT suggested{};
      {
        std::lock_guard lock(g_dpiRectMutex);
        suggested = g_dpiSuggestedRect;
      }
      try {
        using namespace winrt::Microsoft::UI::Windowing;
        if (!g_appWindow) return;
        if (g_appWindow.Presenter().Kind() ==
            AppWindowPresenterKind::FullScreen) {
          ++g_fullscreenSeq;
          g_lastGeometryLog.clear();
          ScheduleFullscreenSettle();
        } else if (g_mainHwnd && IsZoomed(g_mainHwnd)) {
          // Maximized: applying the suggested rect un-maximized
          // the window. Re-maximize on the new monitor instead.
          if (auto overlapped =
                  g_appWindow.Presenter().try_as<OverlappedPresenter>()) {
            overlapped.Maximize();
          }
        } else if (suggested.right > suggested.left &&
                   suggested.bottom > suggested.top) {
          g_appWindow.MoveAndResize(winrt::Windows::Graphics::RectInt32{
              static_cast<int32_t>(suggested.left),
              static_cast<int32_t>(suggested.top),
              static_cast<int32_t>(suggested.right - suggested.left),
              static_cast<int32_t>(suggested.bottom - suggested.top)});
        }
        ApplyWindowChrome(g_appWindow);
        QueueSubclassWindowTree();
      } catch (...) {
      }
    });
  }
  if ((message == WM_KEYUP ||
       (message == WM_SYSKEYUP && wParam == VK_F11)) &&
      (wParam == VK_F11 || wParam == VK_ESCAPE)) {
    ReleaseFullscreenKey(wParam == VK_ESCAPE);
  }
  if ((message == WM_KEYDOWN ||
       (message == WM_SYSKEYDOWN && wParam == VK_F11)) &&
      g_appWindow && oursForeground &&
      !(lParam & (1LL << 30))) {  // ignore key auto-repeat
    using namespace winrt::Microsoft::UI::Windowing;
    bool const isFullscreen =
        g_appWindow.Presenter().Kind() == AppWindowPresenterKind::FullScreen;
    // F11 toggles; Esc only leaves full screen (in windowed mode it
    // keeps its JS meaning: close modal / go back).
    if (wParam == VK_F11 || (wParam == VK_ESCAPE && isFullscreen)) {
      // Presses queue typed in order (Esc stays exit-only when
      // drained); only a duplicate report of the same press
      // inside the dedupe window is dropped, in QueueFullscreenKey.
      if (HandleFullscreenKey(wParam == VK_ESCAPE, 1)) return 0;
    }
  }
  // Home wheel routing: RNW ships as precompiled NuGet packages,
  // so the horizontal shelves consume the vertical wheel in code
  // this app cannot patch. While JS marks the Home route active,
  // forward ticks to JS (page vs. shelf decided from cached
  // layout there) and consume them. Ctrl+wheel is never touched,
  // and outside Home the message falls through untouched.
  if ((message == WM_MOUSEWHEEL || message == WM_MOUSEHWHEEL) &&
      lomatunes::home_scroll::IsActive() &&
      !(GET_KEYSTATE_WPARAM(wParam) & MK_CONTROL) && oursForeground) {
    POINT point{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
    if (ScreenToClient(root, &point)) {
      UINT const dpi = GetDpiForWindow(root);
      long const xDip = dpi ? MulDiv(point.x, 96, static_cast<int>(dpi)) : point.x;
      long const yDip = dpi ? MulDiv(point.y, 96, static_cast<int>(dpi)) : point.y;
      char payload[160];
      snprintf(payload, sizeof(payload),
               "{\"delta\":%d,\"horizontal\":%s,\"shift\":%s,"
               "\"ctrl\":false,\"x\":%ld,\"y\":%ld}",
               GET_WHEEL_DELTA_WPARAM(wParam),
               message == WM_MOUSEHWHEEL ? "true" : "false",
               (GET_KEYSTATE_WPARAM(wParam) & MK_SHIFT) ? "true" : "false",
               xDip, yDip);
      if (lomatunes::home_scroll::ForwardWheel(payload)) return 0;
    }
  }
  if (message == WM_ERASEBKGND && hwnd == g_mainHwnd) {
    // Erase dark to the edges: any client area the RN surface has
    // not covered yet (presenter switch, surface lagging the
    // monitor rect) must paint the app background #121212, never
    // the white class brush Davi saw as white borders in full
    // screen. Per-window erase only -- no shared class brush.
    RECT client{};
    if (GetClientRect(hwnd, &client)) {
      static HBRUSH const darkBrush = CreateSolidBrush(RGB(0x12, 0x12, 0x12));
      FillRect(reinterpret_cast<HDC>(wParam), &client, darkBrush);
      return 1;
    }
  }
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, WindowSubclassProc, subclassId);
  }
  return DefSubclassProc(hwnd, message, wParam, lParam);
}

// WH_GETMESSAGE on this UI thread only (dwThreadId =
// GetCurrentThreadId(), never a global hook): sees key messages
// queued for any window on this thread before dispatch, so F11
// still lands when keyboard focus sits in an island child the
// subclass tree has not covered yet (created/recreated around a
// presenter switch, or refusing the subclass). It complements,
// never replaces, the other paths: the subclass still catches
// SendMessage-delivered keys (the hook only sees queued ones)
// and owns wheel/erase/DPI.
// covers focus in the clip's other process. A handled press is
// consumed (WM_NULL) so Esc cannot also reach JS and close a
// modal while leaving full screen; windowed Esc is untouched
// and keeps its JS meaning.
HHOOK g_getMessageHook = nullptr;

LRESULT CALLBACK GetMessageHookProc(int code, WPARAM wParam,
                                    LPARAM lParam) {
  if (code >= 0 && wParam == PM_REMOVE && lParam && g_appWindow) {
    try {
      MSG *msg = reinterpret_cast<MSG *>(lParam);
      if ((msg->message == WM_KEYUP ||
           (msg->message == WM_SYSKEYUP && msg->wParam == VK_F11)) &&
          (msg->wParam == VK_F11 || msg->wParam == VK_ESCAPE)) {
        ReleaseFullscreenKey(msg->wParam == VK_ESCAPE);
      }
      if ((msg->message == WM_LBUTTONDOWN ||
           msg->message == WM_POINTERDOWN) && msg->hwnd) {
        // Click over the clip island: the island child HWND
        // may not be subclassed yet, but every message for
        // this UI thread passes here. Wake the HUD on click
        // only; never consume the click.
        HWND const root = GetAncestor(msg->hwnd, GA_ROOT);
        if (root && root == g_mainHwnd) {
          try {
            lomatunes::NativeClipEngine::Instance()
                .ReportPointerDown(
                    msg->message == WM_POINTERDOWN ? "pointer"
                                                   : "mouse");
          } catch (...) {
          }
        }
      }
      if ((msg->message == WM_KEYDOWN ||
           (msg->message == WM_SYSKEYDOWN && msg->wParam == VK_F11)) &&
          !(msg->lParam & (1LL << 30)) &&  // ignore auto-repeat
          (msg->wParam == VK_F11 || msg->wParam == VK_ESCAPE)) {
        HWND const root =
            msg->hwnd ? GetAncestor(msg->hwnd, GA_ROOT) : nullptr;
        bool const oursForeground =
            root && root == g_mainHwnd &&
            GetForegroundWindow() == root && IsWindowVisible(root) &&
            !IsIconic(root);
        if (oursForeground) {
          using namespace winrt::Microsoft::UI::Windowing;
          bool const escape = msg->wParam == VK_ESCAPE;
          bool const isFullscreen =
              g_appWindow.Presenter().Kind() ==
              AppWindowPresenterKind::FullScreen;
          if ((!escape || isFullscreen) && HandleFullscreenKey(escape, 2)) {
            msg->message = WM_NULL;
            msg->wParam = 0;
            msg->lParam = 0;
          }
        }
      }
    } catch (...) {
    }
  }
  return CallNextHookEx(g_getMessageHook, code, wParam, lParam);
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
  g_uiThreadId = GetCurrentThreadId();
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
  SetCurrentProcessExplicitAppUserModelID(lomatunes_identity::AppUserModelId());
  // Explicit for BOTH identities: the main app used to inherit
  // whatever the parent process had set, so a Testing value in
  // the environment sent main's Python data into the Testing
  // folder (and a stale version display with it).
  SetEnvironmentVariableW(L"LOMATUNES_DATA_DIR_NAME",
                          lomatunes_identity::DataFolderName().c_str());
  if (lomatunes_identity::IsTesting()) {
    // Real installed version, never a hardcoded literal: the
    // installer stamps it in native-fingerprint.json. Absent
    // file clears the variable instead of inventing one (or
    // inheriting a stale one).
    std::wstring versionDisplay =
        lomatunes_identity::InstalledVersionDisplay();
    SetEnvironmentVariableW(
        L"LOMATUNES_APP_VERSION_DISPLAY",
        versionDisplay.empty() ? nullptr : versionDisplay.c_str());
  } else {
    SetEnvironmentVariableW(L"LOMATUNES_APP_VERSION_DISPLAY", nullptr);
  }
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

  // Find the path hosting the app exe file (long-path safe).
  std::wstring appDirectoryWide = lomatunes_identity::ModulePath();
  auto appSlash = appDirectoryWide.find_last_of(L"\\/");
  if (appSlash != std::wstring::npos) {
    appDirectoryWide.resize(appSlash);
  }
  std::wstring const& appDirectory = appDirectoryWide;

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
  // Hot update (Testing only): an applied update under
  // %LOCALAPPDATA%\LomaTunes Testing\hotupdate\current replaces the
  // installed bundle; the boot guard inside rolls back an update that
  // never acked a successful start. Main always loads the bundle
  // shipped in the installer.
  std::wstring hotUpdateLog;
  std::wstring bundleRoot =
      lomatunes_hotupdate::PrepareBundleRoot(appDirectory, hotUpdateLog);
  if (!hotUpdateLog.empty()) StartupLog(hotUpdateLog);
  settings.BundleRootPath(
      std::wstring(L"file://").append(bundleRoot).c_str());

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
  appWindow.Title(lomatunes_identity::DisplayTitle());
  g_appWindow = appWindow;
  CaptureUiQueue();
  // No clip page: F11/Esc and mouse arrive through the
  // window subclass/hook only (native clip surface).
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
          // The island child can be (re)created around show and
          // presenter switches; keep the F11/wheel subclass tree
          // covering it.
          QueueSubclassWindowTree();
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
          bool const fullscreen =
              sender.Presenter().Kind() ==
              AppWindowPresenterKind::FullScreen;
          g_fullscreenDesired = fullscreen;
          g_fullscreenDesiredKnown = true;
          if (fullscreen) {
            ScheduleFullscreenSettle();
          } else {
            StopFullscreenSettle();
          }
        }
        if (args.DidPositionChange()) {
          // Monitor move in fullscreen (no DPI change): settle
          // again so the surface covers the new monitor.
          using namespace winrt::Microsoft::UI::Windowing;
          if (sender.Presenter().Kind() ==
              AppWindowPresenterKind::FullScreen) {
            PostToUi(g_geometryQueued, [] {
              ++g_fullscreenSeq;
              g_lastGeometryLog.clear();
              ScheduleFullscreenSettle();
            });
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
  if (HWND hwnd = winrt::Microsoft::UI::GetWindowFromWindowId(appWindow.Id())) {
    g_mainHwnd = hwnd;
    SubclassWindowTree(hwnd);
  }
  // Own UI thread only: GetCurrentThreadId() here is the thread
  // that runs the message loop in Start() below.
  g_getMessageHook = SetWindowsHookExW(WH_GETMESSAGE, GetMessageHookProc,
                                       nullptr, GetCurrentThreadId());
  StartupLog(std::wstring(L"WH_GETMESSAGE thread hook installed=") +
             (g_getMessageHook ? L"yes"
                               : L"NO error=" +
                                     std::to_wstring(GetLastError())));

  // Get the ReactViewOptions so we can set the initial RN component to load
  auto viewOptions{reactNativeWin32App.ReactViewOptions()};
  viewOptions.ComponentName(L"LomaTunesWindows");

  // Cursor idle hide while a clip plays in fullscreen:
  // movement restores the cursor; 3s idle hides it.
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer cursorTimer{
      nullptr};
  try {
    CaptureUiQueue();
    if (g_uiQueue) {
      cursorTimer = g_uiQueue.CreateTimer();
      cursorTimer.Interval(std::chrono::milliseconds(500));
      cursorTimer.IsRepeating(true);
      cursorTimer.Tick(
          [](winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer const&,
             winrt::Windows::Foundation::IInspectable const&) {
            try {
              using namespace winrt::Microsoft::UI::Windowing;
              bool const fullscreen =
                  g_appWindow &&
                  g_appWindow.Presenter().Kind() ==
                      AppWindowPresenterKind::FullScreen;
              bool const clipActive =
                  lomatunes::NativeClipEngine::Instance().State().active;
              ULONGLONG const now = GetTickCount64();
              if (!fullscreen || !clipActive) {
                // Leaving fullscreen / clip end must not leave
                // the cursor hidden in windowed mode.
                RestoreCursorIfHidden();
              } else if (!g_cursorHiddenByIdle &&
                         g_lastMouseMoveTick != 0 &&
                         now - g_lastMouseMoveTick > 3000) {
                g_cursorHiddenByIdle = true;
                lomatunes::NativeClipEngine::Instance().SetCursorHidden(
                    true);
              }
            } catch (...) {
            }
          });
      cursorTimer.Start();
    }
  } catch (...) {
  }
  StartupLog(L"starting ReactNativeWin32App");
  reactNativeWin32App.Start();
  try {
    if (cursorTimer) cursorTimer.Stop();
  } catch (...) {
  }
  if (g_getMessageHook) {
    UnhookWindowsHookEx(g_getMessageHook);
    g_getMessageHook = nullptr;
  }
  // Close (X) from any presenter: stop deferred window work before
  // the app window and dispatcher go away.
  StopFullscreenSettle();
  appWindow.Changed(chromeChangedToken);
  g_mainHwnd = nullptr;
  g_appWindow = nullptr;
  g_uiQueue = nullptr;
  StartupLog(L"ReactNativeWin32App exited");

  MddBootstrapShutdown();
  return 0;
}
