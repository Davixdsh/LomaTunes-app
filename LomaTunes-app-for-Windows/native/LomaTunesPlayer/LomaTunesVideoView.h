#pragma once
// Fabric native component hosting the MediaPlayer composition surface.
// JS spec: src/specs/LomaTunesVideoViewNativeComponent.ts.
// The visual is a SpriteVisual; MediaPlayer.GetSurface() interop with
// Microsoft.UI.Composition is still pending (see PlayerEngine::CreateBrush), so
// video renders inside the RN tree (resize/aspect via CompositionStretch)
// while the single PlayerEngine keeps audio and video in sync.
#include "pch.h"

#ifdef RNW_NEW_ARCH
#include "codegen/react/components/LomaTunesWindowsSpec/LomaTunesVideoView.g.h"
#include <winrt/Microsoft.ReactNative.Composition.h>
#endif

namespace winrt::LomaTunesWindows::implementation {

void RegisterLomaTunesVideoViewNativeComponent(
    winrt::Microsoft::ReactNative::IReactPackageBuilder const& packageBuilder) noexcept;

#ifdef RNW_NEW_ARCH
struct LomaTunesVideoViewComponentView
    : winrt::implements<LomaTunesVideoViewComponentView, winrt::IInspectable>,
      ::LomaTunesWindows::BaseLomaTunesVideoView<LomaTunesVideoViewComponentView> {
  winrt::Microsoft::UI::Composition::Visual CreateVisual(
      winrt::Microsoft::ReactNative::ComponentView const& view) noexcept override;
  void Initialize(
      winrt::Microsoft::ReactNative::ComponentView const& view) noexcept override;
  void UpdateProps(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& newProps,
      winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& oldProps) noexcept override;
  void UpdateLayoutMetrics(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
      winrt::Microsoft::ReactNative::LayoutMetrics const& oldLayoutMetrics) noexcept override;

 private:
  void ApplyProps();
  winrt::Microsoft::UI::Composition::SpriteVisual m_visual{nullptr};
  winrt::Microsoft::UI::Composition::CompositionSurfaceBrush m_brush{nullptr};
};
#endif

}  // namespace winrt::LomaTunesWindows::implementation
