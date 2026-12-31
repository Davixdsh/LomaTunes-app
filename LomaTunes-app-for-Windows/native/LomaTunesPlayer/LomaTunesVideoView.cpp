#include "pch.h"
#include "AppIdentity.h"
#include "LomaTunesVideoView.h"
#include "PlayerEngine.h"
#include "WebVideoEngine.h"
#include "PlayerLog.h"
#include "WebVideoPolicy.h"

#include <chrono>
#include <cmath>
#include <limits>
#include <memory>
#include <filesystem>

#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Content.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Windows.UI.h>

namespace winrt::LomaTunesWindows::implementation {

namespace {
namespace webview2 = winrt::Microsoft::Web::WebView2::Core;
std::wstring VideoUserDataFolder() {
  // Per-identity folder (main vs Testing never share a profile);
  // dynamic LOCALAPPDATA, no MAX_PATH truncation.
  std::wstring base = lomatunes_identity::DataDir();
  if (base.empty()) return {};
  return base + L"\\webview2-video";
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
    try {
      m_componentView = view.as<winrt::Microsoft::ReactNative::
                                    Composition::
                                        ContentIslandComponentView>();
    } catch (...) {
    }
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
    // Initial size: read the current Fabric metrics, not only
    // future change events. If layout was delivered before the
    // subscription below, no event ever fires and the surface
    // stayed at height 0.
    try {
      ApplyLayoutMetrics(view.LayoutMetrics(), "initial");
    } catch (...) {
    }
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakMounted{
        get_weak()};
    m_mountedRevoker = view.Mounted(
        winrt::auto_revoke,
        [weakMounted](winrt::Windows::Foundation::IInspectable const&,
                      winrt::Microsoft::ReactNative::ComponentView const&
                          mountedView) {
          if (auto self = weakMounted.get()) {
            self->m_mounted = true;
            try {
              self->ApplyLayoutMetrics(mountedView.LayoutMetrics(),
                                       "mounted");
            } catch (...) {
            }
            self->MaybeCreateCore("mounted");
          }
        });
    m_unmountedRevoker = view.Unmounted(
        winrt::auto_revoke,
        [weakMounted](winrt::Windows::Foundation::IInspectable const&,
                      winrt::Microsoft::ReactNative::ComponentView const&) {
          if (auto self = weakMounted.get()) {
            self->m_mounted = false;
            lomatunes::player_log::Write("video-surface unmounted");
          }
        });
    m_element = winrt::Microsoft::UI::Xaml::Controls::WebView2{};
    // The HUD and its touch handling are RN siblings above this surface;
    // the element itself must never swallow pointer input or
    // keyboard focus (focus in WebView2 killed app shortcuts).
    m_element.IsHitTestVisible(false);
    try { m_element.IsTabStop(false); } catch (...) {}
    try { m_element.AllowDrop(false); } catch (...) {}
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
    try { m_root.IsTabStop(false); } catch (...) {}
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
            self->m_elementLoaded = true;
            self->MaybeCreateCore("loaded");
          }
        });
    // SizeChanged was declared/revoked but never subscribed:
    // pixel-only resizes (F11, minimize/restore, monitor move)
    // produced no size feedback at all.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakSize{get_weak()};
    m_elementSizeChanged = m_element.SizeChanged(
        winrt::auto_revoke,
        [weakSize](winrt::Windows::Foundation::IInspectable const&,
                   winrt::Microsoft::UI::Xaml::SizeChangedEventArgs const&
                       args) {
          if (auto self = weakSize.get()) {
            auto const size = args.NewSize();
            int64_t const width = static_cast<int64_t>(size.Width);
            int64_t const height = static_cast<int64_t>(size.Height);
            if (width != self->m_lastSizeLogWidth ||
                height != self->m_lastSizeLogHeight) {
              self->m_lastSizeLogWidth = width;
              self->m_lastSizeLogHeight = height;
              lomatunes::player_log::Write(
                  "video-surface size-changed element=" +
                  std::to_string(width) + "x" + std::to_string(height));
            }
            if (width > 0 && height > 0) {
              self->ApplyFrameSize();
              self->ApplyVisibility();
              self->MaybeCreateCore("size-changed");
            }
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
    // Re-read metrics after Connect as well: ConnectInternal
    // sizes the ChildSiteLink from the current frame.
    try {
      ApplyLayoutMetrics(view.LayoutMetrics(), "connected");
    } catch (...) {
    }
    MaybeCreateCore("initialize");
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


void LomaTunesVideoViewComponentView::MaybeCreateCore(
    const char* source) noexcept {
  try {
    if (m_tornDown || m_coreCreationStarted || !m_element) return;
    bool hasXamlRoot = false;
    try {
      hasXamlRoot = m_element.XamlRoot() != nullptr;
    } catch (...) {
    }
    bool const sized = m_frameWidth > 0 && m_frameHeight > 0;
    bool const inTree = m_elementLoaded || hasXamlRoot;
    if (m_mounted && sized && inTree) {
      m_coreCreationStarted = true;
      lomatunes::player_log::Write(
          std::string("video-surface core gate open source=") + source);
      CreateCoreAsync();
      return;
    }
    lomatunes::player_log::Write(
        std::string("video-surface core gate waiting source=") + source +
        " mounted=" + (m_mounted ? "1" : "0") +
        " sized=" + (sized ? "1" : "0") +
        " inTree=" + (inTree ? "1" : "0"));
    // Bounded fallback: if the gate never opens (a surface
    // mounted hidden, metrics never arriving), create anyway
    // after 4s rather than parking every flip. Mounted is the
    // normal proof, but a MISSED Mounted event (subscribed
    // after Fabric already mounted the view) must not park the
    // surface forever either: an element that is Loaded / has
    // a XamlRoot at a real frame size is in the tree whatever
    // the missed event said, and that evidence opens the
    // fallback. A surface with neither proof creates nothing;
    // the fallback re-arms a bounded number of times instead
    // of being consumed by its first tick, because Loaded can
    // legitimately arrive after that tick.
    if (!m_coreGateFallbackArmed && m_dispatcher) {
      m_coreGateFallbackArmed = true;
      auto timer = m_dispatcher.CreateTimer();
      timer.Interval(std::chrono::seconds(4));
      timer.IsRepeating(false);
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      // Keep the timer alive until it ticks without a self-capture
      // cycle (timer -> handler -> timer leaked it forever): the
      // holder is cleared inside the tick, breaking the cycle.
      auto holder = std::make_shared<
          winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer>(timer);
      timer.Tick([weak, holder](
                     winrt::Microsoft::UI::Dispatching::
                         DispatcherQueueTimer const&,
                     winrt::Windows::Foundation::IInspectable const&) {
        *holder = nullptr;
        auto self = weak.get();
        if (!self || self->m_tornDown || self->m_coreCreationStarted) {
          return;
        }
        self->m_coreGateFallbackArmed = false;
        bool hasXamlRoot = false;
        try {
          hasXamlRoot =
              self->m_element && self->m_element.XamlRoot() != nullptr;
        } catch (...) {
        }
        bool const inTree = self->m_elementLoaded || hasXamlRoot;
        bool const sized =
            self->m_frameWidth > 0 && self->m_frameHeight > 0;
        if (self->m_mounted || (inTree && sized)) {
          if (!self->m_mounted) {
            lomatunes::player_log::Write(
                "video-surface mounted missed; loaded/sized "
                "evidence opens core gate");
            self->m_mounted = true;
          }
          self->m_coreCreationStarted = true;
          lomatunes::player_log::Write(
              "video-surface core gate fallback create");
          self->CreateCoreAsync();
          return;
        }
        if (++self->m_coreGateFallbackAttempts < 3) {
          self->MaybeCreateCore("fallback-retry");
        }
      });
      timer.Start();
    }
  } catch (...) {
  }
}

bool LomaTunesVideoViewComponentView::ApplyVisibility() {
  // Never gate the WebView2 island by Opacity. Davi 2026-12-29/30:
  // clip loaded, firstFrameReady, reveal acked -- grey screen, no
  // image, twice. A WebView2 video plane that presented its first
  // frames under an opacity-0 ancestor keeps a stale grey
  // composition surface after the flip to 1; arrange/measure
  // invalidation (0.4.104) did not revive it. The element/root stay
  // Opacity 1 and Visible whenever active, so the video plane
  // composites normally from the first frame. What covers the
  // surface before that frame is the JS loading overlay (opaque,
  // removed on the first-frame signal); after it, the only thing
  // above the clip is the HUD on click (Davi's rule). Inactive
  // collapses (nothing to present, engine pauses it anyway) and
  // re-activating revalidates size + repaint below. The root is
  // parented into the island exactly once (Initialize), never
  // reparented on active toggles.
  try {
    if (!m_element || !m_root) return false;
    bool const show = m_active && !m_tornDown;
    auto const visibility = show
        ? winrt::Microsoft::UI::Xaml::Visibility::Visible
        : winrt::Microsoft::UI::Xaml::Visibility::Collapsed;
    m_element.Visibility(visibility);
    m_element.Opacity(1.0);
    m_root.Visibility(visibility);
    m_root.Opacity(1.0);
    if (!show) return true;
    ApplyFrameSize();
    int64_t const elementWidth =
        static_cast<int64_t>(m_element.ActualWidth());
    int64_t const elementHeight =
        static_cast<int64_t>(m_element.ActualHeight());
    int64_t const rootWidth =
        static_cast<int64_t>(m_root.ActualWidth());
    int64_t const rootHeight =
        static_cast<int64_t>(m_root.ActualHeight());
    // Ack a reveal only with a real painted size: opacity
    // readback alone acked a 0-height surface and the engine
    // stopped retrying over grey. Unacked keeps the bounded
    // retry/watchdog path alive until layout delivers size.
    int64_t islandWidth = 0;
    int64_t islandHeight = 0;
    bool hasXamlRoot = false;
    try {
      if (m_island) {
        auto islandSize = m_island.ContentIsland().ActualSize();
        islandWidth = static_cast<int64_t>(islandSize.x);
        islandHeight = static_cast<int64_t>(islandSize.y);
      }
      hasXamlRoot = m_element.XamlRoot() != nullptr;
    } catch (...) {}
    // Paint evidence, not layout alone (Davi 2026-12-30 F11:
    // surfaceVisible:true, grey screen): ack only when the
    // island itself is sized in the tree. The DirectComposition
    // video-overlay plane is disabled at environment creation
    // (see CreateCoreAsync) so Chromium composites the video
    // into the page surface instead of a hardware overlay plane
    // that presented grey on his GPU while audio played.
    bool const sized = elementWidth > 0 && elementHeight > 0 &&
                       rootWidth > 0 && rootHeight > 0 &&
                       islandWidth > 0 && islandHeight > 0 &&
                       hasXamlRoot;
    if (m_revealed) {
      try { m_root.InvalidateArrange(); } catch (...) {}
      try { m_element.InvalidateArrange(); } catch (...) {}
      try { m_root.InvalidateMeasure(); } catch (...) {}
      try { m_element.InvalidateMeasure(); } catch (...) {}
      // Log every reveal apply, acked or not: the 2026-12-30 log
      // had no reveal line at all, which proved nothing either
      // way. Native lines ride to JS in the status nativeLog.
      lomatunes::player_log::Write(
          "video-surface revealed size=" +
          std::to_string(elementWidth) + "x" +
          std::to_string(elementHeight) + " root=" +
          std::to_string(rootWidth) + "x" +
          std::to_string(rootHeight) +
          " frame=" +
          std::to_string(static_cast<int64_t>(m_frameWidth)) + "x" +
          std::to_string(static_cast<int64_t>(m_frameHeight)) +
          " island=" + std::to_string(islandWidth) + "x" +
          std::to_string(islandHeight) +
          " xamlRoot=" + (hasXamlRoot ? "1" : "0") +
          " opacity=1 ack=" + (sized ? "1" : "0") +
          " order=surface<overlay<hud repaint=1");
      return sized;
    }
    return true;
  } catch (...) {
    return false;
  }
}

void LomaTunesVideoViewComponentView::StopCoreTimer() noexcept {
  try {
    if (m_coreTimer) m_coreTimer.Stop();
  } catch (...) {}
  m_coreTimerTick.revoke();
  m_coreTimer = nullptr;
}

void LomaTunesVideoViewComponentView::AttachCreatedCore() {
  StopCoreTimer();
  // Revalidate size at core-ready: if the element is still
  // 0-height with a real frame, pin the frame again before
  // the page loads into a zero surface.
  ApplyFrameSize();
  lomatunes::player_log::Write("video-surface core ready element=" +
      std::to_string(static_cast<int64_t>(m_element.ActualWidth())) + "x" +
      std::to_string(static_cast<int64_t>(m_element.ActualHeight())) +
      " frame=" +
      std::to_string(static_cast<int64_t>(m_frameWidth)) + "x" +
      std::to_string(static_cast<int64_t>(m_frameHeight)));
  winrt::weak_ref<LomaTunesVideoViewComponentView> weakVisible{get_weak()};
  lomatunes::WebVideoEngine::Instance().Attach(
      m_core, m_dispatcher, m_surfaceGeneration,
      [weakVisible](bool visible) {
        if (auto view = weakVisible.get()) {
          view->m_revealed = visible;
          return view->ApplyVisibility();
        }
        return false;
      });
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
                  self->m_surfaceGeneration, "WEBVIEW2_CORE_TIMEOUT",
                  "O componente WebView2 demorou demais para abrir.");
            }
          });
      m_coreTimer.Start();
    }
  } catch (...) {}
  // Contain XAML exceptions from the island: an unhandled
  // exception in the WebView2/XamlIsland subtree must return
  // the clip to audio, not take the window down. Registered
  // once; only island/WebView2-flavoured messages are handled.
  try {
    static bool unhandledRegistered = false;
    if (!unhandledRegistered) {
      if (auto app = winrt::Microsoft::UI::Xaml::Application::Current()) {
        unhandledRegistered = true;
        app.UnhandledException(
            [](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::UI::Xaml::
                   UnhandledExceptionEventArgs const& args) {
              try {
                std::string message =
                    winrt::to_string(args.Message());
                bool const islandRelated =
                    message.find("WebView2") != std::string::npos ||
                    message.find("XamlIsland") != std::string::npos ||
                    message.find("ContentIsland") !=
                        std::string::npos;
                lomatunes::player_log::Write(
                    std::string("xaml unhandled island=") +
                    (islandRelated ? "1" : "0"));
                if (islandRelated) args.Handled(true);
              } catch (...) {
              }
            });
      }
    }
  } catch (...) {
  }
  // Runtime presence + minimum version, distinct from every
  // other environment failure. GetAvailable... throws when no
  // runtime is installed; an old runtime is its own error.
  stage = "runtime-version";
  try {
    auto version = webview2::CoreWebView2Environment::
        GetAvailableBrowserVersionString(L"");
    std::string versionText = winrt::to_string(version);
    lomatunes::player_log::Write("video-surface webview2 version=" +
                                 versionText);
    if (!lomatunes::web_video::VersionAtLeast(versionText, 110, 0)) {
      if (auto self = weak.get(); self && !self->m_tornDown) {
        self->StopCoreTimer();
        lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
            self->m_surfaceGeneration, "WEBVIEW2_RUNTIME_TOO_OLD",
            "O WebView2 instalado e antigo demais para o videoclipe.");
      }
      co_return;
    }
  } catch (winrt::hresult_error const& error) {
    lomatunes::player_log::Write(
        "video-surface webview2 runtime missing hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    if (auto self = weak.get(); self && !self->m_tornDown) {
      self->StopCoreTimer();
      lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
          self->m_surfaceGeneration, "WEBVIEW2_RUNTIME_MISSING",
          "O componente WebView2 nao esta instalado.");
    }
    co_return;
  } catch (...) {
    // Version probe itself unavailable: environment creation
    // below is the real test, with its own distinct errors.
  }
  // Two attempts: the per-identity folder, then a per-process
  // folder when another instance holds the first (single-
  // instance contention must not kill the clip for the session).
  for (int attempt = 0; attempt < 2; ++attempt) {
    try {
      stage = "user-data-folder";
      std::wstring folder = VideoUserDataFolder();
      if (folder.empty()) {
        throw winrt::hresult_error(E_FAIL, L"no folder");
      }
      if (attempt == 1) {
        folder += L"-" + std::to_wstring(GetCurrentProcessId());
      }
      std::error_code ignored;
      std::filesystem::create_directories(folder, ignored);
      if (ignored) {
        throw winrt::hresult_error(E_FAIL, L"folder create failed");
      }
      stage = "environment";
      auto options = webview2::CoreWebView2EnvironmentOptions{};
      options.AdditionalBrowserArguments(winrt::hstring(
          L"--autoplay-policy=no-user-gesture-required "
          L"--disable-direct-composition-video-overlays"));
      auto environment =
          co_await webview2::CoreWebView2Environment::CreateWithOptionsAsync(
              L"", winrt::hstring(folder), options);
      auto self = weak.get();
      if (!self || self->m_tornDown || !self->m_element) co_return;
      if (!lomatunes::WebVideoEngine::Instance().IsSurfaceCurrent(
              self->m_surfaceGeneration)) {
        lomatunes::player_log::Write(
            "video-surface core stale generation abandoned");
        co_return;
      }
      self->m_environment = environment;
      stage = "ensure-core";
      co_await self->m_element.EnsureCoreWebView2Async(environment);
      self = weak.get();
      if (!self || self->m_tornDown || !self->m_element) co_return;
      self->m_core = self->m_element.CoreWebView2();
      if (!self->m_core) throw winrt::hresult_error(E_FAIL, L"no core");
      self->AttachCreatedCore();
      co_return;
    } catch (winrt::hresult_error const& error) {
      lomatunes::player_log::Write(
          std::string("video-surface core failed stage=") + stage +
          " attempt=" + std::to_string(attempt) +
          " hr=" + std::to_string(static_cast<int64_t>(error.code())));
      auto self = weak.get();
      if (!self || self->m_tornDown) co_return;
      if (std::string(stage) == "ensure-core" && self->m_element) {
        // EnsureCore threw but a core exists anyway (created
        // with this environment before the failure surfaced):
        // attach it. Retrying EnsureCore against a second
        // environment can never switch an element that already
        // has a core, so that path only failed twice.
        try {
          self->m_core = self->m_element.CoreWebView2();
        } catch (...) {
          self->m_core = nullptr;
        }
        if (self->m_core) {
          lomatunes::player_log::Write(
              "video-surface ensure-core failed but core exists; "
              "attaching");
          self->AttachCreatedCore();
          co_return;
        }
      }
      if (attempt == 0 &&
          (std::string(stage) == "user-data-folder" ||
           std::string(stage) == "environment" ||
           std::string(stage) == "ensure-core")) {
        // Per-process folder retry. ensure-core belongs here
        // too: user-data-folder contention (another instance
        // holding the profile) surfaces at EnsureCore at least
        // as often as at environment creation, and excluding it
        // killed the clip for the session on exactly the
        // contention the retry exists for.
        continue;
      }
      self->StopCoreTimer();
      bool const folderStage =
          std::string(stage) == "user-data-folder";
      lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
          self->m_surfaceGeneration,
          folderStage ? "WEBVIEW2_PROFILE_FOLDER_FAILED"
                      : "WEBVIEW2_RUNTIME_MISSING",
          folderStage
              ? "A pasta de dados do videoclipe nao abriu."
              : "O componente WebView2 nao abriu o videoclipe.");
      co_return;
    } catch (...) {
      lomatunes::player_log::Write(
          std::string("video-surface core failed stage=") + stage +
          " unknown");
      if (auto self = weak.get(); self && !self->m_tornDown) {
        self->StopCoreTimer();
        lomatunes::WebVideoEngine::Instance().MarkCoreFailed(
            self->m_surfaceGeneration);
      }
      co_return;
    }
  }
}

void LomaTunesVideoViewComponentView::Teardown() noexcept {
  if (m_tornDown) return;
  // Marshal to the UI STA: XAML teardown off-apartment threw,
  // was swallowed, and left an orphaned island alive. If the
  // dispatch itself fails, still detach the engine (thread-
  // safe, settles the load) and log; never touch XAML here.
  try {
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      bool enqueued = false;
      try {
        enqueued = m_dispatcher.TryEnqueue([weak] {
          if (auto self = weak.get()) self->TeardownOnUi();
        });
      } catch (...) {
      }
      if (!enqueued) {
        m_tornDown = true;
        lomatunes::player_log::Write(
            "video-surface teardown dispatch failed");
        try {
          if (m_core) {
            if (!lomatunes::WebVideoEngine::Instance().Detach(m_core)) {
              lomatunes::WebVideoEngine::Instance().SurfaceTornDown(
                  m_surfaceGeneration);
            }
          } else {
            lomatunes::WebVideoEngine::Instance().SurfaceTornDown(
                m_surfaceGeneration);
          }
        } catch (...) {
        }
      }
      return;
    }
  } catch (...) {
  }
  TeardownOnUi();
}

void LomaTunesVideoViewComponentView::TeardownOnUi() noexcept {
  if (m_tornDown) return;
  m_tornDown = true;
  // Order matters and every step is isolated (one throwing step
  // must not skip the rest): stop the watchdog and event
  // subscriptions, hide, detach the engine (settles/notifies a
  // waiting Load, stops the clip), disconnect+close the island,
  // then close the element and drop references.
  StopCoreTimer();
  try { m_destroying.revoke(); } catch (...) {}
  try { m_mountedRevoker.revoke(); } catch (...) {}
  try { m_unmountedRevoker.revoke(); } catch (...) {}
  try { m_layoutMetricsChanged.revoke(); } catch (...) {}
  try { m_loaded.revoke(); } catch (...) {}
  try { m_elementSizeChanged.revoke(); } catch (...) {}
  ApplyVisibility();  // opacity 0 (m_tornDown)
  try {
    if (m_core) {
      if (!lomatunes::WebVideoEngine::Instance().Detach(m_core)) {
        lomatunes::WebVideoEngine::Instance().SurfaceTornDown(
            m_surfaceGeneration);
      }
    } else {
      lomatunes::WebVideoEngine::Instance().SurfaceTornDown(
          m_surfaceGeneration);
    }
  } catch (...) {}
  // Explicit Fabric disconnect: RNW 0.85.4's
  // ContentIslandComponentView exposes Connect + ChildSiteLink
  // only (no Disconnect in its IDL, verified in node_modules).
  // ChildSiteLink.Close() is the WinAppSDK disconnect; it is
  // also implicit when the connected island closes below, but
  // closing it first removes the site from the Fabric tree
  // before the island content is torn down.
  try {
    if (auto componentView = m_componentView.get()) {
      if (auto link = componentView.ChildSiteLink()) {
        link.Close();
        lomatunes::player_log::Write(
            "video-surface child site link closed");
      }
    }
  } catch (...) {
  }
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
    // Never pin explicit Width/Height: the ChildSiteLink owns
    // the island size; a pinned size that disagrees with the
    // island's ActualSize left the WebView2 surface unpainted
    // (grey) at a layout size that acked. Stretch fills the
    // island in window and F11 alike.
    double const width = std::numeric_limits<double>::quiet_NaN();
    double const height = std::numeric_limits<double>::quiet_NaN();
    if (m_root) {
      m_root.Width(width);
      m_root.Height(height);
    }
    if (m_element) {
      m_element.Width(width);
      m_element.Height(height);
    }
    // Scale-only changes (same DIP, new DPI) otherwise no-op:
    // force re-measure/re-raster at the new scale.
    try { if (m_root) m_root.InvalidateMeasure(); } catch (...) {}
    try { if (m_element) m_element.InvalidateMeasure(); } catch (...) {}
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
    double const scale = newLayoutMetrics.PointScaleFactor;
    if (!std::isfinite(width) || !std::isfinite(height) ||
        !std::isfinite(scale) || scale <= 0 || scale > 8) {
      lomatunes::player_log::Write(
          "video-surface frame invalid dropped");
      return;
    }
    // Raw frame first, before any early return: 0x0 / 1366x0
    // frames are exactly the evidence that distinguishes "layout
    // never arrived" from "layout arrived with height 0".
    // Deduped by value+source so resize ticks do not flood.
    std::string const rawLog =
        std::string("video-surface frame raw source=") + source +
        " dip=" + std::to_string(static_cast<int64_t>(width)) + "x" +
        std::to_string(static_cast<int64_t>(height)) + " scale=" +
        std::to_string(
            static_cast<int64_t>(scale * 100));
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
                         scale != m_frameScale;
    m_frameWidth = width;
    m_frameHeight = height;
    m_frameScale = scale;
    if (!changed) return;
    ApplyFrameSize();
    if (width > 0 && height > 0) MaybeCreateCore("layout");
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
              static_cast<int64_t>(scale * 100)) +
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
  try {
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      auto metrics = newLayoutMetrics;
      m_dispatcher.TryEnqueue([weak, metrics] {
        if (auto self = weak.get()) {
          self->ApplyLayoutMetrics(metrics, "codegen");
        }
      });
      return;
    }
  } catch (...) {
  }
  ApplyLayoutMetrics(newLayoutMetrics, "codegen");
}

void LomaTunesVideoViewComponentView::ApplyProps() {
  auto props = Props();
  bool const active = !props || props->active;
  bool const changed = active != m_active;
  m_active = active;
  ApplyVisibility();  // no reparenting on active toggles (see above)
  if (changed) {
    lomatunes::player_log::Write(
        std::string("video-surface active=") + (m_active ? "1" : "0"));
  }
  // Always revalidate, not only on a local change: a fresh
  // surface whose props match its defaults (active=true) never
  // called this, so a previous surface's suspension stayed in
  // force over the new surface (paused/hidden, watchdog muted).
  lomatunes::WebVideoEngine::Instance().SetSurfaceActive(
      m_active, m_surfaceGeneration);
  auto mode = props && props->resizeMode ? *props->resizeMode : "contain";
  lomatunes::WebVideoEngine::Instance().SetResizeMode(
      mode, m_surfaceGeneration);
}

void LomaTunesVideoViewComponentView::UpdateProps(
    winrt::Microsoft::ReactNative::ComponentView const& view,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& newProps,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& oldProps) noexcept {
  try {
    BaseLomaTunesVideoView::UpdateProps(view, newProps, oldProps);
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      m_dispatcher.TryEnqueue([weak] {
        if (auto self = weak.get()) {
          try { self->ApplyProps(); } catch (...) {}
        }
      });
      return;
    }
    ApplyProps();
  } catch (...) {
  }
}
#endif

}  // namespace winrt::LomaTunesWindows::implementation
