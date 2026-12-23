#include "pch.h"
#include "AppIdentity.h"
#include "LomaTunesVideoView.h"
#include "PlayerEngine.h"
#include "WebVideoEngine.h"
#include "PlayerLog.h"

#include <chrono>

#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Xaml.Markup.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Microsoft.UI.Xaml.XamlTypeInfo.h>
#include <winrt/Windows.UI.Xaml.Interop.h>
#include <winrt/Windows.UI.h>

namespace winrt::LomaTunesWindows::implementation {

namespace {
// The app is a ReactNativeWin32App and never creates a
// Microsoft.UI.Xaml.Application (the same root cause that crashed
// the web-login window in 0.4.2). Microsoft's XAML-islands hosting
// recipe for a Win32 host, in order: STA + dispatcher queue (RNW's
// composition thread provides both), an Application that supplies
// XAML metadata (IXamlMetadataProvider delegating to
// XamlControlsXamlMetaDataProvider) with XamlControlsResources
// merged, then WindowsXamlManager::InitializeForCurrentThread()
// before any UIElement/island is created.
//
// Davi's 0.5.1 log proved the previous order wrong: the manager was
// initialized FIRST (which materializes a bare Application with no
// metadata provider -- "xaml application existing"), and merging
// XamlControlsResources into that bare Application failed with
// E_FAIL (-2147467259), leaving built-in controls without their
// theme/template resources. Create our provider Application first,
// initialize the manager second, merge third, and log each stage
// (including whether an existing Application carries a provider)
// so one log line distinguishes the causes.
struct VideoXamlApplication
    : winrt::Microsoft::UI::Xaml::ApplicationT<
          VideoXamlApplication,
          winrt::Microsoft::UI::Xaml::Markup::IXamlMetadataProvider> {
  winrt::Microsoft::UI::Xaml::Markup::IXamlType GetXamlType(
      winrt::Windows::UI::Xaml::Interop::TypeName const& type) {
    return m_provider.GetXamlType(type);
  }
  winrt::Microsoft::UI::Xaml::Markup::IXamlType GetXamlType(
      winrt::hstring const& fullName) {
    return m_provider.GetXamlType(fullName);
  }
  winrt::com_array<winrt::Microsoft::UI::Xaml::Markup::XmlnsDefinition>
  GetXmlnsDefinitions() {
    return m_provider.GetXmlnsDefinitions();
  }

 private:
  winrt::Microsoft::UI::Xaml::XamlTypeInfo::
      XamlControlsXamlMetaDataProvider m_provider;
};

// Merge XamlControlsResources once; stage-tagged so a failure says
// whether construction or Append threw. Returns true when merged
// (or already present). Bounded retry: if the first attempt runs
// before the XAML core/island is up, the element Loaded handler
// retries exactly once -- never a loop.
bool g_controlsResourcesMerged = false;
int g_controlsResourcesAttempts = 0;
bool MergeControlsResources(
    winrt::Microsoft::UI::Xaml::Application const& application) {
  if (g_controlsResourcesMerged || !application) return g_controlsResourcesMerged;
  if (g_controlsResourcesAttempts >= 2) return false;
  ++g_controlsResourcesAttempts;
  const char* stage = "inspect";
  try {
    auto dictionaries = application.Resources().MergedDictionaries();
    for (auto const& dictionary : dictionaries) {
      if (dictionary.try_as<winrt::Microsoft::UI::Xaml::Controls::
                                XamlControlsResources>()) {
        g_controlsResourcesMerged = true;
        lomatunes::player_log::Write(
            "video-surface xaml controls resources existing count=" +
            std::to_string(static_cast<int64_t>(dictionaries.Size())));
        return true;
      }
    }
    stage = "construct";
    auto resources =
        winrt::Microsoft::UI::Xaml::Controls::XamlControlsResources{};
    stage = "append";
    dictionaries.Append(resources);
    g_controlsResourcesMerged = true;
    lomatunes::player_log::Write(
        "video-surface xaml controls resources merged attempt=" +
        std::to_string(g_controlsResourcesAttempts) +
        " count=" + std::to_string(static_cast<int64_t>(dictionaries.Size())));
    return true;
  } catch (winrt::hresult_error const& error) {
    lomatunes::player_log::Write(
        std::string("video-surface xaml controls resources failed stage=") +
        stage + " attempt=" +
        std::to_string(g_controlsResourcesAttempts) + " hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    return false;
  } catch (...) {
    lomatunes::player_log::Write(
        std::string("video-surface xaml controls resources failed stage=") +
        stage + " attempt=" +
        std::to_string(g_controlsResourcesAttempts) + " unknown");
    return false;
  }
}

winrt::Microsoft::UI::Xaml::Application EnsureXamlApplication() {
  static winrt::Microsoft::UI::Xaml::Application app = [] {
    winrt::Microsoft::UI::Xaml::Application application{nullptr};
    try {
      application = winrt::Microsoft::UI::Xaml::Application::Current();
    } catch (...) {}
    if (application) {
      bool const hasProvider =
          application.try_as<winrt::Microsoft::UI::Xaml::Markup::
                                 IXamlMetadataProvider>() != nullptr;
      lomatunes::player_log::Write(
          std::string("video-surface xaml application existing provider=") +
          (hasProvider ? "1" : "0"));
    } else {
      try {
        application = winrt::make<VideoXamlApplication>();
        lomatunes::player_log::Write(
            "video-surface xaml application created provider=1");
      } catch (winrt::hresult_error const& error) {
        lomatunes::player_log::Write(
            "video-surface xaml application create failed hr=" +
            std::to_string(static_cast<int64_t>(error.code())));
      } catch (...) {
        lomatunes::player_log::Write(
            "video-surface xaml application create failed unknown");
      }
    }
    return application;
  }();
  // Manager after the Application, per the hosting recipe; kept
  // alive for the process. InitializeForCurrentThread returns the
  // same instance on repeat calls (Windows App SDK 1.5+).
  static winrt::Microsoft::UI::Xaml::Hosting::WindowsXamlManager manager =
      [] {
        try {
          auto initialized = winrt::Microsoft::UI::Xaml::Hosting::
              WindowsXamlManager::InitializeForCurrentThread();
          lomatunes::player_log::Write(
              "video-surface xaml manager initialized");
          return initialized;
        } catch (winrt::hresult_error const& error) {
          lomatunes::player_log::Write(
              "video-surface xaml manager failed hr=" +
              std::to_string(static_cast<int64_t>(error.code())));
          return winrt::Microsoft::UI::Xaml::Hosting::WindowsXamlManager{
              nullptr};
        } catch (...) {
          lomatunes::player_log::Write(
              "video-surface xaml manager failed unknown");
          return winrt::Microsoft::UI::Xaml::Hosting::WindowsXamlManager{
              nullptr};
        }
      }();
  (void)manager;
  MergeControlsResources(app);
  return app;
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
    EnsureXamlApplication();
    // Isolated clip profile: dedicated user-data folder (never the
    // web-session login profile) and autoplay without a gesture,
    // set before the control creates its environment. The runtime
    // itself is guaranteed by the installer, as for the login.
    try {
      wchar_t localAppData[MAX_PATH]{};
      if (GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH)) {
        std::wstring folder = std::wstring(localAppData) +
                              L"\\" + lomatunes_identity::DataFolderName() + L"\\webview2-video";
        SetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", folder.c_str());
      }
      SetEnvironmentVariableW(
          L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
          L"--autoplay-policy=no-user-gesture-required");
    } catch (...) {}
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
    // Hand the control to the clip engine; it creates the core,
    // loads the local page and executes any pending flip load.
    lomatunes::WebVideoEngine::Instance().Attach(m_element, m_dispatcher);
    // Log the real element/root/island/frame sizes once loaded:
    // the evidence that distinguishes layout-never-arrived from
    // a clip that loaded but did not paint.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakLoaded{get_weak()};
    m_loaded = m_element.Loaded(
        winrt::auto_revoke,
        [weakLoaded](winrt::Windows::Foundation::IInspectable const&,
                     winrt::Microsoft::UI::Xaml::RoutedEventArgs const&) {
          if (auto self = weakLoaded.get()) {
            // One bounded retry of the controls-resources merge now
            // that the island/XAML core is demonstrably up (no-op
            // once merged; capped at two attempts in total).
            EnsureXamlApplication();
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
    m_island.Content(m_root);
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
  } catch (winrt::hresult_error const& error) {
    // Audio must keep working even if the island cannot be created; the
    // log line is the evidence instead of a silent grey screen.
    lomatunes::player_log::Write(
        "video-surface island failed hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    Teardown();
  } catch (...) {
    lomatunes::player_log::Write("video-surface island failed unknown");
    Teardown();
  }
}

void LomaTunesVideoViewComponentView::Teardown() noexcept {
  try {
    m_destroying.revoke();
    m_layoutMetricsChanged.revoke();
    m_loaded.revoke();
    m_elementSizeChanged.revoke();
    if (m_element) {
      // Stop the clip and release its Chromium processes with the
      // surface; audio (MediaPlayer) is untouched.
      lomatunes::WebVideoEngine::Instance().Detach(m_element);
      m_element.Visibility(winrt::Microsoft::UI::Xaml::Visibility::Collapsed);
      try { m_element.Close(); } catch (...) {}
      m_element = nullptr;
    }
    if (m_root) {
      m_root.Visibility(winrt::Microsoft::UI::Xaml::Visibility::Collapsed);
      m_root.Children().Clear();
      m_root = nullptr;
    }
    if (m_island) {
      lomatunes::player_log::Write("video-surface teardown");
      m_island.Content(nullptr);
      m_island.Close();
      m_island = nullptr;
    }
  } catch (...) {
    m_element = nullptr;
    m_root = nullptr;
    m_island = nullptr;
  }
}

void LomaTunesVideoViewComponentView::ApplyFrameSize() {
  // Width and height independently: a 1366x0 frame (Davi 0.5.3)
  // must still pin the width, and a later height-only update must
  // pin the height, instead of the pair being dropped together.
  try {
    if (m_root) {
      if (m_frameWidth > 0) m_root.Width(m_frameWidth);
      if (m_frameHeight > 0) m_root.Height(m_frameHeight);
    }
    if (m_element) {
      if (m_frameWidth > 0) m_element.Width(m_frameWidth);
      if (m_frameHeight > 0) m_element.Height(m_frameHeight);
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
    bool changed = false;
    if (width > 0 && (m_frameWidth <= 0 || width - m_frameWidth > 1 || m_frameWidth - width > 1)) {
      m_frameWidth = width;
      changed = true;
    }
    if (height > 0 && (m_frameHeight <= 0 || height - m_frameHeight > 1 || m_frameHeight - height > 1)) {
      m_frameHeight = height;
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
  if (!m_element) return;
  auto props = Props();
  bool active = !props || props->active;
  auto visibility = active
      ? winrt::Microsoft::UI::Xaml::Visibility::Visible
      : winrt::Microsoft::UI::Xaml::Visibility::Collapsed;
  m_element.Visibility(visibility);
  if (m_root) m_root.Visibility(visibility);
  // Davi 0.5.9: collapsed element+root still left a grey island
  // painting over the restored audio player. Visibility alone is
  // not trusted: inactive also detaches the island content (and
  // active reattaches it), so nothing of this surface can paint.
  try {
    if (m_island) {
      if (active) m_island.Content(m_root);
      else m_island.Content(nullptr);
    }
  } catch (...) {
  }
  lomatunes::player_log::Write(
      std::string("video-surface active=") + (active ? "1" : "0"));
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
