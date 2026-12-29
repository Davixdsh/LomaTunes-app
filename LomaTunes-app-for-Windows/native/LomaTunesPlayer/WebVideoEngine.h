#pragma once
// Videoclip engine on WebView2 (Chromium, separate processes).
//
// Why: Davi's 0.5.6 log proved Media Foundation rejecting the
// YouTube clip stream (MF_E_INVALID_STREAM_DATA) even as H.264
// 720p in 0.5.7, after the 0.5.6 retry chain collapsed the Windows
// shell. Chromium decodes the progressive MP4 (H.264/AAC) the
// extraction now returns for Windows, and a renderer/GPU failure
// stays inside its own processes: the worst case is an error
// status and JS restoring audio, never the shell. MP4 only: no
// adaptive manifest, no MSE player library, one <video src>.
//
// In-flow DASH (Davi 2026-12-29): the separate AVC video + AAC
// audio streams play joined by Shaka Player (Apache-2.0, vendored
// DASH-only build) from a locally generated SegmentBase MPD whose
// BaseURLs are the two virtual-host segments below; the proxy maps
// each segment to the current load's signed URL + client headers.
// No remux on the main clip path; progressive/local MP4 remains.
//
// Scope is only the clip surface: audio keeps the single
// MediaPlayer in PlayerEngine (SMTC, queue, position), and this
// engine sits behind the same TurboModule status contract, so
// shared JS, controls and the flip logic are unchanged. The
// view hosts the clip through a CoreWebView2
// (visual hosting into a system ContainerVisual island); this
// engine only drives its CoreWebView2. The page is a local file
// on a virtual host with no navigation, no login profile
// (dedicated user-data folder set by the view), no
// downloads/permissions, and stream URLs/headers are never logged.
// Remote MP4 bytes arrive through the chunked Range proxy in the
// .cpp; a local remuxed MP4 is answered from disk by the same
// interception on a second host name (never folder-mapped: a
// mapping applied mid-navigation may not reach the current page,
// which is how the 0.6.3 local clip stalled into code4).
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>

#include "WebVideoPolicy.h"

#include <condition_variable>
#include <cstdint>
#include <functional>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace lomatunes {

struct WebVideoState {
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
  // Surface ack (audit 125): JS/the status bridge can tell "the
  // Fabric surface never mounted" from "mounted, core creating"
  // from "page ready" instead of inferring it from a load
  // timeout. schemaVersion versions this contract (audit 127).
  int schemaVersion = 1;
  bool surfaceMounted = false;
  bool coreReady = false;
  bool pageReady = false;
  bool surfaceVisible = false;
  // Mouse activity over the clip page (steady ms, 0 = none yet)
  // and the recorded cursor-hidden state: the window's cursor
  // idle timer reads these so movement inside the WebView2
  // (another process, invisible to the window subclass) counts
  // as activity and restores the cursor.
  int64_t lastMouseActivityMs = 0;
  bool cursorHidden = false;
};

struct WebVideoDashSource {
  std::string manifest;  // local MPD, virtual-host BaseURLs only
  std::string videoUri;  // signed googlevideo URL, never logged
  std::string audioUri;
  std::vector<std::pair<std::wstring, std::wstring>> videoHeaders;
  std::vector<std::pair<std::wstring, std::wstring>> audioHeaders;
  bool present() const {
    return !manifest.empty() && !videoUri.empty() && !audioUri.empty();
  }
};

class WebVideoEngine {
 public:
  static WebVideoEngine& Instance();

  // Status changes (including ended) for PlayerEngine to emit
  // through the existing onPlaybackStatus bridge + SMTC update.
  void SetStatusCallback(std::function<void(bool ended)> callback);

  // A view is starting async environment/core creation.
  // Returns its surface generation: Attach/MarkCoreFailed/
  // SurfaceTornDown carry it so a stale view (torn down or
  // failed after a newer surface began, or while a valid
  // core is already attached) can never settle a Load
  // that a newer/valid surface is serving, nor poison it.
  uint64_t BeginSurfaceCreation();

  // Called by the Fabric video view on the UI STA when its
  // composition core is created / the surface unmounts.
  // Core creation is async, so a Load may already be
  // queued when Attach arrives; Attach starts the surface
  // invisible (it has no frame yet) and the page-ready
  // handshake releases the queued load. The surface is only
  // revealed by the first-frame status. An Attach from an
  // older generation than the surface still creating or
  // already attached is ignored (and hidden): it must not
  // replace the newer surface.
  // Detach stops playback so a torn-down island never keeps a
  // clip (or its processes) alive.
  void Attach(winrt::Microsoft::Web::WebView2::Core::
                  CoreWebView2 const& core,
              winrt::Microsoft::UI::Dispatching::DispatcherQueue const&
                  dispatcher,
              uint64_t surfaceGeneration,
              std::function<bool(bool)> setSurfaceVisible);
  // Returns false when this core is not the attached one (the
  // view then settles its generation via SurfaceTornDown).
  bool Detach(winrt::Microsoft::Web::WebView2::Core::
                  CoreWebView2 const& core);
  // Environment/core creation failed in the view before
  // any Attach: settle a waiting Load as an error and make the
  // next Load reject immediately, so JS restores audio instead
  // of waiting on a surface that will never exist. Ignored
  // when a valid core is already attached (the failure
  // belongs to another/stale surface attempt) or when a newer
  // surface generation is already pending.
  void MarkCoreFailed(uint64_t surfaceGeneration,
                      std::string code = "WEBVIEW2_RUNTIME_MISSING",
                      std::string message =
                          "O componente WebView2 nao abriu o videoclipe.");
  // True while this surface generation is the pending or
  // attached one (async core creation revalidates with it).
  bool IsSurfaceCurrent(uint64_t surfaceGeneration);
  // active=false prop / minimize / occlusion: pause the page and
  // hide, instead of decoding and sounding hidden. Resume only
  // restores what suspension itself paused.
  void SetSurfaceActive(bool active, uint64_t surfaceGeneration);
  void SetWindowOccluded(bool occluded);
  // Mouse moved over the window/clip (HUD wake + cursor idle).
  void ReportMouseActivity();
  void SetCursorHidden(bool hidden);
  // Window-side mouse activity sink: page mousemove reaches the
  // engine only, so the window registers here to update its
  // cursor idle tick and restore the native cursor immediately.
  void SetMouseActivityCallback(std::function<void()> callback);
  // The view tore down before its async core creation
  // finished, so Detach will never run for it: settle a
  // waiting Load immediately as an error (JS restores audio)
  // instead of leaving it parked until the load timeout.
  // Same stale/attached guards as MarkCoreFailed, and it does
  // not poison the next Load: a remounted surface may still
  // serve it through the normal queued-load path.
  void SurfaceTornDown(uint64_t surfaceGeneration);
  void SetResizeMode(std::string mode, uint64_t surfaceGeneration = 0);

  // Blocking load (worker thread, like PlayerEngine::LoadAsync):
  // posts the load to the page and waits for canplay/error with a
  // bounded timeout. One attempt only; failure returns an error
  // state and JS restores audio (0.5.7 containment stays). `uri`
  // is a remote MP4 URL or a local remuxed MP4 (file:// URI or
  // plain path); anything else is rejected before the page sees it.
  WebVideoState Load(std::string uri,
                     std::vector<std::pair<std::wstring, std::wstring>> headers,
                     double positionMs, bool shouldPlay, double volume,
                     bool muted, double rate,
                     std::string title = "", std::string artist = "",
                     std::string album = "",
                     std::string artworkUrl = "",
                     WebVideoDashSource dash = {});
  // A superseding load/unload cancels a Load still parked in
  // its wait immediately (generation bump + settle + headers/
  // local cleared + page unload), instead of the new load
  // queueing behind it to PLAYER_BUSY while the ghost clip
  // keeps the surface. No-op when nothing is in flight.
  void CancelPendingLoad();
  // F11/Esc pressed while the WebView2 child (another process,
  // unsubclassable) holds keyboard focus: the window registers
  // its toggle here and returns true when it consumed the key
  // (F11 always, Esc only in full screen).
  void SetFullscreenKeyCallback(std::function<bool(bool escape)> callback);
  // F11/Esc key-up from the clip page: releases the window's
  // dedupe mark into a tombstone, so a same-source fast second
  // tap queues while a late duplicate report of the first press
  // from another path is still deduped.
  void SetFullscreenKeyReleaseCallback(
      std::function<void(bool escape)> callback);
  void Play();
  void Pause();
  void Stop();
  void Unload();
  void SeekTo(double positionMs);
  void SetVolume(double volume);
  void SetMuted(bool muted);
  void SetRate(double rate);
  WebVideoState State();
  void ReportError(std::string code, std::string message);

 private:
  WebVideoEngine() = default;
  // Configure the attached core's core and navigate to
  // the local page (UI STA, from Attach).
  void StartCore(winrt::Microsoft::Web::WebView2::Core::
                     CoreWebView2 const& core);
  bool ConfigureCore(
      winrt::Microsoft::Web::WebView2::Core::CoreWebView2 const& core);
  void OnPageMessage(std::string json);
  void Fail(std::string code, std::string message, int httpStatus = 0);
  // Fail's state mutation with m_mutex already held (returns
  // the load generation), plus its notify/hide/emit tail with
  // no lock held. MarkCoreFailed/SurfaceTornDown run their
  // guards and the failure under one lock so an Attach or a
  // fresh Load cannot slip between check and settle.
  uint64_t FailLocked(std::string code, std::string message,
                      int httpStatus = 0);
  void NotifyFailure(uint64_t generation);
  // Command delivery with per-type queue policy (WebVideoPolicy):
  // commands issued before page-ready queue instead of dropping,
  // TryEnqueue failure requeues, and a command never runs inline
  // off the dispatcher STA.
  void PostCommand(std::string json,
                   web_video::CommandKind kind =
                       web_video::CommandKind::kOther,
                   uint64_t generation = 0);
  void FlushCommandQueue();
  // Reveal/hide with ack + bounded retry: the recorded desired
  // state is re-applied until the view confirms the opacity, so
  // one lost dispatch cannot leave the surface at opacity 0 (or
  // grey-visible) forever. Generation-guarded when nonzero.
  // Re-applying the same desired state does not refill the
  // bounded retry budget from status/watchdog ticks (refill is
  // time-gated in the .cpp).
  void SetSurfaceVisible(bool visible, uint64_t generation = 0);
  void ApplySurfaceVisible();
  void StartWatchdogLocked();
  void WatchdogTick();
  void UpdateSuspension(bool active, bool occluded,
                        uint64_t surfaceGeneration);
  void FailForGeneration(uint64_t generation, std::string code,
                         std::string message, int httpStatus = 0);
  void Notify(bool ended = false);
  // Proxy evidence for error specificity: the page only sees a
  // media-element error, so a 403/410 from the CDN is recorded
  // here (with its load generation) and mapped to
  // STREAM_URL_EXPIRED when the element/load then fails.
  void RecordProxyHttpStatus(int status, uint64_t generation);

  std::mutex m_mutex;
  std::condition_variable m_cv;
  WebVideoState m_state;
  std::function<void(bool)> m_onStatus;
  winrt::Microsoft::Web::WebView2::Core::
      CoreWebView2 m_core{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue m_dispatcher{nullptr};
  std::function<bool(bool)> m_setSurfaceVisible;
  // Recorded surface visibility. False from Attach and every
  // Load start; true only after the first-frame status reveals
  // the surface. Load/Fail/Unload can run before async
  // core creation finishes, so the flag is recorded
  // under the lock and Attach forces invisible regardless.
  bool m_surfaceVisible = false;
  bool m_surfaceVisibleAcked = false;
  // Visibility sequence + attempts: an ack/retry only counts
  // for the exact desired-state request that issued it, and
  // the total tries per request are bounded (the watchdog
  // piggyback and status reveal must not refill the budget).
  uint64_t m_surfaceVisibleSeq = 0;
  int m_surfaceVisibleAttempts = 0;
  int64_t m_surfaceVisibleResetMs = 0;
  web_video::CommandQueue m_commandQueue;
  // Flush reentrancy guard: PostCommand flushes queued older
  // commands before posting a newer one, and the flush itself
  // posts through PostCommand.
  bool m_flushingCommandQueue = false;
  // Per-stage watchdog timestamps (steady ms, 0 = not entered).
  int64_t m_attachMs = 0;
  int64_t m_loadPostedMs = 0;
  int64_t m_seekStartedMs = 0;
  int64_t m_loadedMs = 0;
  int64_t m_lastProgressMs = 0;
  double m_lastProgressPositionMs = -1;
  bool m_expectingPageReady = false;
  bool m_handshakeRetryUsed = false;
  bool m_pageErrorRecoveryUsed = false;
  bool m_recoveryInProgress = false;
  int m_recoveriesInWindow = 0;
  int64_t m_recoveryWindowStartMs = 0;
  bool m_configuredCoreValid = false;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2
      m_configuredCore{nullptr};
  // Resource filters already added to a core (ConfigureCore
  // retry after a partial failure must not accumulate duplicate
  // filters, which would invoke the request handler repeatedly).
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2
      m_filterCore{nullptr};
  int m_resourceFilterCount = 0;
  bool m_surfaceActive = true;
  bool m_windowOccluded = false;
  bool m_suspendedPlaying = false;
  // Surface generation that recorded the current surfaceActive
  // state: a suspension from a previous surface is stale for a
  // newly attached one and is revalidated at Attach/ApplyProps.
  uint64_t m_suspensionSurfaceGeneration = 0;
  int64_t m_lastMouseActivityMs = 0;
  bool m_cursorHidden = false;
  std::function<void()> m_onMouseActivity;
  int64_t m_lastStatusNotifyMs = 0;
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer
      m_watchdogTimer{nullptr};
  // Dispatcher the watchdog timer is bound to: a timer created
  // on a dead surface's dispatcher never ticks again, so a
  // dispatcher change (or Detach) resets it.
  winrt::Microsoft::UI::Dispatching::DispatcherQueue
      m_watchdogDispatcher{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer::Tick_revoker
      m_watchdogTick;
  bool m_coreReady = false;
  bool m_pageReady = false;
  bool m_coreFailed = false;
  // Latest surface generation handed out, the one still
  // creating its core (0 once attached/failed/torn
  // down), and the generation of the attached core.
  uint64_t m_surfaceGeneration = 0;
  uint64_t m_pendingSurfaceGeneration = 0;
  uint64_t m_attachedSurfaceGeneration = 0;
  uint64_t m_loadGeneration = 0;
  bool m_loadSettled = true;
  std::string m_pendingLoadJson;
  // The current load command, kept so an Attach of a fresh
  // surface mid-load can requeue it for the new page instead
  // of the load parking until timeout on a dead core.
  std::string m_currentLoadJson;
  // The one remote URI the proxy may fetch for the current
  // load (exact match): a stale clip's request must never be
  // served with the new load's headers, nor vice versa.
  std::string m_proxyUri;
  std::function<bool(bool)> m_onFullscreenKey;
  std::function<void(bool)> m_onFullscreenKeyRelease;
  bool m_processRecoveryAttempted = false;
  std::string m_resizeMode = "contain";
  std::vector<std::pair<std::wstring, std::wstring>> m_headers;
  int m_lastProxyHttpStatus = 0;
  uint64_t m_lastProxyGeneration = 0;
  // Stage-log cap: seeked/playing fire on every seek and every
  // resume, and a line each evicted the bounded log ring. Only
  // the first of each per load generation logs (the generation
  // it was logged for); every other stage still logs.
  uint64_t m_loggedSeekedGeneration = 0;
  uint64_t m_loggedPlayingGeneration = 0;
  // The one local remux file the current load may read through
  // lomatunes-media.local (path + its percent-encoded segment).
  // Cleared on unload/failure/detach and replaced per load, so a
  // stale request can never reach another clip's file.
  std::wstring m_localMediaPath;
  std::string m_localMediaSegment;
  // In-flow DASH sides for the current load (dash-video /
  // dash-audio virtual segments). Cleared with the local binding
  // on unload/failure/detach, replaced per load.
  std::string m_dashVideoUri;
  std::string m_dashAudioUri;
  std::vector<std::pair<std::wstring, std::wstring>> m_dashVideoHeaders;
  std::vector<std::pair<std::wstring, std::wstring>> m_dashAudioHeaders;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      WebMessageReceived_revoker m_message;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      ProcessFailed_revoker m_processFailed;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      NavigationStarting_revoker m_navigation;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      NavigationCompleted_revoker m_navigationCompleted;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      DOMContentLoaded_revoker m_domContentLoaded;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      NewWindowRequested_revoker m_newWindow;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      DownloadStarting_revoker m_download;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      PermissionRequested_revoker m_permission;
  winrt::Microsoft::Web::WebView2::Core::CoreWebView2::
      WebResourceRequested_revoker m_resourceRequested;
};

}  // namespace lomatunes
