#include "pch.h"
#include "AppIdentity.h"
#include "LomaTunesVideoView.h"
#include "WebVideoEngine.h"
#include "PlayerLog.h"

#include <winrt/Microsoft.UI.Content.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.UI.h>
#include <winrt/Windows.UI.Composition.h>

#include <cstdint>
#include <filesystem>
#include <string>

namespace winrt::LomaTunesWindows::implementation {

namespace {
namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

// The composition controller needs the HWND of the window its
// visual tree will live under (input/DPI parenting; the pixels
// themselves go into RootVisualTarget). Initialize runs on the
// RNW UI STA that owns the main window, so enumerate that
// thread's top-level windows first and take the largest visible
// one; fall back to the known window title (the miniplayer's
// route back to the main window), then to the foreground window
// when it belongs to this process. No HWND is a hosting failure
// the engine reports, never a silent grey surface.
struct WindowSearch {
  HWND best = nullptr;
  int64_t bestArea = 0;
};

BOOL CALLBACK EnumThreadWindow(HWND hwnd, LPARAM param) {
  auto* search = reinterpret_cast<WindowSearch*>(param);
  if (IsWindowVisible(hwnd) && GetAncestor(hwnd, GA_ROOT) == hwnd &&
      !GetWindow(hwnd, GW_OWNER)) {
    RECT client{};
    if (GetClientRect(hwnd, &client)) {
      int64_t const area =
          static_cast<int64_t>(client.right - client.left) *
          static_cast<int64_t>(client.bottom - client.top);
      if (area > search->bestArea) {
        search->best = hwnd;
        search->bestArea = area;
      }
    }
  }
  return TRUE;
}

HWND FindParentWindow() {
  WindowSearch search;
  EnumThreadWindows(GetCurrentThreadId(), EnumThreadWindow,
                    reinterpret_cast<LPARAM>(&search));
  if (search.best) return search.best;
  if (HWND byTitle =
          FindWindowW(nullptr, lomatunes_identity::DisplayTitle().c_str())) {
    return byTitle;
  }
  HWND foreground = GetForegroundWindow();
  DWORD processId = 0;
  if (foreground &&
      GetWindowThreadProcessId(foreground, &processId) &&
      processId == GetCurrentProcessId()) {
    return foreground;
  }
  return nullptr;
}

// Isolated clip profile: dedicated user-data folder, never the
// web-session login profile. Empty when LOCALAPPDATA is missing.
std::wstring VideoUserDataFolder() {
  wchar_t localAppData[MAX_PATH]{};
  if (!GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH)) {
    return {};
  }
  return std::wstring(localAppData) + L"\\" +
         lomatunes_identity::DataFolderName() + L"\\webview2-video";
}
}  // namespace

void RegisterLomaTunesVideoViewNativeComponent(
    winrt::Microsoft::ReactNative::IReactPackageBuilder const& packageBuilder) noexcept {
#ifdef RNW_NEW_ARCH
  ::LomaTunesWindows::RegisterLomaTunesVideoViewNativeComponent<
      LomaTunesVideoViewComponentView>(
      packageBuilder,
      [](winrt::Microsoft::ReactNative::Composition::
             IReactCompositionViewComponentBuilder const& builder) {
        // Host the surface as a ContentIsland so the system-visual
        // island below can connect into the Fabric tree at this
        // component's layout frame. This replaces the codegen
        // ViewComponentView initializer, so it must create the
        // user data the props handlers expect.
        builder.SetContentIslandComponentViewInitializer(
            [](winrt::Microsoft::ReactNative::Composition::
                   ContentIslandComponentView const& view) {
              auto userData = winrt::make_self<LomaTunesVideoViewComponentView>();
              userData->Initialize(view);
              view.UserData(*userData);
            });
      });
#endif
}

#ifdef RNW_NEW_ARCH
void LomaTunesVideoViewComponentView::Initialize(
    winrt::Microsoft::ReactNative::ComponentView const& view) noexcept {
  // Claim this surface's generation before anything can fail:
  // every engine report below carries it.
  m_surfaceGeneration =
      lomatunes::WebVideoEngine::Instance().BeginSurfaceCreation();
  try {
    // Initialize runs on the RNW composition/UI STA (the thread
    // that owns the island and the main window). Capture its
    // dispatcher so clip commands from JS/worker threads marshal
    // back to the controller.
    m_dispatcher =
        winrt::Microsoft::UI::Dispatching::DispatcherQueue::GetForCurrentThread();
    lomatunes::player_log::Write(
        std::string("video-surface dispatcher captured=") +
        (m_dispatcher ? "1" : "0") +
        " thread=" + std::to_string(GetCurrentThreadId()));
    // Subscribe to LayoutMetricsChanged directly, in addition to
    // the codegen UpdateLayoutMetrics handler: with the custom
    // ContentIsland initializer the handler alone left frame=0x0
    // in Davi's 0.5.3 log. Subscribed before the island connects
    // so the first layout pass is not missed; revoked in
    // Teardown.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakLayout{get_weak()};
    m_layoutMetricsChanged = view.LayoutMetricsChanged(
        winrt::auto_revoke,
        [weakLayout](winrt::Windows::Foundation::IInspectable const&,
                     winrt::Microsoft::ReactNative::
                         LayoutMetricsChangedArgs const& args) {
          if (auto self = weakLayout.get()) {
            self->ApplyLayoutMetrics(args.NewLayoutMetrics(), "event");
          }
        });
    // System-visual island: root container (sized from Fabric
    // layout) with a target child WebView2 renders into. No
    // brush anywhere: when the controller is hidden the surface
    // is transparent and the RN cover/lyrics behind it show,
    // with no grey residue. The HUD and its touch handling are
    // RN siblings above this surface; nothing forwards pointer
    // input to the page, which has no controls of its own.
    m_compositor = winrt::Windows::UI::Composition::Compositor{};
    m_rootVisual = m_compositor.CreateContainerVisual();
    m_targetVisual = m_compositor.CreateContainerVisual();
    m_targetVisual.RelativeSizeAdjustment({1.0f, 1.0f});
    m_rootVisual.Children().InsertAtTop(m_targetVisual);
    m_island = winrt::Microsoft::UI::Content::ContentIsland::
        CreateForSystemVisual(m_dispatcher, m_rootVisual);
    ApplyFrameSize();
    ApplyProps();
    view.as<winrt::Microsoft::ReactNative::Composition::
                ContentIslandComponentView>()
        .Connect(m_island);
    // An orphaned island with a live controller breaks input
    // routing for the whole window, so teardown is tied to the
    // component view's lifetime.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
    m_destroying = view.Destroying(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::ReactNative::ComponentView const&) {
          if (auto self = weak.get()) self->Teardown();
        });
    lomatunes::player_log::Write("video-surface island connected");
    // Environment + controller are async; the engine queues a
    // load that starts before the page is ready.
    CreateControllerAsync();
  } catch (winrt::hresult_error const& error) {
    // Audio must keep working even if the island cannot be
    // created; the log line plus the engine failure (JS restores
    // audio) are the evidence instead of a silent grey screen.
    lomatunes::player_log::Write(
        "video-surface island failed hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
        m_surfaceGeneration);
    Teardown();
  } catch (...) {
    lomatunes::player_log::Write("video-surface island failed unknown");
    lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
        m_surfaceGeneration);
    Teardown();
  }
}

winrt::fire_and_forget
LomaTunesVideoViewComponentView::CreateControllerAsync() {
  const char* stage = "user-data-folder";
  // The view can be destroyed while Chromium starts; after every
  // co_await (including into the catch blocks) `this` is only
  // touched through a strong ref from this weak ref.
  winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
  try {
    std::wstring const folder = VideoUserDataFolder();
    if (folder.empty()) {
      throw winrt::hresult_error(E_FAIL, L"no user data folder");
    }
    std::error_code ignored;
    std::filesystem::create_directories(folder, ignored);
    // Explicit environment, the WebSessionWindow pattern:
    // dedicated folder and autoplay without a gesture as an
    // environment option, not process environment variables
    // (which also leaked into every other WebView2 in the app).
    // The runtime itself is guaranteed by the installer, as for
    // the login.
    stage = "environment";
    auto options = webview2::CoreWebView2EnvironmentOptions{};
    options.AdditionalBrowserArguments(winrt::hstring(
        L"--autoplay-policy=no-user-gesture-required"));
    auto environment =
        co_await webview2::CoreWebView2Environment::CreateWithOptionsAsync(
            L"", winrt::hstring(folder), options);
    auto self = weak.get();
    if (!self || self->m_tornDown) co_return;
    stage = "parent-window";
    HWND const parent = FindParentWindow();
    if (!parent) {
      throw winrt::hresult_error(E_FAIL, L"no parent window");
    }
    stage = "controller";
    auto windowReference =
        webview2::CoreWebView2ControllerWindowReference::
            CreateFromWindowHandle(static_cast<uint64_t>(
                reinterpret_cast<uintptr_t>(parent)));
    auto controller =
        co_await environment.CreateCoreWebView2CompositionControllerAsync(
            windowReference);
    self = weak.get();
    if (!self || self->m_tornDown) {
      // The surface unmounted while Chromium started: close the
      // controller instead of attaching it to a dead island.
      try { controller.Close(); } catch (...) {}
      co_return;
    }
    self->m_environment = environment;
    self->m_controller = controller;
    controller.RootVisualTarget(self->m_targetVisual);
    // Opaque black: the letterbox bars of a contain-fit clip
    // are black, never the blurred backdrop showing through a
    // transparent surface. Before the first frame the RN
    // cover/lyrics/loading overlay covers this surface, and on
    // failure/unload the surface is hidden outright, so black
    // here never paints over the cover.
    controller.DefaultBackgroundColor(
        winrt::Windows::UI::Color{255, 0, 0, 0});
    // Bounds are DIP and RasterizationScale carries the point
    // scale factor from Fabric layout; the controller must not
    // also track the parent window's monitor scale and fight
    // the layout metrics.
    controller.BoundsMode(
        webview2::CoreWebView2BoundsMode::UseRasterizationScale);
    controller.ShouldDetectMonitorScaleChanges(false);
    // Start hidden: Attach applies the engine's recorded surface
    // visibility (a load that already failed stays hidden).
    controller.IsVisible(false);
    self->ApplyFrameSize();
    lomatunes::player_log::Write(
        "video-surface controller ready bounds=" +
        std::to_string(static_cast<int64_t>(self->m_frameWidth)) + "x" +
        std::to_string(static_cast<int64_t>(self->m_frameHeight)) +
        " scale=" +
        std::to_string(
            static_cast<int64_t>(self->m_pointScaleFactor * 100)));
    // Hand the controller to the clip engine; it configures the
    // core, loads the local page and executes any pending flip
    // load.
    lomatunes::WebVideoEngine::Instance().Attach(
        controller, self->m_dispatcher, self->m_surfaceGeneration);
  } catch (winrt::hresult_error const& error) {
    lomatunes::player_log::Write(
        std::string("video-surface controller failed stage=") + stage +
        " hr=" + std::to_string(static_cast<int64_t>(error.code())));
    if (auto self = weak.get(); self && !self->m_tornDown) {
      if (self->m_rootVisual) self->m_rootVisual.IsVisible(false);
      lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
          self->m_surfaceGeneration);
    }
  } catch (...) {
    lomatunes::player_log::Write(
        std::string("video-surface controller failed stage=") + stage +
        " unknown");
    if (auto self = weak.get(); self && !self->m_tornDown) {
      if (self->m_rootVisual) self->m_rootVisual.IsVisible(false);
      lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
          self->m_surfaceGeneration);
    }
  }
}

void LomaTunesVideoViewComponentView::Teardown() noexcept {
  if (m_tornDown) return;
  m_tornDown = true;
  try {
    m_destroying.revoke();
    m_layoutMetricsChanged.revoke();
    if (m_controller) {
      // Stop the clip and release its Chromium processes with
      // the surface; audio (MediaPlayer) is untouched. Detach
      // first so the engine revokes its core handlers before
      // the controller closes.
      lomatunes::WebVideoEngine::Instance().Detach(m_controller);
      try { m_controller.IsVisible(false); } catch (...) {}
      try { m_controller.Close(); } catch (...) {}
      m_controller = nullptr;
    } else {
      // Controller creation is still in flight (or never
      // started): Detach will never run for this view, so tell
      // the engine now -- a Load queued for this surface
      // settles immediately and JS restores audio instead of
      // waiting out the load timeout. The async completion
      // still closes its controller without attaching.
      lomatunes::WebVideoEngine::Instance().SurfaceTornDown(
          m_surfaceGeneration);
    }
    m_environment = nullptr;
    if (m_rootVisual) m_rootVisual.IsVisible(false);
    if (m_island) {
      lomatunes::player_log::Write("video-surface teardown");
      m_island.Close();
      m_island = nullptr;
    }
    m_targetVisual = nullptr;
    m_rootVisual = nullptr;
    m_compositor = nullptr;
  } catch (...) {
    m_controller = nullptr;
    m_environment = nullptr;
    m_island = nullptr;
    m_targetVisual = nullptr;
    m_rootVisual = nullptr;
    m_compositor = nullptr;
  }
}

void LomaTunesVideoViewComponentView::ApplyFrameSize() {
  // Width and height independently: a 1366x0 frame must still
  // pin the width, and a later height-only update must pin the
  // height, instead of the pair being dropped together.
  try {
    if (m_rootVisual) {
      auto size = m_rootVisual.Size();
      if (m_frameWidth > 0) size.x = static_cast<float>(m_frameWidth);
      if (m_frameHeight > 0) size.y = static_cast<float>(m_frameHeight);
      m_rootVisual.Size(size);
    }
    if (m_controller) {
      if (m_pointScaleFactor > 0) {
        m_controller.RasterizationScale(m_pointScaleFactor);
      }
      m_controller.Bounds(winrt::Windows::Foundation::Rect{
          0, 0, static_cast<float>(m_frameWidth > 0 ? m_frameWidth : 0),
          static_cast<float>(m_frameHeight > 0 ? m_frameHeight : 0)});
    }
  } catch (...) {
    // The frame log shows the resulting island size either way.
  }
}

void LomaTunesVideoViewComponentView::ApplyLayoutMetrics(
    winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
    const char* source) noexcept {
  try {
    double const width = newLayoutMetrics.Frame.Width;
    double const height = newLayoutMetrics.Frame.Height;
    double const scale = newLayoutMetrics.PointScaleFactor;
    // Raw frame first, before any early return: 0x0 / 1366x0
    // frames are exactly the evidence that distinguishes "layout
    // never arrived" from "layout arrived with height 0".
    // Deduped by value+source so resize ticks do not flood.
    std::string const rawLog =
        std::string("video-surface frame raw source=") + source +
        " dip=" + std::to_string(static_cast<int64_t>(width)) + "x" +
        std::to_string(static_cast<int64_t>(height)) + " scale=" +
        std::to_string(static_cast<int64_t>(scale * 100));
    if (rawLog != m_lastRawFrameLog) {
      m_lastRawFrameLog = rawLog;
      lomatunes::player_log::Write(rawLog);
    }
    if (!(width >= 0 && width <= 8192 && height >= 0 && height <= 8192)) return;
    bool changed = false;
    if (width > 0 && (m_frameWidth <= 0 || width - m_frameWidth > 1 || m_frameWidth - width > 1)) {
      m_frameWidth = width;
      changed = true;
    }
    if (height > 0 && (m_frameHeight <= 0 || height - m_frameHeight > 1 || m_frameHeight - height > 1)) {
      m_frameHeight = height;
      changed = true;
    }
    if (scale > 0 && scale <= 8 &&
        (scale - m_pointScaleFactor > 0.01 ||
         m_pointScaleFactor - scale > 0.01)) {
      m_pointScaleFactor = scale;
      changed = true;
    }
    if (!changed) return;
    ApplyFrameSize();
    int64_t const logWidth = static_cast<int64_t>(m_frameWidth);
    int64_t const logHeight = static_cast<int64_t>(m_frameHeight);
    if (!m_hasFrameLog || logWidth != m_lastFrameLogWidth ||
        logHeight != m_lastFrameLogHeight) {
      m_hasFrameLog = true;
      m_lastFrameLogWidth = logWidth;
      m_lastFrameLogHeight = logHeight;
      int64_t islandWidth = 0;
      int64_t islandHeight = 0;
      try {
        if (m_island) {
          auto islandSize = m_island.ActualSize();
          islandWidth = static_cast<int64_t>(islandSize.x);
          islandHeight = static_cast<int64_t>(islandSize.y);
        }
      } catch (...) {}
      lomatunes::player_log::Write(
          "video-surface frame dip=" + std::to_string(logWidth) + "x" +
          std::to_string(logHeight) + " scale=" +
          std::to_string(static_cast<int64_t>(m_pointScaleFactor * 100)) +
          " island=" + std::to_string(islandWidth) + "x" +
          std::to_string(islandHeight));
    }
  } catch (...) {
  }
}

void LomaTunesVideoViewComponentView::UpdateLayoutMetrics(
    winrt::Microsoft::ReactNative::ComponentView const&,
    winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
    winrt::Microsoft::ReactNative::LayoutMetrics const&) noexcept {
  ApplyLayoutMetrics(newLayoutMetrics, "codegen");
}

void LomaTunesVideoViewComponentView::ApplyProps() {
  auto props = Props();
  m_active = !props || props->active;
  // Inactive hides the whole island root, so nothing of this
  // surface can paint over the restored audio player (Davi
  // 0.5.9's grey residue). The controller's own IsVisible is
  // the engine's: load shows it, failure/unload hides it, and a
  // props update must never resurrect a failed surface.
  if (m_rootVisual) m_rootVisual.IsVisible(m_active);
  lomatunes::player_log::Write(
      std::string("video-surface active=") + (m_active ? "1" : "0"));
  auto mode = props && props->resizeMode ? *props->resizeMode : "contain";
  lomatunes::WebVideoEngine::Instance().SetResizeMode(mode);
}

void LomaTunesVideoViewComponentView::UpdateProps(
    winrt::Microsoft::ReactNative::ComponentView const& view,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& newProps,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& oldProps) noexcept {
  BaseLomaTunesVideoView::UpdateProps(view, newProps, oldProps);
  try {
    ApplyProps();
  } catch (...) {
  }
}
#endif

}  // namespace winrt::LomaTunesWindows::implementation
