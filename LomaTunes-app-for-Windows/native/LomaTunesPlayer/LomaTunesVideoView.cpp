#include "pch.h"
#include "LomaTunesVideoView.h"
#include "PlayerEngine.h"
#include "PlayerLog.h"

#include <chrono>

#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Windows.UI.h>

namespace winrt::LomaTunesWindows::implementation {

namespace {
// The app is a ReactNativeWin32App and never creates a
// Microsoft.UI.Xaml.Application (the same root cause that crashed
// the web-login window in 0.4.2). A XamlIsland/MediaPlayerElement
// created without an Application object can fail to initialize its
// rendering tree and stay on the gray placeholder while the clip's
// audio plays. Create the Application once, keep it alive for the
// process, and log the stage so a grey screen is diagnosable.
winrt::Microsoft::UI::Xaml::Application EnsureXamlApplication() {
  // Microsoft's XAML-islands hosting recipe for a Win32 host: STA +
  // dispatcher queue (RNW's composition thread provides both), an
  // Application, and WindowsXamlManager initialized on this thread
  // BEFORE any UIElement is created. The 0.4.4 fix created only the
  // bare Application: with no XamlControlsResources merged into its
  // Resources, built-in controls have no theme/template resources --
  // MediaPlayerElement then stays on its grey placeholder while the
  // clip's audio plays (Davi's 0.4.4 retest, item still NO). Merge
  // the control resources and initialize the manager here, once,
  // keeping both alive for the process.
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
  static winrt::Microsoft::UI::Xaml::Application app = [] {
    winrt::Microsoft::UI::Xaml::Application application{nullptr};
    try {
      application = winrt::Microsoft::UI::Xaml::Application::Current();
    } catch (...) {}
    if (application) {
      lomatunes::player_log::Write("video-surface xaml application existing");
    } else {
      application = winrt::Microsoft::UI::Xaml::Application{};
      lomatunes::player_log::Write("video-surface xaml application created");
    }
    try {
      auto dictionaries = application.Resources().MergedDictionaries();
      bool hasControlsResources = false;
      for (auto const& dictionary : dictionaries) {
        if (dictionary.try_as<winrt::Microsoft::UI::Xaml::Controls::
                                  XamlControlsResources>()) {
          hasControlsResources = true;
        }
      }
      if (!hasControlsResources) {
        dictionaries.Append(
            winrt::Microsoft::UI::Xaml::Controls::XamlControlsResources{});
        lomatunes::player_log::Write(
            "video-surface xaml controls resources merged");
      } else {
        lomatunes::player_log::Write(
            "video-surface xaml controls resources existing count=" +
            std::to_string(static_cast<int64_t>(dictionaries.Size())));
      }
    } catch (winrt::hresult_error const& error) {
      lomatunes::player_log::Write(
          "video-surface xaml controls resources failed hr=" +
          std::to_string(static_cast<int64_t>(error.code())));
    } catch (...) {
      lomatunes::player_log::Write(
          "video-surface xaml controls resources failed unknown");
    }
    return application;
  }();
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
            lomatunes::player_log::Write(
                "video-surface element loaded size=" +
                std::to_string(
                    static_cast<int64_t>(self->m_element.ActualWidth())) +
                "x" +
                std::to_string(
                    static_cast<int64_t>(self->m_element.ActualHeight())));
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
      m_opened = player.MediaOpened(
          winrt::auto_revoke,
          [weakOpened](winrt::Windows::Media::Playback::MediaPlayer const&,
                       winrt::Windows::Foundation::IInspectable const&) {
            if (auto self = weakOpened.get()) self->AttachPlayer(true);
          });
      m_sizeChanged = player.PlaybackSession().NaturalVideoSizeChanged(
          winrt::auto_revoke,
          [weakOpened](
              winrt::Windows::Media::Playback::MediaPlaybackSession const&,
              winrt::Windows::Foundation::IInspectable const&) {
            if (auto self = weakOpened.get()) self->AttachPlayer(true);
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
              self->AttachPlayer(true);
            }
          }
        });
    m_island = winrt::Microsoft::UI::Xaml::XamlIsland{};
    m_island.Content(m_element);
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
    m_loaded.revoke();
    m_elementSizeChanged.revoke();
    m_opened.revoke();
    m_sizeChanged.revoke();
    if (m_element) {
      m_element.SetMediaPlayer(nullptr);
      m_element = nullptr;
    }
    if (m_island) {
      m_island.Content(nullptr);
      m_island.Close();
      m_island = nullptr;
    }
  } catch (...) {
    m_element = nullptr;
    m_island = nullptr;
  }
}

void LomaTunesVideoViewComponentView::AttachPlayer(bool forceFrame) {
  if (!m_element) return;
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
    }
    {
      auto session0 = player.PlaybackSession();
      lomatunes::player_log::Write(
          "video-surface attach attached=" + std::to_string(attached ? 1 : 0) +
          " natural=" +
          std::to_string(static_cast<int64_t>(session0.NaturalVideoWidth())) +
          "x" +
          std::to_string(static_cast<int64_t>(session0.NaturalVideoHeight())) +
          " durationMs=" +
          std::to_string(static_cast<int64_t>(
              std::chrono::duration_cast<std::chrono::milliseconds>(
                  session0.NaturalDuration())
                  .count())) +
          " element=" +
          std::to_string(static_cast<int64_t>(m_element.ActualWidth())) +
          "x" +
          std::to_string(static_cast<int64_t>(m_element.ActualHeight())));
    }
    if (forceFrame) {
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
        session.Position(position);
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

void LomaTunesVideoViewComponentView::ApplyProps() {
  if (!m_element) return;
  AttachPlayer(false);
  auto props = Props();
  bool active = !props || props->active;
  m_element.Visibility(active
                           ? winrt::Microsoft::UI::Xaml::Visibility::Visible
                           : winrt::Microsoft::UI::Xaml::Visibility::Collapsed);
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
