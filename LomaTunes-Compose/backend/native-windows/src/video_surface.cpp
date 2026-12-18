// Real videoclip pixels for Compose Desktop, without the Windows App SDK.
//
// Why not MediaPlayerElement/XamlIsland (the RN app's LomaTunesVideoView)?
// That path needs Microsoft.UI.Xaml + a bootstrapped Windows App SDK
// runtime, which this unpackaged JVM process does not have. The system
// Windows.UI.Composition stack needs neither: a DesktopWindowTarget on a
// child HWND plus MediaPlayer.GetSurface(compositor) renders the very
// same single PlayerEngine MediaPlayer the TurboModule/JNI controls, so
// audio<->clip switching keeps queue and position (only the source of
// that one player changes). This is also why include/pch.h stubs out
// Microsoft.UI.Composition: the engine needs no WinUI types at all.
//
// Hosting model / airspace rules the Kotlin side must respect:
//  - The child HWND is parented to the heavyweight AWT Canvas that
//    Compose Desktop's SwingPanel hosts. Heavyweight content always
//    paints above the Skia layer inside its bounds, so no Compose
//    overlay (controls, sheets) may overlap the surface rectangle;
//    callers hide it (SetVisible(false)) before opening a sheet.
//  - A dedicated STA thread owns the child window, the
//    DispatcherQueueController, the Compositor and every visual. The
//    AWT EDT only ever posts messages / calls SetWindowPos, so the
//    composition queue is pumped by a plain GetMessage loop that we
//    control instead of AWT's. Cross-thread parenting is intentional:
//    the child's messages go to this thread, the parent's to AWT.
//  - Detach() joins that thread. If the parent HWND dies first (window
//    close), WM_DESTROY tears the surface down and the thread exits on
//    its own; Detach() then only joins a finished thread.
#include "video_surface.h"

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Media.Playback.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.Composition.Desktop.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.h>
#include <DispatcherQueue.h>  // CreateDispatcherQueueController (Win32)
#include <windows.ui.composition.interop.h>

#include <atomic>
#include <chrono>
#include <memory>
#include <mutex>
#include <thread>

#include "PlayerEngine.h"

namespace lomatunes::video_surface {
namespace {

using namespace winrt::Windows::UI::Composition;
using DesktopWindowTarget =
    winrt::Windows::UI::Composition::Desktop::DesktopWindowTarget;

constexpr UINT kMsgRefresh = WM_APP + 0x4C01;
constexpr UINT kMsgSetVisible = WM_APP + 0x4C02;
constexpr UINT kMsgDestroy = WM_APP + 0x4C03;
constexpr wchar_t kWindowClass[] = L"LomaTunesComposeVideoSurface";

struct Surface {
  HWND parent = nullptr;
  std::atomic<HWND> child{nullptr};
  std::atomic<int> width{0};
  std::atomic<int> height{0};
  std::atomic<bool> visible{true};
  std::atomic<bool> attached{false};
  std::atomic<int64_t> errorCode{0};
  HANDLE readyEvent = nullptr;  // signalled once init succeeds or fails
  std::thread thread;

  // Everything below is touched only on the surface thread.
  winrt::Windows::System::DispatcherQueueController controller{nullptr};
  Compositor compositor{nullptr};
  DesktopWindowTarget target{nullptr};
  ContainerVisual root{nullptr};
  SpriteVisual videoVisual{nullptr};

  void RefreshBrush() {
    if (!compositor || !videoVisual) return;
    try {
      // Same MediaPlayer instance PlayerEngine drives for audio: one
      // player for both modes is what preserves queue and position.
      auto player = PlayerEngine::Instance().Player();
      auto surface = player.GetSurface(compositor);
      CompositionSurfaceBrush brush = compositor.CreateSurfaceBrush();
      brush.Surface(surface.CompositionSurface());
      // Letterbox like the RN view's resizeMode="contain".
      brush.Stretch(CompositionStretch::Uniform);
      brush.HorizontalAlignmentRatio(0.5f);
      brush.VerticalAlignmentRatio(0.5f);
      videoVisual.Brush(brush);
    } catch (winrt::hresult_error const& error) {
      errorCode = static_cast<int64_t>(error.code());
    } catch (...) {
      errorCode = -1;
    }
  }

  void ResizeRoot(int w, int h) {
    width = w;
    height = h;
    if (root) {
      root.Size({static_cast<float>(w), static_cast<float>(h)});
    }
  }

  void TeardownWinRt() {
    // Release in reverse dependency order on the owning thread.
    if (videoVisual) {
      videoVisual.Brush(nullptr);
      videoVisual = nullptr;
    }
    root = nullptr;
    if (target) {
      target.Root(nullptr);
      target.Close();
      target = nullptr;
    }
    compositor = nullptr;
    controller = nullptr;  // queue drains with the message loop ending
    attached = false;
  }
};

std::mutex g_mutex;
std::unique_ptr<Surface> g_surface;

LRESULT CALLBACK WindowProc(HWND hwnd, UINT message, WPARAM wParam,
                            LPARAM lParam) {
  Surface* self = reinterpret_cast<Surface*>(
      GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (message == WM_NCCREATE) {
    auto* create = reinterpret_cast<CREATESTRUCTW*>(lParam);
    self = static_cast<Surface*>(create->lpCreateParams);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA,
                      reinterpret_cast<LONG_PTR>(self));
  }
  if (!self) return DefWindowProcW(hwnd, message, wParam, lParam);

  switch (message) {
    case WM_SIZE:
      self->ResizeRoot(LOWORD(lParam), HIWORD(lParam));
      return 0;
    case WM_ERASEBKGND: {
      // Black letterbox behind/around the composition target; also the
      // visible fallback if composition init failed after window creation.
      RECT rect{};
      GetClientRect(hwnd, &rect);
      FillRect(reinterpret_cast<HDC>(wParam), &rect,
               static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH)));
      return 1;
    }
    case kMsgRefresh:
      self->RefreshBrush();
      return 0;
    case kMsgSetVisible:
      self->visible = wParam != 0;
      ShowWindow(hwnd, wParam != 0 ? SW_SHOWNOACTIVATE : SW_HIDE);
      if (wParam != 0) self->RefreshBrush();
      return 0;
    case kMsgDestroy:
      DestroyWindow(hwnd);
      return 0;
    case WM_DESTROY:
      self->child = nullptr;
      self->TeardownWinRt();
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(hwnd, message, wParam, lParam);
  }
}

bool RegisterWindowClass() {
  static std::once_flag once;
  static bool ok = false;
  std::call_once(once, [] {
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = &WindowProc;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.hCursor = LoadCursorW(nullptr, MAKEINTRESOURCEW(32512));
    wc.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
    wc.lpszClassName = kWindowClass;
    ok = RegisterClassExW(&wc) != 0 ||
         GetLastError() == ERROR_CLASS_ALREADY_EXISTS;
  });
  return ok;
}

DesktopWindowTarget CreateDesktopTarget(Compositor const& compositor,
                                        HWND hwnd) {
  namespace abi = ABI::Windows::UI::Composition::Desktop;
  winrt::com_ptr<abi::ICompositorDesktopInterop> interop;
  winrt::check_hresult(winrt::get_unknown(compositor)->QueryInterface(
      IID_PPV_ARGS(interop.put())));
  DesktopWindowTarget target{nullptr};
  winrt::check_hresult(interop->CreateDesktopWindowTarget(
      hwnd, FALSE,
      reinterpret_cast<abi::IDesktopWindowTarget**>(winrt::put_abi(target))));
  return target;
}

void SurfaceThreadMain(Surface* self) {
  // STA + DispatcherQueue on this thread: Windows.UI.Composition in a
  // Win32 host requires both, and this thread pumps messages itself.
  try {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
  } catch (...) {
    // Already initialized with another model on this fresh thread should
    // not happen; composition creation below is the real test.
  }
  try {
    if (!RegisterWindowClass()) {
      throw winrt::hresult_error(
          HRESULT_FROM_WIN32(GetLastError()),
          L"video surface window class registration failed");
    }
    HWND child = CreateWindowExW(
        0, kWindowClass, L"",
        WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CLIPCHILDREN, 0, 0,
        self->width.load(), self->height.load(), self->parent, nullptr,
        GetModuleHandleW(nullptr), self);
    if (!child) {
      throw winrt::hresult_error(HRESULT_FROM_WIN32(GetLastError()),
                                 L"video surface child window failed");
    }
    self->child = child;

    // Documented Win32 path (the projected CreateOnCurrentThread is
    // UWP-oriented): a DispatcherQueue bound to this STA thread, pumped
    // by the GetMessage loop below.
    DispatcherQueueOptions options{};
    options.dwSize = sizeof(options);
    options.threadType = DQTYPE_THREAD_CURRENT;
    options.apartmentType = DQTAT_COM_STA;
    winrt::Windows::System::DispatcherQueueController controller{nullptr};
    winrt::check_hresult(CreateDispatcherQueueController(
        options,
        reinterpret_cast<ABI::Windows::System::IDispatcherQueueController**>(
            winrt::put_abi(controller))));
    self->controller = controller;
    self->compositor = Compositor{};
    self->target = CreateDesktopTarget(self->compositor, child);

    self->root = self->compositor.CreateContainerVisual();
    self->root.Size({static_cast<float>(self->width.load()),
                     static_cast<float>(self->height.load())});

    SpriteVisual background = self->compositor.CreateSpriteVisual();
    background.RelativeSizeAdjustment({1.0f, 1.0f});
    background.Brush(self->compositor.CreateColorBrush(
        winrt::Windows::UI::Colors::Black()));
    self->root.Children().InsertAtTop(background);

    self->videoVisual = self->compositor.CreateSpriteVisual();
    self->videoVisual.RelativeSizeAdjustment({1.0f, 1.0f});
    self->root.Children().InsertAtTop(self->videoVisual);

    self->target.Root(self->root);
    self->RefreshBrush();  // blank until a video source opens; refreshed later
    self->attached = true;
    if (!self->visible.load()) ShowWindow(child, SW_HIDE);
  } catch (winrt::hresult_error const& error) {
    self->errorCode = static_cast<int64_t>(error.code());
    self->attached = false;
    if (HWND child = self->child.load()) DestroyWindow(child);
    self->TeardownWinRt();
    SetEvent(self->readyEvent);
    return;
  } catch (...) {
    self->errorCode = -1;
    self->attached = false;
    if (HWND child = self->child.load()) DestroyWindow(child);
    self->TeardownWinRt();
    SetEvent(self->readyEvent);
    return;
  }
  SetEvent(self->readyEvent);

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }
  // WM_DESTROY already released the WinRT objects; make sure a quit
  // posted any other way cannot leak them past thread exit.
  self->TeardownWinRt();
  try {
    winrt::uninit_apartment();
  } catch (...) {
  }
}

void DetachLocked() {
  if (!g_surface) return;
  Surface* self = g_surface.get();
  if (HWND child = self->child.load(); child && IsWindow(child)) {
    PostMessageW(child, kMsgDestroy, 0, 0);
  }
  if (self->thread.joinable()) self->thread.join();
  if (self->readyEvent) CloseHandle(self->readyEvent);
  g_surface.reset();
}

}  // namespace

bool Attach(void* parentHwnd, int width, int height) {
  if (!parentHwnd || width <= 0 || height <= 0) return false;
  std::lock_guard lock(g_mutex);
  DetachLocked();  // one surface at a time; re-attach replaces it
  auto surface = std::make_unique<Surface>();
  surface->parent = static_cast<HWND>(parentHwnd);
  surface->width = width;
  surface->height = height;
  surface->readyEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!surface->readyEvent) return false;
  Surface* raw = surface.get();
  surface->thread = std::thread(&SurfaceThreadMain, raw);
  g_surface = std::move(surface);
  // Bounded: composition init is local work; never hang the EDT on it.
  DWORD wait = WaitForSingleObject(raw->readyEvent, 5000);
  if (wait != WAIT_OBJECT_0 || !raw->attached.load()) {
    DetachLocked();
    return false;
  }
  return true;
}

void Resize(int width, int height) {
  if (width <= 0 || height <= 0) return;
  std::lock_guard lock(g_mutex);
  if (!g_surface) return;
  g_surface->width = width;
  g_surface->height = height;
  if (HWND child = g_surface->child.load(); child && IsWindow(child)) {
    // SetWindowPos is safe cross-thread; WM_SIZE lands on the surface
    // thread, which resizes the root visual there.
    SetWindowPos(child, nullptr, 0, 0, width, height,
                 SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOMOVE);
  }
}

void SetVisible(bool visible) {
  std::lock_guard lock(g_mutex);
  if (!g_surface) return;
  g_surface->visible = visible;
  if (HWND child = g_surface->child.load(); child && IsWindow(child)) {
    PostMessageW(child, kMsgSetVisible, visible ? 1 : 0, 0);
  }
}

void Refresh() {
  std::lock_guard lock(g_mutex);
  if (!g_surface) return;
  if (HWND child = g_surface->child.load(); child && IsWindow(child)) {
    PostMessageW(child, kMsgRefresh, 0, 0);
  }
}

void Detach() {
  std::lock_guard lock(g_mutex);
  DetachLocked();
}

bool IsAttached() {
  std::lock_guard lock(g_mutex);
  return g_surface && g_surface->attached.load();
}

std::string StatusJson() {
  std::lock_guard lock(g_mutex);
  if (!g_surface) {
    return "{\"attached\":false,\"visible\":false,\"width\":0,"
           "\"height\":0,\"errorCode\":0}";
  }
  return std::string("{\"attached\":") +
         (g_surface->attached.load() ? "true" : "false") +
         ",\"visible\":" + (g_surface->visible.load() ? "true" : "false") +
         ",\"width\":" + std::to_string(g_surface->width.load()) +
         ",\"height\":" + std::to_string(g_surface->height.load()) +
         ",\"errorCode\":" + std::to_string(g_surface->errorCode.load()) +
         "}";
}

}  // namespace lomatunes::video_surface
