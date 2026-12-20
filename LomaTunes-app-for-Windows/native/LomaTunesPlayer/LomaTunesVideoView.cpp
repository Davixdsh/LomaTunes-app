#include "pch.h"
#include "LomaTunesVideoView.h"
#include "PlayerEngine.h"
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
    // owns the XamlIsland). Capture its dispatcher so MediaPlayer
    // events arriving on media threads can marshal attach back here.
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
    m_element = winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement{};
    m_element.AreTransportControlsEnabled(false);
    m_element.AutoPlay(false);
    // The HUD and its touch handling are RN siblings above this surface;
    // the element itself must never swallow pointer input.
    m_element.IsHitTestVisible(false);
    m_element.Background(winrt::Microsoft::UI::Xaml::Media::SolidColorBrush{
        winrt::Windows::UI::Colors::Black()});
    // Fill the island frame exactly and never show the default gray
    // poster placeholder over the clip.
    m_element.HorizontalAlignment(
        winrt::Microsoft::UI::Xaml::HorizontalAlignment::Stretch);
    m_element.VerticalAlignment(
        winrt::Microsoft::UI::Xaml::VerticalAlignment::Stretch);
    try { m_element.PosterSource(nullptr); } catch (...) {}
    // Root panel, not the bare element, as island content: a
    // MediaPlayerElement with no opened media/poster measures with
    // height 0 (Davi 0.5.1: element loaded 1366x0, attach natural
    // 0x0), and as island root nothing forced it to the frame size.
    // The Grid fills the island, the element stretches in its cell,
    // and ApplyFrameSize pins both to the Fabric frame in DIP.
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
    // Same MediaPlayer instance the TurboModule drives: one player for
    // audio and clip is what preserves queue and position on switching.
    AttachPlayer(true);
    ApplyProps();
    // The island content loads after Connect; an element that attached
    // before it was in the visual tree can stay on the gray placeholder
    // while the clip plays underneath. Re-attach + force a frame once
    // actually loaded.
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
            self->AttachPlayer(true);
          }
        });

    // The element attaches before the source opens (same mount starts
    // the load): Loaded fires with duration 0, so no frame is forced
    // and the gray placeholder can stay over a playing MP4. Re-attach
    // and force the frame when the media actually opens / its video
    // size becomes known.
    try {
      auto player = lomatunes::PlayerEngine::Instance().Player();
      winrt::weak_ref<LomaTunesVideoViewComponentView> weakOpened{get_weak()};
      // Both events fire on MediaPlayer threads: never touch the
      // element here. QueueAttachPlayer marshals (coalesced) to the
      // UI dispatcher captured above.
      m_opened = player.MediaOpened(
          winrt::auto_revoke,
          [weakOpened](winrt::Windows::Media::Playback::MediaPlayer const&,
                       winrt::Windows::Foundation::IInspectable const&) {
            if (auto self = weakOpened.get()) self->QueueAttachPlayer(true);
          });
      m_sizeChanged = player.PlaybackSession().NaturalVideoSizeChanged(
          winrt::auto_revoke,
          [weakOpened](
              winrt::Windows::Media::Playback::MediaPlaybackSession const&,
              winrt::Windows::Foundation::IInspectable const&) {
            if (auto self = weakOpened.get()) self->QueueAttachPlayer();
          });
    } catch (winrt::hresult_error const& error) {
      lomatunes::player_log::Write(
          "video-surface opened-handler failed hr=" +
          std::to_string(static_cast<int64_t>(error.code())));
    } catch (...) {
      lomatunes::player_log::Write("video-surface opened-handler failed unknown");
    }
    // Layout frame can arrive after Loaded with ActualWidth/Height
    // still 0: re-attach when the element really gets its size.
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakSize{get_weak()};
    m_elementSizeChanged = m_element.SizeChanged(
        winrt::auto_revoke,
        [weakSize](winrt::Windows::Foundation::IInspectable const&,
                   winrt::Microsoft::UI::Xaml::SizeChangedEventArgs const& args) {
          if (auto self = weakSize.get()) {
            if (args.NewSize().Width > 0 && args.NewSize().Height > 0) {
              // Real size arrived (possibly after MediaOpened while
              // height was still 0): attach, and allow the single
              // gated force-frame for this natural size. The gate
              // in AttachPlayer makes resize ticks seek-free.
              self->AttachPlayer(true);
            }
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

void LomaTunesVideoViewComponentView::QueueAttachPlayer(bool resetForce) {
  // Set before the coalesce check: even if this event is folded
  // into an already-queued attach, that attach (or the next one)
  // consumes the reset in AttachPlayer.
  if (resetForce) m_resetForcePending = true;
  // Coalesce: MediaOpened + NaturalVideoSizeChanged usually arrive
  // together; one queued attach reads the then-current state.
  if (m_attachQueued.exchange(true)) return;
  auto dispatcher = m_dispatcher;
  if (!dispatcher) {
    m_attachQueued = false;
    lomatunes::player_log::Write(
        "video-surface attach marshal failed no-dispatcher thread=" +
        std::to_string(GetCurrentThreadId()));
    return;
  }
  winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
  bool queued = false;
  try {
    queued = dispatcher.TryEnqueue([weak] {
      if (auto self = weak.get()) {
        // Clear before attaching so an event raised during attach
        // can queue one more pass instead of being dropped.
        self->m_attachQueued = false;
        self->AttachPlayer(true);
      }
    });
  } catch (...) {
    queued = false;
  }
  if (!queued) {
    m_attachQueued = false;
    lomatunes::player_log::Write(
        "video-surface attach marshal failed enqueue thread=" +
        std::to_string(GetCurrentThreadId()));
  }
}

void LomaTunesVideoViewComponentView::Teardown() noexcept {
  m_attachQueued = false;
  m_hasAttachLog = false;
  m_forcedNaturalWidth = 0;
  m_forcedNaturalHeight = 0;
  try {
    m_destroying.revoke();
    m_layoutMetricsChanged.revoke();
    m_loaded.revoke();
    m_elementSizeChanged.revoke();
    m_opened.revoke();
    m_sizeChanged.revoke();
    if (m_root) m_root.Visibility(winrt::Microsoft::UI::Xaml::Visibility::Collapsed);
    if (m_element) {
      m_element.Visibility(winrt::Microsoft::UI::Xaml::Visibility::Collapsed);
      m_element.SetMediaPlayer(nullptr);
      m_element = nullptr;
    }
    if (m_root) {
      m_root.Children().Clear();
      m_root = nullptr;
    }
    if (m_island) {
      m_island.Content(nullptr);
      m_island.Close();
      m_island = nullptr;
    }
  } catch (...) {
    m_element = nullptr;
    m_root = nullptr;
    m_island = nullptr;
  }
  // m_dispatcher intentionally kept: an in-flight media-thread
  // handler may be copying it in QueueAttachPlayer right now, and
  // a queued attach after teardown no-ops on the null element.
}

void LomaTunesVideoViewComponentView::AttachPlayer(bool forceFrame) {
  if (!m_element) return;
  if (m_resetForcePending.exchange(false)) {
    m_forcedNaturalWidth = 0;
    m_forcedNaturalHeight = 0;
  }
  // Reattach if the element lost the engine player (teardown of a
  // previous flip, island recreation): a detached element paints a
  // gray placeholder while the clip plays underneath it.
  try {
    auto player = lomatunes::PlayerEngine::Instance().Player();
    auto current = m_element.MediaPlayer();
    bool attached = current &&
        winrt::get_abi(current.as<winrt::Windows::Foundation::IUnknown>()) ==
            winrt::get_abi(player.as<winrt::Windows::Foundation::IUnknown>());
    if (!attached) {
      try { m_element.PosterSource(nullptr); } catch (...) {}
      m_element.SetMediaPlayer(player);
      forceFrame = true;
      // A fresh attach may force one frame for the current natural
      // size even if a previous element instance already did.
      m_forcedNaturalWidth = 0;
      m_forcedNaturalHeight = 0;
    }
    auto session0 = player.PlaybackSession();
    int64_t naturalWidth =
        static_cast<int64_t>(session0.NaturalVideoWidth());
    int64_t naturalHeight =
        static_cast<int64_t>(session0.NaturalVideoHeight());
    int64_t elementWidth = static_cast<int64_t>(m_element.ActualWidth());
    int64_t elementHeight = static_cast<int64_t>(m_element.ActualHeight());
    if (naturalWidth == 0 || naturalHeight == 0) {
      // Audio (or not-yet-open) source: the next clip, even at the
      // same natural size, is a new generation and may force again.
      m_forcedNaturalWidth = 0;
      m_forcedNaturalHeight = 0;
    }
    // Log only on change: ApplyProps/SizeChanged call this often
    // and identical lines flooded the ring, evicting real stages.
    if (!m_hasAttachLog || attached != m_lastAttached ||
        naturalWidth != m_lastNaturalWidth ||
        naturalHeight != m_lastNaturalHeight ||
        elementWidth != m_lastElementWidth ||
        elementHeight != m_lastElementHeight) {
      m_hasAttachLog = true;
      m_lastAttached = attached;
      m_lastNaturalWidth = naturalWidth;
      m_lastNaturalHeight = naturalHeight;
      m_lastElementWidth = elementWidth;
      m_lastElementHeight = elementHeight;
      lomatunes::player_log::Write(
          "video-surface attach attached=" + std::to_string(attached ? 1 : 0) +
          " natural=" + std::to_string(naturalWidth) + "x" +
          std::to_string(naturalHeight) +
          " durationMs=" +
          std::to_string(static_cast<int64_t>(
              std::chrono::duration_cast<std::chrono::milliseconds>(
                  session0.NaturalDuration())
                  .count())) +
          " element=" + std::to_string(elementWidth) + "x" +
          std::to_string(elementHeight) +
          " thread=" + std::to_string(GetCurrentThreadId()));
    }
    // Force-frame at most once per natural size (per attach/audio
    // reset above): repeated seeks-to-self hiccup playback and can
    // re-trigger the very events that queued this attach.
    if (forceFrame && naturalWidth > 0 && naturalHeight > 0 &&
        elementWidth > 0 && elementHeight > 0 &&
        (naturalWidth != m_forcedNaturalWidth ||
         naturalHeight != m_forcedNaturalHeight)) {
      // Attaching a MediaPlayerElement to an already-playing HLS/DVR
      // source does not reliably present the current frame: the
      // surface can freeze on the gray placeholder with audio running.
      // A seek to the current position forces the first frame out
      // without moving playback (same position, same queue).
      auto session = player.PlaybackSession();
      auto duration = session.NaturalDuration();
      auto position = session.Position();
      // Only force a frame for a real video source: at flip mount
      // the engine still holds audio, and seeking it to itself can
      // hiccup (or finish near the end).
      if (session.NaturalVideoWidth() > 0 && duration.count() > 0 &&
          position.count() >= 0 && position < duration) {
        // No seek-to-self: on a failing HLS/GPU path it added
        // decoder/DWM stress during the 0.5.6 shell collapse.
        (void)position;
        m_forcedNaturalWidth = naturalWidth;
        m_forcedNaturalHeight = naturalHeight;
      }
    }
  } catch (winrt::hresult_error const& error) {
    lomatunes::player_log::Write(
        "video-surface attach failed hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
  } catch (...) {
    lomatunes::player_log::Write("video-surface attach failed unknown");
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
    // Stretch alignment remains as fallback; attach log shows the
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
    AttachPlayer(false);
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
  AttachPlayer(false);
  auto props = Props();
  bool active = !props || props->active;
  auto visibility = active
      ? winrt::Microsoft::UI::Xaml::Visibility::Visible
      : winrt::Microsoft::UI::Xaml::Visibility::Collapsed;
  m_element.Visibility(visibility);
  if (m_root) m_root.Visibility(visibility);
  auto mode = props && props->resizeMode ? *props->resizeMode : "contain";
  m_element.Stretch(
      mode == "cover"
          ? winrt::Microsoft::UI::Xaml::Media::Stretch::UniformToFill
          : mode == "stretch"
                ? winrt::Microsoft::UI::Xaml::Media::Stretch::Fill
                : winrt::Microsoft::UI::Xaml::Media::Stretch::Uniform);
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
