#include "pch.h"
#include "AppIdentity.h"
#include "LomaTunesVideoView.h"
#include "PlayerEngine.h"
#include "WebVideoEngine.h"
#include "PlayerLog.h"

#include <chrono>
#include <cmath>
#include <limits>
#include <filesystem>

#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Windows.UI.h>

namespace winrt::LomaTunesWindows::implementation {

namespace {
namespace webview2 = winrt::Microsoft::Web::WebView2::Core;
std::wstring VideoUserDataFolder() {
  wchar_t localAppData[MAX_PATH]{};
  if (!GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH)) return {};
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
        // Host the surface as a ContentIsland so the XamlIsland below can
        // connect into the Fabric tree at this component's layout frame.
        // This replaces the codegen ViewComponentView initializer, so it
        // must create the user data the props handlers expect.
        // RNW must bootstrap WinUI XAML (XamlApplication) before
        // any XamlIsland/control exists; without this the island
        // presented a grey surface while clip audio played.
        builder.as<winrt::Microsoft::ReactNative::IReactViewComponentBuilder>().XamlSupport(true);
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
  m_surfaceGeneration =
      lomatunes::WebVideoEngine::Instance().BeginSurfaceCreation();
  try {
    // Initialize runs on the RNW composition/UI STA (the thread that
    // owns the XamlIsland). Capture its dispatcher so clip commands
    // from JS/worker threads marshal back to the WebView2 control.
    m_dispatcher =
        winrt::Microsoft::UI::Dispatching::DispatcherQueue::GetForCurrentThread();
    lomatunes::player_log::Write(
        std::string("video-surface dispatcher captured=") +
        (m_dispatcher ? "1" : "0") +
        " thread=" + std::to_string(GetCurrentThreadId()));
    // Subscribe to LayoutMetricsChanged directly, in addition to
    // the codegen UpdateLayoutMetrics handler: with the custom
    // ContentIsland initializer the handler alone left frame=0x0
    // in Davi's 0.5.3 log while the island measured 1366x0.
    // Subscribed before the island connects so the first layout
    // pass is not missed; revoked in Teardown.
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
    m_element = winrt::Microsoft::UI::Xaml::Controls::WebView2{};
    // The HUD and its touch handling are RN siblings above this surface;
    // the element itself must never swallow pointer input.
    m_element.IsHitTestVisible(false);
    try {
      m_element.DefaultBackgroundColor(winrt::Windows::UI::Colors::Black());
    } catch (...) {}
    m_element.HorizontalAlignment(
        winrt::Microsoft::UI::Xaml::HorizontalAlignment::Stretch);
    m_element.VerticalAlignment(
        winrt::Microsoft::UI::Xaml::VerticalAlignment::Stretch);
    m_root = winrt::Microsoft::UI::Xaml::Controls::Grid{};
    m_root.Background(winrt::Microsoft::UI::Xaml::Media::SolidColorBrush{
        winrt::Windows::UI::Colors::Black()});
    m_root.HorizontalAlignment(
        winrt::Microsoft::UI::Xaml::HorizontalAlignment::Stretch);
    m_root.VerticalAlignment(
        winrt::Microsoft::UI::Xaml::VerticalAlignment::Stretch);
    m_root.IsHitTestVisible(false);
    m_root.Children().Append(m_element);
    ApplyFrameSize();
    ApplyProps();
    // Log the real element/root/island/frame sizes once loaded:
    // the evidence that distinguishes layout-never-arrived from
    // a clip that loaded but did not paint.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakLoaded{get_weak()};
    m_loaded = m_element.Loaded(
        winrt::auto_revoke,
        [weakLoaded](winrt::Windows::Foundation::IInspectable const&,
                     winrt::Microsoft::UI::Xaml::RoutedEventArgs const&) {
          if (auto self = weakLoaded.get()) {
            self->ApplyFrameSize();
            int64_t islandWidth = 0;
            int64_t islandHeight = 0;
            try {
              if (self->m_island) {
                auto islandSize = self->m_island.ContentIsland().ActualSize();
                islandWidth = static_cast<int64_t>(islandSize.x);
                islandHeight = static_cast<int64_t>(islandSize.y);
              }
            } catch (...) {}
            lomatunes::player_log::Write(
                "video-surface element loaded size=" +
                std::to_string(
                    static_cast<int64_t>(self->m_element.ActualWidth())) +
                "x" +
                std::to_string(
                    static_cast<int64_t>(self->m_element.ActualHeight())) +
                " root=" +
                std::to_string(static_cast<int64_t>(
                    self->m_root ? self->m_root.ActualWidth() : 0)) +
                "x" +
                std::to_string(static_cast<int64_t>(
                    self->m_root ? self->m_root.ActualHeight() : 0)) +
                " island=" + std::to_string(islandWidth) + "x" +
                std::to_string(islandHeight) +
                " frame=" +
                std::to_string(static_cast<int64_t>(self->m_frameWidth)) +
                "x" +
                std::to_string(static_cast<int64_t>(self->m_frameHeight)));
          }
        });

    m_island = winrt::Microsoft::UI::Xaml::XamlIsland{};
    m_island.Content(m_root);  // parented once; active only gates opacity
    view.as<winrt::Microsoft::ReactNative::Composition::
                ContentIslandComponentView>()
        .Connect(m_island.ContentIsland());

    // An orphaned island with a live element breaks input routing for the
    // whole window, so teardown is tied to the component view's lifetime.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
    m_destroying = view.Destroying(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::ReactNative::ComponentView const&) {
          if (auto self = weak.get()) self->Teardown();
        });
    lomatunes::player_log::Write("video-surface island connected");
    CreateCoreAsync();
  } catch (winrt::hresult_error const& error) {
    // Audio must keep working even if the island cannot be created; the
    // log line is the evidence instead of a silent grey screen.
    lomatunes::player_log::Write(
        "video-surface island failed hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    lomatunes::WebVideoEngine::Instance().MarkCoreFailed(m_surfaceGeneration);
    Teardown();
  } catch (...) {
    lomatunes::player_log::Write("video-surface island failed unknown");
    lomatunes::WebVideoEngine::Instance().MarkCoreFailed(m_surfaceGeneration);
    Teardown();
  }
}


void LomaTunesVideoViewComponentView::ApplyVisibility() {
  // Visible + Opacity 0 until revealed, never Collapsed: a
  // collapsed WebView2 does not load/present, so the first frame
  // the reveal waits for could never arrive (reveal deadlock --
  // clip audio over the cover, surface never shown). Opacity 0
  // keeps layout, loading and presentation alive while painting
  // nothing over cover/lyrics. Inactive is the same state: the
  // root is parented into the island exactly once (Initialize)
  // and never reparented on active toggles, which recreated the
  // WebView2 surface and dropped its core/page.
  try {
    double const opacity = (m_active && m_revealed && !m_tornDown) ? 1.0 : 0.0;
    if (m_element) {
      m_element.Visibility(winrt::Microsoft::UI::Xaml::Visibility::Visible);
      m_element.Opacity(opacity);
    }
    if (m_root) {
      m_root.Visibility(winrt::Microsoft::UI::Xaml::Visibility::Visible);
      m_root.Opacity(opacity);
    }
  } catch (...) {}
}

void LomaTunesVideoViewComponentView::StopCoreTimer() noexcept {
  try {
    if (m_coreTimer) m_coreTimer.Stop();
  } catch (...) {}
  m_coreTimerTick.revoke();
  m_coreTimer = nullptr;
}

winrt::fire_and_forget LomaTunesVideoViewComponentView::CreateCoreAsync() {
  winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
  const char* stage = "user-data-folder";
  // Bounded core creation: if the environment/EnsureCore await
  // never completes, settle the surface as failed at 15s so a
  // waiting Load restores audio instead of parking to its own
  // timeout. A late core still attaches (Attach clears the
  // failure); the timer is stopped on success/failure/teardown.
  try {
    if (m_dispatcher) {
      m_coreTimer = m_dispatcher.CreateTimer();
      m_coreTimer.Interval(std::chrono::seconds(15));
      m_coreTimer.IsRepeating(false);
      winrt::weak_ref<LomaTunesVideoViewComponentView> weakTimer{get_weak()};
      m_coreTimerTick = m_coreTimer.Tick(
          winrt::auto_revoke,
          [weakTimer](winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer const&,
                      winrt::Windows::Foundation::IInspectable const&) {
            if (auto self = weakTimer.get();
                self && !self->m_tornDown && !self->m_core) {
              lomatunes::player_log::Write("video-surface core timeout");
              lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
                  self->m_surfaceGeneration);
            }
          });
      m_coreTimer.Start();
    }
  } catch (...) {}
  try {
    std::wstring const folder = VideoUserDataFolder();
    if (folder.empty()) throw winrt::hresult_error(E_FAIL, L"no folder");
    std::error_code ignored;
    std::filesystem::create_directories(folder, ignored);
    stage = "environment";
    auto options = webview2::CoreWebView2EnvironmentOptions{};
    options.AdditionalBrowserArguments(winrt::hstring(
        L"--autoplay-policy=no-user-gesture-required"));
    auto environment =
        co_await webview2::CoreWebView2Environment::CreateWithOptionsAsync(
            L"", winrt::hstring(folder), options);
    auto self = weak.get();
    if (!self || self->m_tornDown || !self->m_element) co_return;
    self->m_environment = environment;
    stage = "ensure-core";
    co_await self->m_element.EnsureCoreWebView2Async(environment);
    self = weak.get();
    if (!self || self->m_tornDown || !self->m_element) co_return;
    self->m_core = self->m_element.CoreWebView2();
    if (!self->m_core) throw winrt::hresult_error(E_FAIL, L"no core");
    self->StopCoreTimer();
    lomatunes::player_log::Write("video-surface core ready element=" +
        std::to_string(static_cast<int64_t>(self->m_element.ActualWidth())) + "x" +
        std::to_string(static_cast<int64_t>(self->m_element.ActualHeight())));
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakVisible{self->get_weak()};
    lomatunes::WebVideoEngine::Instance().Attach(
        self->m_core, self->m_dispatcher, self->m_surfaceGeneration,
        [weakVisible](bool visible) {
          if (auto view = weakVisible.get()) {
            view->m_revealed = visible;
            view->ApplyVisibility();
          }
        });
  } catch (winrt::hresult_error const& error) {
    lomatunes::player_log::Write(std::string("video-surface core failed stage=") +
        stage + " hr=" + std::to_string(static_cast<int64_t>(error.code())));
    if (auto self = weak.get(); self && !self->m_tornDown) {
      self->StopCoreTimer();
      lomatunes::WebVideoEngine::Instance().MarkCoreFailed(self->m_surfaceGeneration);
    }
  } catch (...) {
    lomatunes::player_log::Write(std::string("video-surface core failed stage=") + stage + " unknown");
    if (auto self = weak.get(); self && !self->m_tornDown) {
      self->StopCoreTimer();
      lomatunes::WebVideoEngine::Instance().MarkCoreFailed(self->m_surfaceGeneration);
    }
  }
}

void LomaTunesVideoViewComponentView::Teardown() noexcept {
  if (m_tornDown) return;
  m_tornDown = true;
  // Order matters and every step is isolated (one throwing step
  // must not skip the rest): stop the watchdog and event
  // subscriptions, hide, detach the engine (settles/notifies a
  // waiting Load, stops the clip), disconnect+close the island,
  // then close the element and drop references. Closing the
  // element while the island still hosted it, or bailing on the
  // first exception, left an orphaned island with a live
  // WebView2 breaking input routing for the whole window.
  StopCoreTimer();
  try { m_destroying.revoke(); } catch (...) {}
  try { m_layoutMetricsChanged.revoke(); } catch (...) {}
  try { m_loaded.revoke(); } catch (...) {}
  try { m_elementSizeChanged.revoke(); } catch (...) {}
  ApplyVisibility();  // opacity 0 (m_tornDown)
  try {
    if (m_core) lomatunes::WebVideoEngine::Instance().Detach(m_core);
    else lomatunes::WebVideoEngine::Instance().SurfaceTornDown(m_surfaceGeneration);
  } catch (...) {}
  if (m_island) {
    lomatunes::player_log::Write("video-surface teardown");
    try { m_island.Content(nullptr); } catch (...) {}
    try { m_island.Close(); } catch (...) {}
    m_island = nullptr;
  }
  if (m_element) {
    try { m_element.Close(); } catch (...) {}
    m_element = nullptr;
  }
  if (m_root) {
    try { m_root.Children().Clear(); } catch (...) {}
    m_root = nullptr;
  }
  m_core = nullptr;
  m_environment = nullptr;
}

void LomaTunesVideoViewComponentView::ApplyFrameSize() {
  // Width and height independently: a 1366x0 frame (Davi 0.5.3)
  // must still pin the width, and a later height-only update must
  // pin the height, instead of the pair being dropped together.
  try {
    // A 0 frame clears the pin (NaN = auto/stretch): keeping the
    // last pinned size after the frame went away left the surface
    // at a stale size across F11/DPI changes.
    double const width = m_frameWidth > 0 ? m_frameWidth
                                          : std::numeric_limits<double>::quiet_NaN();
    double const height = m_frameHeight > 0 ? m_frameHeight
                                            : std::numeric_limits<double>::quiet_NaN();
    if (m_root) {
      m_root.Width(width);
      m_root.Height(height);
    }
    if (m_element) {
      m_element.Width(width);
      m_element.Height(height);
    }
  } catch (...) {
    // Stretch alignment remains as fallback; the loaded log shows the
    // resulting actual size either way.
  }
}

void LomaTunesVideoViewComponentView::ApplyLayoutMetrics(
    winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
    const char* source) noexcept {
  try {
    double const width = newLayoutMetrics.Frame.Width;
    double const height = newLayoutMetrics.Frame.Height;
    // Raw frame first, before any early return: 0x0 / 1366x0
    // frames are exactly the evidence that distinguishes "layout
    // never arrived" from "layout arrived with height 0".
    // Deduped by value+source so resize ticks do not flood.
    std::string const rawLog =
        std::string("video-surface frame raw source=") + source +
        " dip=" + std::to_string(static_cast<int64_t>(width)) + "x" +
        std::to_string(static_cast<int64_t>(height)) + " scale=" +
        std::to_string(
            static_cast<int64_t>(newLayoutMetrics.PointScaleFactor * 100));
    if (rawLog != m_lastRawFrameLog) {
      m_lastRawFrameLog = rawLog;
      lomatunes::player_log::Write(rawLog);
    }
    if (!(width >= 0 && width <= 8192 && height >= 0 && height <= 8192)) return;
    // Exact frame, no 1px deadband (it left the surface 1 DIP
    // short after F11/DPI resettles), and 0 is a real value that
    // clears the pin. A scale-only change (same DIP, new DPI)
    // reapplies too so the island re-rasterizes at the new scale.
    bool const changed = width != m_frameWidth || height != m_frameHeight ||
                         newLayoutMetrics.PointScaleFactor != m_frameScale;
    m_frameWidth = width;
    m_frameHeight = height;
    m_frameScale = newLayoutMetrics.PointScaleFactor;
    if (!changed) return;
    ApplyFrameSize();
    int64_t const logWidth = static_cast<int64_t>(m_frameWidth);
    int64_t const logHeight = static_cast<int64_t>(m_frameHeight);
    if (!m_hasFrameLog || logWidth != m_lastFrameLogWidth ||
        logHeight != m_lastFrameLogHeight) {
      m_hasFrameLog = true;
      m_lastFrameLogWidth = logWidth;
      m_lastFrameLogHeight = logHeight;
      lomatunes::player_log::Write(
          "video-surface frame dip=" + std::to_string(logWidth) + "x" +
          std::to_string(logHeight) + " scale=" +
          std::to_string(
              static_cast<int64_t>(newLayoutMetrics.PointScaleFactor * 100)) +
          " element=" +
          std::to_string(static_cast<int64_t>(
              m_element ? m_element.ActualWidth() : 0)) +
          "x" +
          std::to_string(static_cast<int64_t>(
              m_element ? m_element.ActualHeight() : 0)));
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
  ApplyVisibility();  // no reparenting on active toggles (see above)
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
