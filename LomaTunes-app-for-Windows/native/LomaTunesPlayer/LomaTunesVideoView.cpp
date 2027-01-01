#include "pch.h"
#include "LomaTunesVideoView.h"
#include "NativeClipEngine.h"
#include "NativeClipPolicy.h"
#include "PlayerLog.h"

#include <cmath>

#include <winrt/Microsoft.UI.Content.h>
#include <winrt/Microsoft.UI.Input.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Hosting.h>
#include <winrt/Microsoft.UI.Xaml.Input.h>
#include <winrt/Microsoft.UI.Xaml.Media.h>
#include <winrt/Windows.UI.h>

namespace winrt::LomaTunesWindows::implementation {

void RegisterLomaTunesVideoViewNativeComponent(
    winrt::Microsoft::ReactNative::IReactPackageBuilder const&
        packageBuilder) noexcept {
#ifdef RNW_NEW_ARCH
  ::LomaTunesWindows::RegisterLomaTunesVideoViewNativeComponent<
      LomaTunesVideoViewComponentView>(
      packageBuilder,
      [](winrt::Microsoft::ReactNative::Composition::
             IReactCompositionViewComponentBuilder const& builder) {
        // XamlSupport(true): RNW bootstraps WinUI XAML before
        // any XamlIsland/control exists.
        builder.as<winrt::Microsoft::ReactNative::IReactViewComponentBuilder>().XamlSupport(true);
        builder.SetContentIslandComponentViewInitializer(
            [](winrt::Microsoft::ReactNative::Composition::
                   ContentIslandComponentView const& view) {
              auto userData =
                  winrt::make_self<LomaTunesVideoViewComponentView>();
              userData->Initialize(view);
              view.UserData(*userData);
            });
      });
#endif
}

#ifdef RNW_NEW_ARCH
void LomaTunesVideoViewComponentView::Initialize(
    winrt::Microsoft::ReactNative::ComponentView const& view) noexcept {
  m_surfaceGeneration =
      lomatunes::NativeClipEngine::Instance().BeginSurfaceCreation();
  try {
    try {
      m_componentView =
          view.as<winrt::Microsoft::ReactNative::Composition::
                      ContentIslandComponentView>();
    } catch (...) {
    }
    m_dispatcher =
        winrt::Microsoft::UI::Dispatching::DispatcherQueue::GetForCurrentThread();
    winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
    m_layoutMetricsChanged = view.LayoutMetricsChanged(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::ReactNative::
                   LayoutMetricsChangedArgs const& args) {
          if (auto self = weak.get()) {
            self->ApplyLayoutMetrics(args.NewLayoutMetrics(), "event");
          }
        });
    try {
      ApplyLayoutMetrics(view.LayoutMetrics(), "initial");
    } catch (...) {
    }
    m_mountedRevoker = view.Mounted(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::ReactNative::ComponentView const&
                   mountedView) {
          if (auto self = weak.get()) {
            self->m_mounted = true;
            try {
              self->ApplyLayoutMetrics(mountedView.LayoutMetrics(),
                                       "mounted");
            } catch (...) {
            }
          }
        });
    m_unmountedRevoker = view.Unmounted(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::ReactNative::ComponentView const&) {
          if (auto self = weak.get()) {
            self->m_mounted = false;
            lomatunes::player_log::Write("nativeclip surface unmounted");
          }
        });

    m_element =
        winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement{};
    m_element.AreTransportControlsEnabled(false);
    // Image only: the element never takes pointer/keyboard
    // focus (focus here killed app shortcuts; clicks reach
    // the window subclass, which wakes the HUD). The HUD is
    // an RN sibling above and stays clickable.
    m_element.IsHitTestVisible(false);
    try { m_element.IsTabStop(false); } catch (...) {}
    m_element.HorizontalAlignment(
        winrt::Microsoft::UI::Xaml::HorizontalAlignment::Stretch);
    m_element.VerticalAlignment(
        winrt::Microsoft::UI::Xaml::VerticalAlignment::Stretch);
    m_element.Stretch(
        winrt::Microsoft::UI::Xaml::Media::Stretch::Uniform);

    m_root = winrt::Microsoft::UI::Xaml::Controls::Grid{};
    // Click-to-wake with a HUD-shaped hole. Evidence chain:
    // legacy WM_LBUTTONDOWN never arrives over a Composition
    // island (0.4.145, HUD never woke); WM_POINTERDOWN does
    // not reach the window hook/subclass either (0.4.149 CI
    // centre-click gate); a fully hit-testable island root
    // woke the HUD by PointerPressed (0.4.146) but swallowed
    // the HUD buttons' clicks and stole keyboard focus
    // (0.4.148 CI button gate). So the root is a 3x3 grid:
    // transparent hit borders everywhere EXCEPT the HUD
    // rectangle JS reports (hudX/hudY/hudWidth/hudHeight
    // props). Presses outside the HUD wake it; presses on
    // the HUD fall through to the RN buttons. The element
    // spans all cells and stays hit-test invisible.
    m_root.HorizontalAlignment(
        winrt::Microsoft::UI::Xaml::HorizontalAlignment::Stretch);
    m_root.VerticalAlignment(
        winrt::Microsoft::UI::Xaml::VerticalAlignment::Stretch);
    try { m_root.IsTabStop(false); } catch (...) {}
    m_pointerPressed = m_root.PointerPressed(
        winrt::auto_revoke,
        [](winrt::Windows::Foundation::IInspectable const& sender,
           winrt::Microsoft::UI::Xaml::Input::
               PointerRoutedEventArgs const& args) {
          try {
            double x = -1;
            double y = -1;
            if (auto element =
                    sender.try_as<winrt::Microsoft::UI::Xaml::
                                      FrameworkElement>()) {
              auto const point =
                  args.GetCurrentPoint(element).Position();
              // Permille of the root size, not raw DIPs:
              // the island root can lay out taller than
              // the Fabric frame (CI 0.4.161: press Y was
              // ~1.6x the window DIP), so JS scales the
              // fraction by the container size instead.
              const double w = element.ActualWidth();
              const double h = element.ActualHeight();
              if (w > 0 && h > 0) {
                x = point.X * 1000.0 / w;
                y = point.Y * 1000.0 / h;
              }
              char buffer[128];
              std::snprintf(
                  buffer, sizeof(buffer),
                  "nativeclip press root=%.0fx%.0f at=%.0f,%.0f",
                  w, h, point.X, point.Y);
              lomatunes::player_log::Write(buffer);
            }
            lomatunes::NativeClipEngine::Instance()
                .ReportPointerDown("xaml", x, y);
          } catch (...) {
          }
          try { args.Handled(true); } catch (...) {}
          // Hand Win32 focus back to the main window so
          // Esc/V/N keep reaching the RN root after a click
          // on the island (0.4.146: Esc dead after click).
          try {
            if (HWND focus = GetFocus()) {
              if (HWND root = GetAncestor(focus, GA_ROOT)) {
                if (root != focus) SetFocus(root);
              }
            }
          } catch (...) {
          }
        });
    m_root.Children().Append(m_element);
    ApplyHudRect();

    m_loaded = m_element.Loaded(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::UI::Xaml::RoutedEventArgs const&) {
          if (auto self = weak.get()) {
            lomatunes::player_log::Write(
                "nativeclip element loaded size=" +
                std::to_string(static_cast<int64_t>(
                    self->m_element.ActualWidth())) +
                "x" +
                std::to_string(static_cast<int64_t>(
                    self->m_element.ActualHeight())) +
                " frame=" +
                std::to_string(
                    static_cast<int64_t>(self->m_frameWidth)) +
                "x" +
                std::to_string(
                    static_cast<int64_t>(self->m_frameHeight)));
            lomatunes::NativeClipEngine::Instance()
                .SurfaceLayoutChanged(self->m_surfaceGeneration,
                                      self->m_frameWidth,
                                      self->m_frameHeight);
          }
        });
    m_elementSizeChanged = m_element.SizeChanged(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::UI::Xaml::SizeChangedEventArgs const&
                   args) {
          if (auto self = weak.get()) {
            auto const size = args.NewSize();
            if (size.Width > 0 && size.Height > 0) {
              lomatunes::NativeClipEngine::Instance()
                  .SurfaceLayoutChanged(self->m_surfaceGeneration,
                                        self->m_frameWidth,
                                        self->m_frameHeight);
            }
          }
        });

    m_island = winrt::Microsoft::UI::Xaml::XamlIsland{};
    m_island.Content(m_root);
    auto islandView =
        view.as<winrt::Microsoft::ReactNative::Composition::
                    ContentIslandComponentView>();
    islandView.Connect(m_island.ContentIsland());
    ApplyInputPassthrough();

    m_destroying = view.Destroying(
        winrt::auto_revoke,
        [weak](winrt::Windows::Foundation::IInspectable const&,
               winrt::Microsoft::ReactNative::ComponentView const&) {
          if (auto self = weak.get()) self->Teardown();
        });
    lomatunes::player_log::Write("nativeclip island connected");
    try {
      ApplyLayoutMetrics(view.LayoutMetrics(), "connected");
    } catch (...) {
    }
    ApplyProps();
    winrt::weak_ref<LomaTunesVideoViewComponentView> weakVisible{
        get_weak()};
    lomatunes::NativeClipEngine::Instance().Attach(
        m_element, m_dispatcher, m_surfaceGeneration,
        [weakVisible](bool visible) {
          if (auto view2 = weakVisible.get()) {
            return view2->ApplyVisibility(visible);
          }
          return false;
        });
  } catch (winrt::hresult_error const& error) {
    lomatunes::player_log::Write(
        "nativeclip island failed hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    lomatunes::NativeClipEngine::Instance().MarkSurfaceFailed(
        m_surfaceGeneration);
    Teardown();
  } catch (...) {
    lomatunes::player_log::Write("nativeclip island failed unknown");
    lomatunes::NativeClipEngine::Instance().MarkSurfaceFailed(
        m_surfaceGeneration);
    Teardown();
  }
}

bool LomaTunesVideoViewComponentView::ApplyVisibility(bool visible) {
  try {
    if (!m_element || !m_root) return false;
    const bool show = visible && m_active && !m_tornDown;
    auto const visibility =
        show ? winrt::Microsoft::UI::Xaml::Visibility::Visible
             : winrt::Microsoft::UI::Xaml::Visibility::Collapsed;
    m_element.Visibility(visibility);
    m_element.Opacity(1.0);
    m_root.Visibility(visibility);
    m_root.Opacity(1.0);
    if (!show) return true;
    const double elementWidth = m_element.ActualWidth();
    const double elementHeight = m_element.ActualHeight();
    double islandWidth = 0;
    double islandHeight = 0;
    bool hasXamlRoot = false;
    try {
      if (m_island) {
        auto islandSize = m_island.ContentIsland().ActualSize();
        islandWidth = islandSize.x;
        islandHeight = islandSize.y;
      }
      hasXamlRoot = m_element.XamlRoot() != nullptr;
    } catch (...) {
    }
    // Ack only inside tolerance of the Fabric frame: a sized
    // element at the wrong size (stale F11/resize geometry)
    // must not ack over a misplaced/grey surface.
    const bool acked =
        hasXamlRoot &&
        lomatunes::native_clip::SizeWithinTolerance(elementWidth,
                                                    m_frameWidth) &&
        lomatunes::native_clip::SizeWithinTolerance(elementHeight,
                                                    m_frameHeight) &&
        lomatunes::native_clip::SizeWithinTolerance(islandWidth,
                                                    m_frameWidth) &&
        lomatunes::native_clip::SizeWithinTolerance(islandHeight,
                                                    m_frameHeight);
    lomatunes::player_log::Write(
        "nativeclip surface ack=" + std::string(acked ? "1" : "0") +
        " element=" +
        std::to_string(static_cast<int64_t>(elementWidth)) + "x" +
        std::to_string(static_cast<int64_t>(elementHeight)) +
        " island=" +
        std::to_string(static_cast<int64_t>(islandWidth)) + "x" +
        std::to_string(static_cast<int64_t>(islandHeight)) +
        " frame=" +
        std::to_string(static_cast<int64_t>(m_frameWidth)) + "x" +
        std::to_string(static_cast<int64_t>(m_frameHeight)) +
        " xamlRoot=" + (hasXamlRoot ? "1" : "0"));
    return acked;
  } catch (...) {
    return false;
  }
}

void LomaTunesVideoViewComponentView::ApplyInputPassthrough()
    noexcept {
  // Input pass-through for the whole island: the island
  // HWND otherwise captures every click over the clip --
  // even in the HUD-shaped hole of the hit grid, where no
  // XAML element is hit, the press never reached the RN
  // HUD buttons (CI 0.4.150/151 button gate). With
  // pass-through, clicks land in the RN tree: the
  // container onPointerDown wakes the HUD, HUD buttons
  // receive their clicks, and keyboard focus stays with
  // the RN root. The hit grid remains as fallback if
  // pass-through is unavailable on this SDK build.
  if (m_inputPassthrough) return;
  // Layout callbacks may run off the UI thread; the site
  // link only accepts input changes on its own thread
  // (0x80131509 InvalidOperation from layout in 0.4.157).
  try {
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{
          get_weak()};
      m_dispatcher.TryEnqueue([weak] {
        if (auto self = weak.get()) {
          self->ApplyInputPassthrough();
        }
      });
      return;
    }
  } catch (...) {
  }
  auto componentView = m_componentView.get();
  if (!componentView) return;
  try {
    auto link = componentView.ChildSiteLink();
    if (!link) return;  // not mounted yet; layout retries
    if (auto site = link.try_as<winrt::Microsoft::UI::
                                    Content::IContentSiteInput>()) {
      site.ProcessesPointerInput(false);
      m_inputPassthrough = true;
      lomatunes::player_log::Write(
          "nativeclip input passthrough=1");
    } else {
      m_inputPassthrough = true;  // do not retry forever
      lomatunes::player_log::Write(
          "nativeclip input passthrough=0 nosite");
    }
  } catch (winrt::hresult_error const& error) {
    // May throw while the link is mid-connect; retry from
    // later layout passes before giving up.
    if (++m_passthroughAttempts >= 20) {
      m_inputPassthrough = true;
    }
    char buffer[96];
    std::snprintf(buffer, sizeof(buffer),
                  "nativeclip input passthrough=0 hr=0x%08X",
                  static_cast<unsigned>(error.code().value));
    lomatunes::player_log::Write(buffer);
  } catch (...) {
    if (++m_passthroughAttempts >= 20) {
      m_inputPassthrough = true;
    }
    lomatunes::player_log::Write(
        "nativeclip input passthrough=0");
  }
}

void LomaTunesVideoViewComponentView::ApplyLayoutMetrics(
    winrt::Microsoft::ReactNative::LayoutMetrics const& metrics,
    const char* source) noexcept {
  try {
    const double width = metrics.Frame.Width;
    const double height = metrics.Frame.Height;
    const double scale = metrics.PointScaleFactor;
    if (!std::isfinite(width) || !std::isfinite(height) ||
        !std::isfinite(scale) || scale <= 0 || scale > 8) {
      return;
    }
    std::string const rawLog =
        std::string("nativeclip frame raw source=") + source +
        " dip=" + std::to_string(static_cast<int64_t>(width)) + "x" +
        std::to_string(static_cast<int64_t>(height)) + " scale=" +
        std::to_string(static_cast<int64_t>(scale * 100));
    if (rawLog != m_lastRawFrameLog) {
      m_lastRawFrameLog = rawLog;
      lomatunes::player_log::Write(rawLog);
    }
    if (!(width >= 0 && width <= 8192 && height >= 0 &&
          height <= 8192)) {
      return;
    }
    m_frameWidth = width;
    m_frameHeight = height;
    ApplyInputPassthrough();
    m_frameScale = scale;
    // Never pin explicit Width/Height: stretch fills the island;
    // can disagree with the island ActualSize.
    if (m_root) {
      m_root.Width(std::numeric_limits<double>::quiet_NaN());
      m_root.Height(std::numeric_limits<double>::quiet_NaN());
      try { m_root.InvalidateMeasure(); } catch (...) {}
    }
    if (m_element) {
      m_element.Width(std::numeric_limits<double>::quiet_NaN());
      m_element.Height(std::numeric_limits<double>::quiet_NaN());
      try { m_element.InvalidateMeasure(); } catch (...) {}
    }
    lomatunes::NativeClipEngine::Instance().SurfaceLayoutChanged(
        m_surfaceGeneration, width, height);
  } catch (...) {
  }
}

void LomaTunesVideoViewComponentView::UpdateLayoutMetrics(
    winrt::Microsoft::ReactNative::ComponentView const&,
    winrt::Microsoft::ReactNative::LayoutMetrics const&
        newLayoutMetrics,
    winrt::Microsoft::ReactNative::LayoutMetrics const&) noexcept {
  try {
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      auto metrics = newLayoutMetrics;
      m_dispatcher.TryEnqueue([weak, metrics] {
        if (auto self = weak.get()) {
          self->ApplyLayoutMetrics(metrics, "codegen");
        }
      });
      return;
    }
  } catch (...) {
  }
  ApplyLayoutMetrics(newLayoutMetrics, "codegen");
}

void LomaTunesVideoViewComponentView::ApplyHudRect() {
  try {
    if (!m_root || !m_element) return;
    using namespace winrt::Microsoft::UI::Xaml;
    using namespace winrt::Microsoft::UI::Xaml::Controls;
    const bool hasHud = m_hudWidth > 0 && m_hudHeight > 0;
    const double hudX = hasHud ? std::max(0.0, m_hudX) : 0;
    const double hudY = hasHud ? std::max(0.0, m_hudY) : 0;
    const double hudW = hasHud ? m_hudWidth : 0;
    const double hudH = hasHud ? m_hudHeight : 0;
    m_root.RowDefinitions().Clear();
    m_root.ColumnDefinitions().Clear();
    auto addRow = [this](double height, bool star) {
      RowDefinition row;
      row.Height(star ? GridLength{1, GridUnitType::Star}
                      : GridLength{height, GridUnitType::Pixel});
      m_root.RowDefinitions().Append(row);
    };
    auto addCol = [this](double width, bool star) {
      ColumnDefinition col;
      col.Width(star ? GridLength{1, GridUnitType::Star}
                     : GridLength{width, GridUnitType::Pixel});
      m_root.ColumnDefinitions().Append(col);
    };
    addRow(hudY, false);
    addRow(hudH, false);
    addRow(0, true);
    addCol(hudX, false);
    addCol(hudW, false);
    addCol(0, true);
    // Element spans the whole grid, behind the hit borders.
    Grid::SetRow(m_element, 0);
    Grid::SetColumn(m_element, 0);
    Grid::SetRowSpan(m_element, 3);
    Grid::SetColumnSpan(m_element, 3);
    // Rebuild hit borders (children after the element).
    while (m_root.Children().Size() > 1) {
      m_root.Children().RemoveAtEnd();
    }
    for (int row = 0; row < 3; ++row) {
      for (int col = 0; col < 3; ++col) {
        // No hole: presses on the HUD cell are reported
        // with coordinates and JS dispatches them to the
        // HUD control under the point (the island captures
        // the click either way; a hole just dropped it).
        Border hit;
        hit.Background(Media::SolidColorBrush{
            winrt::Windows::UI::Colors::Transparent()});
        Grid::SetRow(hit, row);
        Grid::SetColumn(hit, col);
        m_root.Children().Append(hit);
      }
    }
  } catch (...) {
  }
}

void LomaTunesVideoViewComponentView::ApplyProps() {
  auto props = Props();
  m_active = !props || props->active;
  lomatunes::NativeClipEngine::Instance().SetSurfaceActive(
      m_active, m_surfaceGeneration);
  const double hudX = props && props->hudX ? *props->hudX : 0;
  const double hudY = props && props->hudY ? *props->hudY : 0;
  const double hudW =
      props && props->hudWidth ? *props->hudWidth : 0;
  const double hudH =
      props && props->hudHeight ? *props->hudHeight : 0;
  if (hudX != m_hudX || hudY != m_hudY || hudW != m_hudWidth ||
      hudH != m_hudHeight) {
    m_hudX = hudX;
    m_hudY = hudY;
    m_hudWidth = hudW;
    m_hudHeight = hudH;
    ApplyHudRect();
  }
  auto mode = props && props->resizeMode ? *props->resizeMode
                                         : "contain";
  lomatunes::NativeClipEngine::Instance().SetResizeMode(
      mode, m_surfaceGeneration);
}

void LomaTunesVideoViewComponentView::UpdateProps(
    winrt::Microsoft::ReactNative::ComponentView const& view,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const&
        newProps,
    winrt::com_ptr<::LomaTunesWindows::LomaTunesVideoViewProps> const&
        oldProps) noexcept {
  try {
    BaseLomaTunesVideoView::UpdateProps(view, newProps, oldProps);
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      m_dispatcher.TryEnqueue([weak] {
        if (auto self = weak.get()) {
          try { self->ApplyProps(); } catch (...) {}
        }
      });
      return;
    }
    ApplyProps();
  } catch (...) {
  }
}

void LomaTunesVideoViewComponentView::Teardown() noexcept {
  if (m_tornDown) return;
  try {
    if (m_dispatcher && !m_dispatcher.HasThreadAccess()) {
      winrt::weak_ref<LomaTunesVideoViewComponentView> weak{get_weak()};
      bool enqueued = false;
      try {
        enqueued = m_dispatcher.TryEnqueue([weak] {
          if (auto self = weak.get()) self->TeardownOnUi();
        });
      } catch (...) {
      }
      if (!enqueued) {
        m_tornDown = true;
        lomatunes::NativeClipEngine::Instance().SurfaceTornDown(
            m_surfaceGeneration);
      }
      return;
    }
  } catch (...) {
  }
  TeardownOnUi();
}

void LomaTunesVideoViewComponentView::TeardownOnUi() noexcept {
  if (m_tornDown) return;
  m_tornDown = true;
  try { m_destroying.revoke(); } catch (...) {}
  try { m_mountedRevoker.revoke(); } catch (...) {}
  try { m_unmountedRevoker.revoke(); } catch (...) {}
  try { m_layoutMetricsChanged.revoke(); } catch (...) {}
  try { m_loaded.revoke(); } catch (...) {}
  try { m_elementSizeChanged.revoke(); } catch (...) {}
  try { m_pointerPressed.revoke(); } catch (...) {}
  lomatunes::NativeClipEngine::Instance().Detach(m_surfaceGeneration);
  // Do NOT Close() the ChildSiteLink: RNW owns it and
  // closes it on unmount. Closing it here took the whole
  // window UIA tree down with it (CI 0.4.163/164: after
  // the clip, only 10 shell elements remained and the
  // Library tab was unreachable by automation).
  if (m_island) {
    try { m_island.Content(nullptr); } catch (...) {}
    try { m_island.Close(); } catch (...) {}
    m_island = nullptr;
  }
  if (m_element) {
    try { m_element.SetMediaPlayer(nullptr); } catch (...) {}
    m_element = nullptr;
  }
  if (m_root) {
    try { m_root.Children().Clear(); } catch (...) {}
    m_root = nullptr;
  }
}
#endif

}  // namespace winrt::LomaTunesWindows::implementation
