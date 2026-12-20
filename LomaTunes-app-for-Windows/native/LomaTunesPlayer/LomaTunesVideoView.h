#pragma once
// Fabric native component hosting the video surface.
//
// The single PlayerEngine MediaPlayer cannot hand its pixels to RNW's
// Microsoft.UI.Composition tree directly (MediaPlayer.GetSurface only
// accepts a Windows.UI.Composition compositor), which is why the old
// empty CompositionSurfaceBrush showed a grey, frozen screen with audio
// only. Instead this component is a ContentIslandComponentView hosting a
// WinUI MediaPlayerElement inside a XamlIsland: the element renders the
// very same MediaPlayer instance the TurboModule controls, so audio<->clip
// switching keeps queue and position, and the HUD stays an RN sibling
// painted above it.
// JS spec: src/specs/LomaTunesVideoViewNativeComponent.ts.
#include "pch.h"

#ifdef RNW_NEW_ARCH
#include "codegen/react/components/LomaTunesWindowsSpec/LomaTunesVideoView.g.h"
#include <winrt/Microsoft.ReactNative.Composition.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.h>

#include <atomic>
#include <cstdint>
#include <string>
#endif

namespace winrt::LomaTunesWindows::implementation {

void RegisterLomaTunesVideoViewNativeComponent(
    winrt::Microsoft::ReactNative::IReactPackageBuilder const& packageBuilder) noexcept;

#ifdef RNW_NEW_ARCH
struct LomaTunesVideoViewComponentView
    : winrt::implements<LomaTunesVideoViewComponentView, winrt::IInspectable>,
      ::LomaTunesWindows::BaseLomaTunesVideoView<LomaTunesVideoViewComponentView> {
  void Initialize(
      winrt::Microsoft::ReactNative::ComponentView const& view) noexcept override;
  void UpdateProps(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& newProps,
      winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& oldProps) noexcept override;
  // Fabric layout frame (DIP): the real size the island must occupy.
  // Davi's 0.5.1 log had the element Loaded at 1366x0 -- as the island
  // root, a MediaPlayerElement with no opened media measures with
  // height 0, so nothing ever painted. The frame size is applied
  // explicitly to the root Grid and the element (see .cpp).
  void UpdateLayoutMetrics(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
      winrt::Microsoft::ReactNative::LayoutMetrics const& oldLayoutMetrics) noexcept override;

 private:
  void ApplyProps();
  void ApplyFrameSize();
  // Shared by the codegen UpdateLayoutMetrics handler and the
  // ComponentView.LayoutMetricsChanged event subscription: Davi's
  // 0.5.3 log had element/root/island at 1366x0 with frame=0x0, so
  // the codegen handler alone never delivered a usable frame (the
  // custom ContentIsland initializer replaces the codegen view
  // initializer). Subscribing to the event as well covers both
  // delivery paths; the raw frame is logged before any early
  // return and width/height are applied independently, so a
  // 1366x0 frame still pins the width instead of being dropped.
  void ApplyLayoutMetrics(
      winrt::Microsoft::ReactNative::LayoutMetrics const& metrics,
      const char* source) noexcept;
  void AttachPlayer(bool forceFrame);
  // MediaPlayer events fire on media threads, never the XAML STA:
  // touching m_element there throws (swallowed) or no-ops, which is
  // how the clip stayed a grey placeholder. Marshal to the UI
  // dispatcher captured in Initialize, coalescing bursts.
  // resetForce: MediaOpened is a new generation, so one force-frame
  // is allowed again even at the same natural size as the last clip.
  void QueueAttachPlayer(bool resetForce = false);
  void Teardown() noexcept;
  winrt::Microsoft::UI::Dispatching::DispatcherQueue m_dispatcher{nullptr};
  std::atomic<bool> m_attachQueued{false};
  std::atomic<bool> m_resetForcePending{false};
  // Attach log dedup + force-frame gate (UI thread only).
  bool m_hasAttachLog = false;
  bool m_lastAttached = false;
  int64_t m_lastNaturalWidth = -1;
  int64_t m_lastNaturalHeight = -1;
  int64_t m_lastElementWidth = -1;
  int64_t m_lastElementHeight = -1;
  int64_t m_forcedNaturalWidth = 0;
  int64_t m_forcedNaturalHeight = 0;
  winrt::Microsoft::UI::Xaml::XamlIsland m_island{nullptr};
  // Root panel filling the island; the element stretches inside it
  // instead of being the island root that measured 1366x0.
  winrt::Microsoft::UI::Xaml::Controls::Grid m_root{nullptr};
  winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement m_element{nullptr};
  // Last Fabric frame size in DIP (0 until the first layout pass).
  double m_frameWidth = 0;
  double m_frameHeight = 0;
  bool m_hasFrameLog = false;
  int64_t m_lastFrameLogWidth = -1;
  int64_t m_lastFrameLogHeight = -1;
  // Last raw frame logged (either source), so 1366x0 / 0x0 frames
  // are visible once instead of flooding or vanishing silently.
  std::string m_lastRawFrameLog;
  winrt::Microsoft::ReactNative::ComponentView::Destroying_revoker m_destroying;
  winrt::Microsoft::ReactNative::ComponentView::
      LayoutMetricsChanged_revoker m_layoutMetricsChanged;
  winrt::Microsoft::UI::Xaml::FrameworkElement::Loaded_revoker m_loaded;
  winrt::Microsoft::UI::Xaml::FrameworkElement::SizeChanged_revoker m_elementSizeChanged;
  winrt::Windows::Media::Playback::MediaPlayer::MediaOpened_revoker m_opened;
  winrt::Windows::Media::Playback::MediaPlaybackSession::
      NaturalVideoSizeChanged_revoker m_sizeChanged;
};
#endif

}  // namespace winrt::LomaTunesWindows::implementation
