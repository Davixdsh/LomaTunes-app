#include "pch.h"
#include "LomaTunesVideoView.h"
#include "PlayerEngine.h"

namespace winrt::LomaTunesWindows::implementation {

void RegisterLomaTunesVideoViewNativeComponent(
    winrt::Microsoft::ReactNative::IReactPackageBuilder const& packageBuilder) noexcept {
#ifdef RNW_NEW_ARCH
  ::LomaTunesWindows::RegisterLomaTunesVideoViewNativeComponent<
      LomaTunesVideoViewComponentView>(
      packageBuilder,
      [](winrt::Microsoft::ReactNative::Composition::
             IReactCompositionViewComponentBuilder const& /*builder*/) {});
#endif
}

#ifdef RNW_NEW_ARCH
winrt::Microsoft::UI::Composition::Visual
LomaTunesVideoViewComponentView::CreateVisual(
    winrt::Microsoft::ReactNative::ComponentView const& view) noexcept {
  auto compositor =
      view.as<winrt::Microsoft::ReactNative::Composition::ComponentView>()
          .Compositor();
  m_visual = compositor.CreateSpriteVisual();
  m_brush = lomatunes::PlayerEngine::Instance().CreateBrush(compositor);
  m_visual.Brush(m_brush);
  ApplyProps();
  return m_visual;
}

void LomaTunesVideoViewComponentView::Initialize(
    winrt::Microsoft::ReactNative::ComponentView const& /*view*/) noexcept {}

void LomaTunesVideoViewComponentView::ApplyProps() {
  if (!m_visual) return;
  auto props = Props();
  bool active = !props || props->active;
  m_visual.IsVisible(active);
  if (m_brush) {
    auto mode = props && props->resizeMode ? *props->resizeMode : "contain";
    m_brush.Stretch(
        mode == "cover"
            ? winrt::Microsoft::UI::Composition::CompositionStretch::UniformToFill
            : mode == "stretch"
                  ? winrt::Microsoft::UI::Composition::CompositionStretch::Fill
                  : winrt::Microsoft::UI::Composition::CompositionStretch::Uniform);
  }
}

void LomaTunesVideoViewComponentView::UpdateProps(
    winrt::Microsoft::ReactNative::ComponentView const& view,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& newProps,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const& oldProps) noexcept {
  BaseLomaTunesVideoView::UpdateProps(view, newProps, oldProps);
  ApplyProps();
}

void LomaTunesVideoViewComponentView::UpdateLayoutMetrics(
    winrt::Microsoft::ReactNative::ComponentView const& /*view*/,
    winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
    winrt::Microsoft::ReactNative::LayoutMetrics const& /*oldLayoutMetrics*/) noexcept {
  if (!m_visual) return;
  // RNW positions the visual; we own its size so the surface brush fills the
  // laid-out frame and CompositionStretch preserves the video aspect.
  m_visual.Size({newLayoutMetrics.Frame.Width *
                     newLayoutMetrics.PointScaleFactor,
                 newLayoutMetrics.Frame.Height *
                     newLayoutMetrics.PointScaleFactor});
}
#endif

}  // namespace winrt::LomaTunesWindows::implementation
