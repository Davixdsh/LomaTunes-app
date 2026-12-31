#pragma once
// Fabric native component hosting the videoclip image:
// a WinUI MediaPlayerElement (video only, muted) inside a
// XamlIsland connected to the Fabric tree. Audio is
// LomaAudioEngine; NativeClipEngine synchronises the legs.
// The WebView2/Shaka clip surface was removed whole
// (2026-12-30): it acked visible while presenting grey.
// JS spec: src/specs/LomaTunesVideoViewNativeComponent.ts.
#include "pch.h"

#ifdef RNW_NEW_ARCH
#include "codegen/react/components/LomaTunesWindowsSpec/LomaTunesVideoView.g.h"
#include <winrt/Microsoft.ReactNative.Composition.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.Input.h>
#include <winrt/Microsoft.UI.Xaml.h>

#include <cstdint>
#include <string>
#endif

namespace winrt::LomaTunesWindows::implementation {

void RegisterLomaTunesVideoViewNativeComponent(
    winrt::Microsoft::ReactNative::IReactPackageBuilder const&
        packageBuilder) noexcept;

#ifdef RNW_NEW_ARCH
struct LomaTunesVideoViewComponentView
    : winrt::implements<LomaTunesVideoViewComponentView,
                        winrt::IInspectable>,
      ::LomaTunesWindows::BaseLomaTunesVideoView<
          LomaTunesVideoViewComponentView> {
  void Initialize(
      winrt::Microsoft::ReactNative::ComponentView const& view) noexcept
      override;
  void UpdateProps(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const&
          newProps,
      winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const&
          oldProps) noexcept override;
  void UpdateLayoutMetrics(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::Microsoft::ReactNative::LayoutMetrics const&
          newLayoutMetrics,
      winrt::Microsoft::ReactNative::LayoutMetrics const&
          oldLayoutMetrics) noexcept override;

 private:
  void ApplyProps();
  // Rebuild the 3x3 hit grid around the HUD rectangle JS
  // reported: every cell except the HUD cell is a
  // transparent hit border whose press wakes the HUD; the
  // HUD cell has no border, so its clicks fall through the
  // island to the RN buttons above the clip.
  void ApplyHudRect();
  // ChildSiteLink is null until mounted, so pass-through
  // is (re)tried from layout until it sticks.
  void ApplyInputPassthrough() noexcept;
  // Ack: element + island sized within tolerance of the
  // Fabric frame and in the XAML tree. Layout alone at a
  // wrong size never acks.
  bool ApplyVisibility(bool visible);
  void Teardown() noexcept;
  void TeardownOnUi() noexcept;
  void ApplyLayoutMetrics(
      winrt::Microsoft::ReactNative::LayoutMetrics const& metrics,
      const char* source) noexcept;

  winrt::Microsoft::UI::Dispatching::DispatcherQueue m_dispatcher{
      nullptr};
  winrt::Microsoft::UI::Xaml::XamlIsland m_island{nullptr};
  winrt::Microsoft::UI::Xaml::Controls::Grid m_root{nullptr};
  winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement m_element{
      nullptr};
  uint64_t m_surfaceGeneration = 0;
  bool m_active = true;
  bool m_tornDown = false;
  bool m_mounted = false;
  bool m_inputPassthrough = false;
  int m_passthroughAttempts = 0;
  double m_frameWidth = 0;
  double m_frameHeight = 0;
  double m_frameScale = 0;
  double m_hudX = 0;
  double m_hudY = 0;
  double m_hudWidth = 0;
  double m_hudHeight = 0;
  std::string m_lastRawFrameLog;
  winrt::weak_ref<winrt::Microsoft::ReactNative::Composition::
                      ContentIslandComponentView>
      m_componentView;
  winrt::Microsoft::ReactNative::ComponentView::Destroying_revoker
      m_destroying;
  winrt::Microsoft::ReactNative::ComponentView::Mounted_revoker
      m_mountedRevoker;
  winrt::Microsoft::ReactNative::ComponentView::Unmounted_revoker
      m_unmountedRevoker;
  winrt::Microsoft::ReactNative::ComponentView::
      LayoutMetricsChanged_revoker m_layoutMetricsChanged;
  winrt::Microsoft::UI::Xaml::FrameworkElement::Loaded_revoker
      m_loaded;
  winrt::Microsoft::UI::Xaml::FrameworkElement::SizeChanged_revoker
      m_elementSizeChanged;
  winrt::Microsoft::UI::Xaml::UIElement::PointerPressed_revoker
      m_pointerPressed;
};
#endif

}  // namespace winrt::LomaTunesWindows::implementation
