#pragma once
// Fabric native component hosting the video surface.
//
// The clip renders in a WinUI WebView2 control inside a XamlIsland
// (ContentIslandComponentView, builder.XamlSupport(true) so RNW
// bootstraps the WinUI XAML framework): Chromium decodes the progressive
// MP4 that Media Foundation rejected even as H.264 720p (0.5.7),
// and its renderer/GPU processes are isolated, so a clip failure
// returns an error and JS restores audio instead of collapsing
// the Windows shell (0.5.6). Audio keeps PlayerEngine's single
// MediaPlayer; WebVideoEngine sits behind the same status
// contract, and the HUD stays an RN sibling painted above.
// JS spec: src/specs/LomaTunesVideoViewNativeComponent.ts.
#include "pch.h"

#ifdef RNW_NEW_ARCH
#include "codegen/react/components/LomaTunesWindowsSpec/LomaTunesVideoView.g.h"
#include <winrt/Microsoft.ReactNative.Composition.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Microsoft.UI.Xaml.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>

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
  // Returns the ack: the opacity actually read back equals the
  // desired state. The engine retries until acked.
  bool ApplyVisibility();
  winrt::fire_and_forget CreateCoreAsync();
  // Core-ready tail shared by the create path and the
  // ensure-core contention recovery (a core that exists after
  // EnsureCoreWebView2Async threw is attached, not retried
  // against a second environment it can never switch to).
  void AttachCreatedCore();
  // Core creation is gated on mounted + sized + in the XAML
  // tree (Loaded/XamlRoot), with a bounded fallback; creating
  // the core in a 0-height, unparented element is a proven
  // grey-surface shape.
  void MaybeCreateCore(const char* source) noexcept;
  void TeardownOnUi() noexcept;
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
  void Teardown() noexcept;
  winrt::Microsoft::UI::Dispatching::DispatcherQueue m_dispatcher{nullptr};
  winrt::Microsoft::UI::Xaml::XamlIsland m_island{nullptr};
  // Root panel filling the island; the element stretches inside it
  // instead of being the island root that measured 1366x0.
  winrt::Microsoft::UI::Xaml::Controls::Grid m_root{nullptr};
  winrt::Microsoft::UI::Xaml::Controls::WebView2 m_element{nullptr};
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2Environment
      m_environment{nullptr};
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2 m_core{nullptr};
  uint64_t m_surfaceGeneration = 0;
  bool m_active = true;
  bool m_revealed = false;
  bool m_tornDown = false;
  // Last Fabric frame size in DIP (0 until the first layout pass).
  double m_frameWidth = 0;
  double m_frameHeight = 0;
  bool m_hasFrameLog = false;
  int64_t m_lastFrameLogWidth = -1;
  int64_t m_lastFrameLogHeight = -1;
  // Last raw frame logged (either source), so 1366x0 / 0x0 frames
  // are visible once instead of flooding or vanishing silently.
  std::string m_lastRawFrameLog;
  // Weak: the ComponentView owns us through UserData; a strong
  // reference would cycle. Used at teardown to close the RNW
  // ChildSiteLink explicitly (RNW 0.85.4 exposes Connect +
  // ChildSiteLink, no Disconnect).
  winrt::weak_ref<winrt::Microsoft::ReactNative::Composition::
                      ContentIslandComponentView>
      m_componentView;
  bool m_mounted = false;
  bool m_elementLoaded = false;
  bool m_coreCreationStarted = false;
  bool m_coreGateFallbackArmed = false;
  int m_coreGateFallbackAttempts = 0;
  int64_t m_lastSizeLogWidth = -1;
  int64_t m_lastSizeLogHeight = -1;
  winrt::Microsoft::ReactNative::ComponentView::Destroying_revoker m_destroying;
  winrt::Microsoft::ReactNative::ComponentView::Mounted_revoker m_mountedRevoker;
  winrt::Microsoft::ReactNative::ComponentView::Unmounted_revoker m_unmountedRevoker;
  winrt::Microsoft::ReactNative::ComponentView::
      LayoutMetricsChanged_revoker m_layoutMetricsChanged;
  winrt::Microsoft::UI::Xaml::FrameworkElement::Loaded_revoker m_loaded;
  winrt::Microsoft::UI::Xaml::FrameworkElement::SizeChanged_revoker m_elementSizeChanged;
  // Core-creation watchdog: environment/EnsureCore can hang
  // forever (broken runtime), parking every Load until its own
  // timeout. The timer settles the surface as failed instead;
  // a core that still arrives late attaches normally.
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer m_coreTimer{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer::Tick_revoker m_coreTimerTick;
  void StopCoreTimer() noexcept;
  double m_frameScale = 0;
};
#endif

}  // namespace winrt::LomaTunesWindows::implementation
