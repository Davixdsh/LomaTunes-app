#pragma once
// Videoclip, Davi's design (2026-12-30): image from the native
// Windows media stack (MediaPlayerElement, video only, always
// muted), audio from LomaAudioEngine (WASAPI), synchronised by
// position with drift correction. No WebView2/Shaka clip route:
// that code was removed whole so no dead route competes with
// this one. The PO-token mint keeps its own isolated WebView2
// (it is not the clip route).
//
// Why this shape: the WebView2 island acked visible at
// 1366x768 while presenting grey on Davi's machine across
// many composition fixes, and Microsoft does not support
// WebView2 in a pure XamlIsland. MediaPlayerElement is a
// first-party WinUI control made for this island. Splitting
// the legs also removes the mux/remux/join problem: format
// 137 (video) feeds the native element through the ranged
// HTTP stream (signed URL + client headers, never logged),
// format 140 (audio) feeds LomaAudioEngine directly.
//
// Sync policy (audio is the master clock, as in desktop
// players generally: ears notice audio edits, eyes forgive
// frame timing):
//   |drift| <= 40ms    locked, rate = base
//   <= 250ms           fine rate nudge (<=2%)
//   <= 1500ms          coarse rate nudge (<=5%)
//   > 1500ms           seek the video leg to the audio clock
// Buffering on one leg holds the other (after a short grace
// so a transient dip does not stall the music), seek is joint
// with its own generation and only publishes the new position
// once a frame at the target is presented, and either leg
// ending ends the clip only when the other is at its end too
// (a shorter video leg holds its last frame for the audio).
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace lomatunes {

struct NativeClipState {
  bool active = false;
  bool loaded = false;
  bool firstFrameReady = false;
  bool playing = false;
  bool buffering = false;
  bool ended = false;
  double positionMs = 0;
  double durationMs = 0;
  double volume = 1;
  bool muted = false;
  double rate = 1;
  int64_t width = 0;
  int64_t height = 0;
  std::string error;
  std::string errorCode;
  int httpStatus = 0;
  int schemaVersion = 2;
  bool surfaceMounted = false;
  bool coreReady = false;
  bool pageReady = false;  // kept for the JS status contract
  bool surfaceVisible = false;
  int64_t lastMouseActivityMs = 0;
  int64_t pointerDownMs = 0;
  // Press position in island DIPs (-1 when unknown): JS
  // hit-tests the HUD controls with it, because clicks
  // over the island never reach the RN tree (airspace;
  // ProcessesPointerInput(false) throws InvalidOperation
  // on the RNW-owned ChildSiteLink, CI 0.4.156-158).
  double pointerDownX = -1;
  double pointerDownY = -1;
  bool cursorHidden = false;
  // Presented-frame heartbeat (VideoFrameAvailable count +
  // the media time of the last presented frame) and the
  // measured A/V drift (video - audio, ms).
  int64_t presentedFrames = -1;
  double presentedMediaTimeMs = -1;
  double driftMs = 0;
  uint64_t seekGeneration = 0;
  bool seekPending = false;
  std::string clipRoute = "native-media";
  bool audioUnavailable = false;
};

struct NativeClipLoadRequest {
  std::string videoUri;  // 137 / progressive / local, never logged
  std::string audioUri;  // 140 / same progressive / local
  std::vector<std::pair<std::wstring, std::wstring>> videoHeaders;
  std::vector<std::pair<std::wstring, std::wstring>> audioHeaders;
  std::string trackId;
  double positionMs = 0;
  double durationMs = 0;
  double volume = 1;
  bool muted = false;
  bool shouldPlay = true;
  double rate = 1;
  uint64_t generation = 0;
};

class NativeClipEngine {
 public:
  static NativeClipEngine& Instance();

  void SetStatusCallback(std::function<void(bool ended)> callback);

  // Surface lifecycle (Fabric view, UI STA).
  uint64_t BeginSurfaceCreation();
  bool IsSurfaceCurrent(uint64_t generation);
  // Attach the MediaPlayerElement; setVisible returns the ack
  // (element/island sized within tolerance of the Fabric
  // frame, in the XAML tree). Called on the UI thread.
  void Attach(
      winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement element,
      winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher,
      uint64_t generation,
      std::function<bool(bool visible)> setVisible);
  void Detach(uint64_t generation);
  void SurfaceTornDown(uint64_t generation);
  void MarkSurfaceFailed(uint64_t generation,
                         const char* code = "NATIVE_CLIP_SURFACE_FAILED",
                         const char* message =
                             "A superfície de vídeo não abriu.");
  void SetSurfaceActive(bool active, uint64_t generation);
  void SetResizeMode(const std::string& mode, uint64_t generation);
  // Layout changed: the previous ack no longer proves this
  // size paints. Invalidate and re-ack at the new size.
  void SurfaceLayoutChanged(uint64_t generation, double width,
                            double height);

  // Transport. Load blocks the caller (load worker thread)
  // bounded until both legs open + first frame, or error.
  NativeClipState Load(NativeClipLoadRequest request);
  void CancelPendingLoad();
  void ReportError(const std::string& code, const std::string& message);
  void Play();
  void Pause();
  void Stop();
  void Unload();
  void SeekTo(double positionMs);
  void SetVolume(double volume);
  void SetMuted(bool muted);
  void SetRate(double rate);
  NativeClipState State();

  // Window-side activity: movement only feeds the cursor idle
  // timer; a click wakes the HUD (Davi: clique abre).
  void ReportMouseActivity();
  // source names the input stage that saw the click
  // (pointer/mouse/xaml) for the diagnostic log; duplicate
  // reports of one physical click are deduped inside.
  void ReportPointerDown(const char* source = "unknown",
                         double x = -1, double y = -1);
  void SetCursorHidden(bool hidden);
  void SetWindowOccluded(bool occluded);
  // Audio-leg status tick from PlayerEngine's facade callback.
  void OnAudioStatus(bool ended);

 private:
  NativeClipEngine();
  ~NativeClipEngine();
  struct Impl;
  std::unique_ptr<Impl> m_impl;
};

}  // namespace lomatunes
