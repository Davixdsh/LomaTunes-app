#pragma once
// Fabric native component hosting the video surface.
//
// The clip renders through a CoreWebView2CompositionController
// whose RootVisualTarget is a Windows.UI.Composition
// ContainerVisual, connected into the Fabric tree as a
// ContentIsland::CreateForSystemVisual island through the same
// RNW ContentIslandComponentView Connect path as before. The
// previous hosting -- a WinUI WebView2 control inside a
// XamlIsland -- is unsupported by Microsoft for WebView2 and
// painted a grey surface while the clip audio played, on every
// version; visual hosting is the supported composition path and
// needs no XAML Application in this ReactNativeWin32App at all.
// Chromium still decodes the progressive MP4 that Media
// Foundation rejected even as H.264 720p (0.5.7), and its
// renderer/GPU processes stay isolated, so a clip failure
// returns an error and JS restores audio instead of collapsing
// the Windows shell (0.5.6). Audio keeps PlayerEngine's single
// MediaPlayer; WebVideoEngine sits behind the same status
// contract, and the HUD stays an RN sibling painted above.
// JS spec: src/specs/LomaTunesVideoViewNativeComponent.ts.
#include "pch.h"

#ifdef RNW_NEW_ARCH
#include "codegen/react/components/LomaTunesWindowsSpec/LomaTunesVideoView.g.h"
#include <winrt/Microsoft.ReactNative.Composition.h>
#include <winrt/Microsoft.UI.Content.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>
#include <winrt/Windows.UI.Composition.h>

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
  // Fabric layout frame (DIP) + point scale: the real size the
  // root visual and the WebView2 bounds must occupy, and the
  // rasterization scale the controller renders at.
  void UpdateLayoutMetrics(
      winrt::Microsoft::ReactNative::ComponentView const& view,
      winrt::Microsoft::ReactNative::LayoutMetrics const& newLayoutMetrics,
      winrt::Microsoft::ReactNative::LayoutMetrics const& oldLayoutMetrics) noexcept override;

 private:
  void ApplyProps();
  // Root visual Size (DIP) and, once the controller exists, its
  // Bounds (DIP, UseRasterizationScale) + RasterizationScale,
  // all from the last Fabric layout metrics.
  void ApplyFrameSize();
  // Shared by the codegen UpdateLayoutMetrics handler and the
  // ComponentView.LayoutMetricsChanged event subscription: with
  // the custom ContentIsland initializer the codegen handler
  // alone never delivered a usable frame (Davi's 0.5.3 log had
  // frame=0x0). Subscribing to the event as well covers both
  // delivery paths; the raw frame is logged before any early
  // return and width/height are applied independently, so a
  // 1366x0 frame still pins the width instead of being dropped.
  void ApplyLayoutMetrics(
      winrt::Microsoft::ReactNative::LayoutMetrics const& metrics,
      const char* source) noexcept;
  // Explicit environment (dedicated user-data folder + autoplay
  // option, the WebSessionWindow pattern) and composition
  // controller creation. Async: a Load that starts first queues
  // in WebVideoEngine and is released when the page is ready,
  // exactly as when core creation was async behind the control.
  winrt::fire_and_forget CreateControllerAsync();
  void Teardown() noexcept;
  winrt::Microsoft::UI::Dispatching::DispatcherQueue m_dispatcher{nullptr};
  // System (Windows.UI.Composition) compositor + visuals: the
  // island root, and its child that WebView2 renders into.
  winrt::Windows::UI::Composition::Compositor m_compositor{nullptr};
  winrt::Windows::UI::Composition::ContainerVisual m_rootVisual{nullptr};
  winrt::Windows::UI::Composition::ContainerVisual m_targetVisual{nullptr};
  winrt::Microsoft::UI::Content::ContentIsland m_island{nullptr};
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2Environment
      m_environment{nullptr};
  winrt::Microsoft::Web::WebView2::Core::
      CoreWebView2CompositionController m_controller{nullptr};
  // Last Fabric frame size in DIP (0 until the first layout
  // pass) and its point scale factor.
  double m_frameWidth = 0;
  double m_frameHeight = 0;
  double m_pointScaleFactor = 1;
  bool m_active = true;
  bool m_tornDown = false;
  // Engine surface generation for this view's async controller
  // creation: Attach/failure/teardown carry it so this view
  // can never settle or poison a newer/attached surface.
  uint64_t m_surfaceGeneration = 0;
  bool m_hasFrameLog = false;
  int64_t m_lastFrameLogWidth = -1;
  int64_t m_lastFrameLogHeight = -1;
  // Last raw frame logged (either source), so 1366x0 / 0x0 frames
  // are visible once instead of flooding or vanishing silently.
  std::string m_lastRawFrameLog;
  winrt::Microsoft::ReactNative::ComponentView::Destroying_revoker m_destroying;
  winrt::Microsoft::ReactNative::ComponentView::
      LayoutMetricsChanged_revoker m_layoutMetricsChanged;
};
#endif

}  // namespace winrt::LomaTunesWindows::implementation
