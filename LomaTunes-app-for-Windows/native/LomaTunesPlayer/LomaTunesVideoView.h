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
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.h>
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

 private:
  void ApplyProps();
  void AttachPlayer(bool forceFrame);
  void Teardown() noexcept;
  winrt::Microsoft::UI::Xaml::XamlIsland m_island{nullptr};
  winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement m_element{nullptr};
  winrt::Microsoft::ReactNative::ComponentView::Destroying_revoker m_destroying;
  winrt::Microsoft::UI::Xaml::FrameworkElement::Loaded_revoker m_loaded;
  winrt::Microsoft::UI::Xaml::FrameworkElement::SizeChanged_revoker m_elementSizeChanged;
  winrt::Windows::Media::Playback::MediaPlayer::MediaOpened_revoker m_opened;
  winrt::Windows::Media::Playback::MediaPlaybackSession::
      NaturalVideoSizeChanged_revoker m_sizeChanged;
};
#endif

}  // namespace winrt::LomaTunesWindows::implementation
