#include "pch.h"
#include "AppIdentity.h"
#include "AudioEngineFacade.h"
#include "HttpRangeStream.h"
#include "NativeClipEngine.h"
#include "NativeClipPolicy.h"
#include "PlayerLog.h"

#include <winrt/Windows.Media.Core.h>
#include <winrt/Windows.Media.Playback.h>
#include <winrt/Windows.Storage.Streams.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace lomatunes {
namespace {

using winrt::Windows::Media::Core::MediaSource;
using winrt::Windows::Media::Playback::MediaPlayer;
using winrt::Windows::Media::Playback::MediaPlaybackState;

int64_t NowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

bool StartsWith(const std::string& value, const char* prefix) {
  return value.rfind(prefix, 0) == 0;
}

std::wstring Widen(const std::string& text) {
  if (text.empty()) return L"";
  int size = MultiByteToWideChar(CP_UTF8, 0, text.data(),
                                 static_cast<int>(text.size()),
                                 nullptr, 0);
  if (size <= 0) return L"";
  std::wstring wide(size, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(),
                      static_cast<int>(text.size()), wide.data(), size);
  return wide;
}

// Local forms -> file URI for MediaSource. CI synthetic clips
// live under the app data dir (ci-synthetic\) so the harness
// needs no absolute path in JS.
std::wstring LocalFileUri(const std::string& uri) {
  if (StartsWith(uri, "loma-ci:")) {
    std::wstring base = lomatunes_identity::DataDir();
    if (base.empty()) return L"";
    return L"file:///" + base + L"\\ci-synthetic\\" +
           Widen(uri.substr(8));
  }
  if (StartsWith(uri, "file://") || StartsWith(uri, "file:")) {
    return Widen(uri);
  }
  if (uri.size() > 2 && uri[1] == ':' &&
      (uri[2] == '\\' || uri[2] == '/')) {
    return L"file:///" + Widen(uri);
  }
  return L"";
}

bool IsRemote(const std::string& uri) {
  return StartsWith(uri, "https://") || StartsWith(uri, "http://");
}

}  // namespace

struct NativeClipEngine::Impl {
  std::mutex mutex;
  std::condition_variable cv;
  NativeClipState state;
  std::function<void(bool)> statusCallback;

  // Surface (UI STA objects; touched only via dispatcher or
  // from Attach/Detach which run on that thread).
  winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement element{
      nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{
      nullptr};
  std::function<bool(bool)> setVisible;
  uint64_t surfaceGeneration = 0;
  uint64_t nextSurfaceGeneration = 1;
  bool surfaceActive = true;
  bool surfaceFailed = false;
  std::string surfaceErrorCode;
  std::string surfaceError;
  double frameWidth = 0;
  double frameHeight = 0;
  std::string resizeMode = "contain";

  // Video leg.
  MediaPlayer player{nullptr};
  std::shared_ptr<HttpRangeState> rangeState;
  MediaPlayer::MediaOpened_revoker openedRevoker;
  MediaPlayer::MediaFailed_revoker failedRevoker;
  MediaPlayer::MediaEnded_revoker endedRevoker;
  MediaPlayer::VideoFrameAvailable_revoker frameRevoker;
  winrt::Windows::Media::Playback::MediaPlaybackSession::
      SeekCompleted_revoker seekRevoker;
  winrt::Windows::Media::Playback::MediaPlaybackSession::
      PlaybackStateChanged_revoker stateRevoker;

  // Load / transport intent.
  uint64_t loadGeneration = 0;
  bool loadCancelled = false;
  bool shouldPlay = false;
  bool audioLoaded = false;
  bool videoOpened = false;
  bool holdAudioForVideo = false;
  bool holdVideoForAudio = false;
  int64_t videoBufferingSinceMs = 0;
  int64_t audioBufferingSinceMs = 0;
  int64_t lastDriftSeekMs = 0;
  double lastAudioPosMs = -1;
  int64_t lastAudioAdvanceMs = 0;
  bool holdVideoAudioStalled = false;
  int64_t seekStartedMs = 0;
  double seekTargetMs = 0;
  bool seekRetried = false;
  double baseRate = 1;
  bool occluded = false;
  std::thread syncThread;
  std::atomic<bool> syncRunning{false};

  void Notify(bool ended = false) {
    std::function<void(bool)> cb;
    {
      std::lock_guard lock(mutex);
      cb = statusCallback;
    }
    if (cb) {
      try { cb(ended); } catch (...) {}
    }
  }

  void SetError(const std::string& code, const std::string& message,
                int httpStatus = 0) {
    {
      std::lock_guard lock(mutex);
      state.errorCode = code;
      state.error = message;
      state.httpStatus = httpStatus;
      state.playing = false;
      state.buffering = false;
    }
    cv.notify_all();
    Notify(false);
  }

  bool PostToUi(std::function<void()> work) {
    winrt::Microsoft::UI::Dispatching::DispatcherQueue queue{nullptr};
    {
      std::lock_guard lock(mutex);
      queue = dispatcher;
    }
    if (!queue) return false;
    if (queue.HasThreadAccess()) {
      try { work(); } catch (...) {}
      return true;
    }
    try {
      return queue.TryEnqueue([work = std::move(work)] {
        try { work(); } catch (...) {}
      });
    } catch (...) {
      return false;
    }
  }

  // Ack check runs on the UI thread through the view callback.
  void RefreshSurfaceVisible() {
    std::function<bool(bool)> ack;
    bool want = false;
    {
      std::lock_guard lock(mutex);
      ack = setVisible;
      want = surfaceActive && state.active;
    }
    if (!ack) return;
    PostToUi([this, ack, want] {
      bool acked = false;
      try { acked = ack(want); } catch (...) {}
      bool changed = false;
      {
        std::lock_guard lock(mutex);
        const bool visible = want && acked;
        changed = visible != state.surfaceVisible;
        state.surfaceVisible = visible;
      }
      cv.notify_all();
      if (changed) Notify(false);
    });
  }

  double VideoPositionMs() {
    try {
      if (!player) return 0;
      return std::chrono::duration_cast<std::chrono::milliseconds>(
                 player.PlaybackSession().Position())
          .count();
    } catch (...) {
      return 0;
    }
  }

  bool VideoBuffering() {
    try {
      if (!player) return false;
      auto session = player.PlaybackSession();
      auto playbackState = session.PlaybackState();
      return playbackState == MediaPlaybackState::Buffering ||
             playbackState == MediaPlaybackState::Opening;
    } catch (...) {
      return false;
    }
  }

  void ApplyVideoRate(double rate) {
    try {
      if (player) player.PlaybackSession().PlaybackRate(rate);
    } catch (...) {}
  }

  void SeekVideo(double positionMs) {
    try {
      if (player) {
        player.PlaybackSession().Position(
            std::chrono::milliseconds(
                static_cast<int64_t>(std::max(0.0, positionMs))));
      }
    } catch (...) {}
  }

  void StartSyncThread() {
    if (syncRunning.exchange(true)) return;
    syncThread = std::thread([this] { SyncLoop(); });
    syncThread.detach();
  }

  void SyncLoop() {
    int64_t lastNotifyMs = 0;
    while (syncRunning.load()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(200));
      bool active = false;
      bool playingIntent = false;
      {
        std::lock_guard lock(mutex);
        active = state.active && state.errorCode.empty();
        playingIntent = shouldPlay;
      }
      if (!active) continue;
      auto audio = AudioEngineFacade::Instance().Status();
      const double videoMs = VideoPositionMs();
      bool audioUnavailable = false;
      {
        std::lock_guard lock(mutex);
        audioUnavailable = state.audioUnavailable;
      }
      if (audioUnavailable) {
        audio.positionMs = videoMs;
        audio.playing = playingIntent;
        audio.buffering = false;
        audio.ended = false;
      }
      const bool videoBuffering = VideoBuffering();
      const int64_t now = NowMs();
      bool endedNow = false;
      {
        std::lock_guard lock(mutex);
        if (!state.active) continue;
        state.driftMs = videoMs - audio.positionMs;
        if (videoMs > state.presentedMediaTimeMs + 10) {
          if (state.presentedFrames < 0) state.presentedFrames = 0;
          state.presentedFrames++;
          state.presentedMediaTimeMs = videoMs;
        }
        state.buffering =
            videoBuffering || audio.buffering ||
            holdAudioForVideo || holdVideoForAudio;
        state.playing = playingIntent && audio.playing &&
                        !state.buffering && state.loaded;
        // Position publishes the audio clock (master), except
        // while a joint seek is pending: the old position
        // stays until a frame at the target presents.
        if (!state.seekPending) state.positionMs = audio.positionMs;
        if (audio.durationMs > 0) {
          state.durationMs = std::max(state.durationMs,
                                      audio.durationMs);
        }
        if (audio.ended && state.loaded && !state.ended) {
          state.ended = true;
          state.playing = false;
          endedNow = true;
        }
      }
      if (endedNow) {
        player_log::Write("nativeclip ended audio-leg");
        Notify(true);
        continue;
      }
      if (!playingIntent) continue;
      // Audio stall watchdog: intent playing but the audio
      // clock never advances (device lost, dead stream) --
      // hold the image instead of drifting unbounded.
      if (!audioUnavailable) {
        if (audio.positionMs > lastAudioPosMs + 10) {
          lastAudioPosMs = audio.positionMs;
          lastAudioAdvanceMs = now;
          if (holdVideoAudioStalled) {
            holdVideoAudioStalled = false;
            SeekVideo(audio.positionMs);
            try { if (player) player.Play(); } catch (...) {}
            player_log::Write("nativeclip resume video audio-advanced");
            Notify(false);
          }
        } else if (!lastAudioAdvanceMs) {
          lastAudioAdvanceMs = now;
          lastAudioPosMs = audio.positionMs;
        } else if (now - lastAudioAdvanceMs > 4000 &&
                   !holdVideoAudioStalled) {
          holdVideoAudioStalled = true;
          try { if (player) player.Pause(); } catch (...) {}
          player_log::Write("nativeclip hold video audio-stalled");
          Notify(false);
        }
      }

      // Buffering on one leg holds the other, after grace.
      if (videoBuffering && audio.playing) {
        if (!videoBufferingSinceMs) videoBufferingSinceMs = now;
        if (now - videoBufferingSinceMs > 800 &&
            now - videoBufferingSinceMs <= 4000 &&
            !holdAudioForVideo) {
          holdAudioForVideo = true;
          AudioEngineFacade::Instance().Pause();
          player_log::Write("nativeclip hold audio video-buffering");
          Notify(false);
        } else if (holdAudioForVideo &&
                   now - videoBufferingSinceMs > 4000) {
          // Max hold: a leg buffering forever (dead stream)
          // must not freeze the other leg forever.
          holdAudioForVideo = false;
          videoBufferingSinceMs = now;
          AudioEngineFacade::Instance().Play();
          player_log::Write("nativeclip hold audio released max-hold");
          Notify(false);
        }
      } else {
        videoBufferingSinceMs = 0;
        if (holdAudioForVideo && !videoBuffering) {
          holdAudioForVideo = false;
          // Rejoin at the audio clock before resuming sound.
          SeekVideo(audio.positionMs);
          AudioEngineFacade::Instance().Play();
          player_log::Write("nativeclip resume audio video-ready");
          Notify(false);
        }
      }
      if (audio.buffering && !videoBuffering) {
        if (!audioBufferingSinceMs) audioBufferingSinceMs = now;
        if (now - audioBufferingSinceMs > 800 &&
            now - audioBufferingSinceMs <= 4000 &&
            !holdVideoForAudio) {
          holdVideoForAudio = true;
          try { if (player) player.Pause(); } catch (...) {}
          player_log::Write("nativeclip hold video audio-buffering");
          Notify(false);
        } else if (holdVideoForAudio &&
                   now - audioBufferingSinceMs > 4000) {
          holdVideoForAudio = false;
          audioBufferingSinceMs = now;
          try { if (player) player.Play(); } catch (...) {}
          player_log::Write("nativeclip hold video released max-hold");
          Notify(false);
        }
      } else {
        audioBufferingSinceMs = 0;
        if (holdVideoForAudio && !audio.buffering) {
          holdVideoForAudio = false;
          SeekVideo(audio.positionMs);
          try { if (player) player.Play(); } catch (...) {}
          player_log::Write("nativeclip resume video audio-ready");
          Notify(false);
        }
      }

      // Joint-seek completion / watchdog.
      bool seekPending = false;
      {
        std::lock_guard lock(mutex);
        seekPending = state.seekPending;
      }
      if (seekPending) {
        const bool atTarget =
            std::abs(videoMs - seekTargetMs) <= 600 &&
            std::abs(audio.positionMs - seekTargetMs) <= 900 &&
            !videoBuffering;
        if (atTarget) {
          {
            std::lock_guard lock(mutex);
            state.seekPending = false;
            state.positionMs = audio.positionMs;
          }
          player_log::Write(
              "nativeclip seek settled gen=" +
              std::to_string(state.seekGeneration) +
              " driftMs=" +
              std::to_string(static_cast<int64_t>(state.driftMs)));
          Notify(false);
        } else if (now - seekStartedMs > 6000) {
          if (!seekRetried) {
            seekRetried = true;
            seekStartedMs = now;
            SeekVideo(seekTargetMs);
            player_log::Write("nativeclip seek watchdog retry");
          } else {
            {
              std::lock_guard lock(mutex);
              state.seekPending = false;
              state.positionMs = audio.positionMs;
            }
            player_log::Write("nativeclip seek watchdog settled-honest");
            Notify(false);
          }
        }
        continue;
      }

      // Drift correction while both legs actually play.
      if (audio.playing && !videoBuffering && !audio.buffering &&
          !holdAudioForVideo && !holdVideoForAudio) {
        auto decision = native_clip::DecideSync(
            videoMs - audio.positionMs, baseRate);
        if (decision.action == native_clip::SyncAction::kSeekVideo) {
          if (now - lastDriftSeekMs > 2000) {
            lastDriftSeekMs = now;
            SeekVideo(audio.positionMs);
            player_log::Write(
                "nativeclip drift seek driftMs=" +
                std::to_string(static_cast<int64_t>(
                    videoMs - audio.positionMs)));
          }
        } else {
          ApplyVideoRate(decision.videoRate);
        }
      }
      if (now - lastNotifyMs >= 1000) {
        lastNotifyMs = now;
        Notify(false);
      }
    }
  }
};

NativeClipEngine::NativeClipEngine() : m_impl(std::make_unique<Impl>()) {}
NativeClipEngine::~NativeClipEngine() = default;

NativeClipEngine& NativeClipEngine::Instance() {
  static NativeClipEngine engine;
  return engine;
}

void NativeClipEngine::SetStatusCallback(
    std::function<void(bool)> callback) {
  std::lock_guard lock(m_impl->mutex);
  m_impl->statusCallback = std::move(callback);
}

uint64_t NativeClipEngine::BeginSurfaceCreation() {
  std::lock_guard lock(m_impl->mutex);
  m_impl->surfaceGeneration = m_impl->nextSurfaceGeneration++;
  m_impl->surfaceFailed = false;
  m_impl->state.surfaceMounted = false;
  m_impl->state.surfaceVisible = false;
  return m_impl->surfaceGeneration;
}

bool NativeClipEngine::IsSurfaceCurrent(uint64_t generation) {
  std::lock_guard lock(m_impl->mutex);
  return generation == m_impl->surfaceGeneration;
}

void NativeClipEngine::Attach(
    winrt::Microsoft::UI::Xaml::Controls::MediaPlayerElement element,
    winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher,
    uint64_t generation,
    std::function<bool(bool)> setVisible) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    if (generation != impl.surfaceGeneration) return;
    impl.element = element;
    impl.dispatcher = dispatcher;
    impl.setVisible = std::move(setVisible);
    impl.surfaceFailed = false;
    impl.state.surfaceMounted = true;
    impl.state.coreReady = true;
    impl.state.pageReady = true;
  }
  // Bind the player if a load already created one.
  impl.PostToUi([&impl] {
    try {
      if (impl.element && impl.player) {
        impl.element.SetMediaPlayer(impl.player);
      }
    } catch (...) {}
  });
  impl.RefreshSurfaceVisible();
  impl.Notify(false);
}

void NativeClipEngine::Detach(uint64_t generation) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    if (generation != impl.surfaceGeneration) return;
    impl.element = nullptr;
    impl.setVisible = nullptr;
    impl.state.surfaceMounted = false;
    impl.state.surfaceVisible = false;
  }
  impl.cv.notify_all();
  impl.Notify(false);
}

void NativeClipEngine::SurfaceTornDown(uint64_t generation) {
  Detach(generation);
}

void NativeClipEngine::MarkSurfaceFailed(uint64_t generation,
                                         const char* code,
                                         const char* message) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    if (generation != impl.surfaceGeneration) return;
    impl.surfaceFailed = true;
    impl.surfaceErrorCode = code;
    impl.surfaceError = message;
    impl.state.surfaceVisible = false;
  }
  impl.cv.notify_all();
  if (impl.state.active) impl.SetError(code, message);
}

void NativeClipEngine::SetSurfaceActive(bool active,
                                        uint64_t generation) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    if (generation != impl.surfaceGeneration) return;
    impl.surfaceActive = active;
    if (!active) impl.state.surfaceVisible = false;
  }
  impl.RefreshSurfaceVisible();
}

void NativeClipEngine::SetResizeMode(const std::string& mode,
                                     uint64_t generation) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    if (generation != impl.surfaceGeneration) return;
    impl.resizeMode = mode;
  }
  impl.PostToUi([&impl, mode] {
    try {
      if (!impl.element) return;
      using winrt::Microsoft::UI::Xaml::Media::Stretch;
      impl.element.Stretch(mode == "cover" ? Stretch::UniformToFill
                           : mode == "stretch" ? Stretch::Fill
                                               : Stretch::Uniform);
    } catch (...) {}
  });
}

void NativeClipEngine::SurfaceLayoutChanged(uint64_t generation,
                                            double width,
                                            double height) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    if (generation != impl.surfaceGeneration) return;
    const bool changed = width != impl.frameWidth ||
                         height != impl.frameHeight;
    impl.frameWidth = width;
    impl.frameHeight = height;
    if (changed) {
      // Layout invalidates the ack (F11/resize/DPI).
      impl.state.surfaceVisible = false;
    }
  }
  impl.RefreshSurfaceVisible();
}

NativeClipState NativeClipEngine::Load(NativeClipLoadRequest request) {
  auto& impl = *m_impl;
  const uint64_t generation = ++impl.loadGeneration;
  {
    std::lock_guard lock(impl.mutex);
    impl.loadCancelled = false;
    impl.shouldPlay = request.shouldPlay;
    impl.baseRate = std::clamp(request.rate, 0.25, 4.0);
    impl.audioLoaded = false;
    impl.videoOpened = false;
    impl.holdAudioForVideo = false;
    impl.holdVideoForAudio = false;
    impl.state = NativeClipState{};
    impl.state.active = true;
    impl.state.buffering = true;
    impl.state.positionMs = std::max(0.0, request.positionMs);
    impl.state.durationMs = std::max(0.0, request.durationMs);
    impl.state.volume = std::clamp(request.volume, 0.0, 1.0);
    impl.state.muted = request.muted;
    impl.state.rate = impl.baseRate;
    impl.state.surfaceMounted = impl.element != nullptr;
    impl.state.coreReady = impl.element != nullptr;
    impl.state.pageReady = impl.element != nullptr;
  }
  player_log::Write(
      "nativeclip load begin route=native-media positionMs=" +
      std::to_string(static_cast<int64_t>(request.positionMs)) +
      " shouldPlay=" + (request.shouldPlay ? "1" : "0"));
  impl.RefreshSurfaceVisible();
  impl.Notify(false);

  // --- video leg (muted, image only) ---
  try {
    if (!impl.player) {
      impl.player = MediaPlayer();
      impl.player.AutoPlay(false);
      impl.player.CommandManager().IsEnabled(false);
      impl.player.IsMuted(true);
      impl.player.Volume(0);
      // Frame server stays OFF: enabling it diverts frames
      // to VideoFrameAvailable and the MediaPlayerElement
      // presents black (CI synthetic gate proved it: frames
      // counted, pixels black). Heartbeat comes from the
      // playback session position advancing (sync loop).
      auto session = impl.player.PlaybackSession();
      impl.openedRevoker = impl.player.MediaOpened(
          winrt::auto_revoke, [this](MediaPlayer const& sender, auto&&) {
            auto& impl2 = *m_impl;
            {
              std::lock_guard lock(impl2.mutex);
              impl2.videoOpened = true;
              try {
                auto s = sender.PlaybackSession();
                impl2.state.width = s.NaturalVideoWidth();
                impl2.state.height = s.NaturalVideoHeight();
                double duration = std::chrono::duration_cast<
                                      std::chrono::milliseconds>(
                                      s.NaturalDuration())
                                      .count();
                if (duration > 0) {
                  impl2.state.durationMs =
                      std::max(impl2.state.durationMs, duration);
                }
              } catch (...) {}
            }
            {
              std::lock_guard lock(impl2.mutex);
              if (impl2.state.width > 0 &&
                  !impl2.state.firstFrameReady) {
                // Opened with a real video size while the leg
                // is playing to present: first frame follows
                // immediately; pixel proof is the CI gate /
                // Davi's screen, never this flag alone.
                impl2.state.firstFrameReady = true;
                if (impl2.state.presentedFrames < 0) {
                  impl2.state.presentedFrames = 0;
                }
              }
            }
            player_log::Write("nativeclip video opened");
            impl2.cv.notify_all();
            impl2.Notify(false);
          });
      impl.failedRevoker = impl.player.MediaFailed(
          winrt::auto_revoke,
          [this](MediaPlayer const&,
                 winrt::Windows::Media::Playback::
                     MediaPlayerFailedEventArgs const& args) {
            int64_t hr = 0;
            try {
              hr = static_cast<int64_t>(args.ExtendedErrorCode().value);
            } catch (...) {}
            // Stream counters separate "MF refused the stream
            // before reading" (0 reads) from "read init/sidx
            // then rejected the container".
            std::string stats;
            if (auto rs = m_impl->rangeState) {
              std::lock_guard lock(rs->mutex);
              stats = " reads=" + std::to_string(rs->readRequests) +
                      " netReq=" +
                      std::to_string(rs->networkRequests) +
                      " netBytes=" +
                      std::to_string(rs->networkBytes) +
                      " size=" + std::to_string(rs->size) +
                      " http=" + std::to_string(rs->lastHttpStatus);
            }
            player_log::Write(
                "nativeclip video failed hr=" + std::to_string(hr) +
                stats);
            m_impl->SetError(
                "NATIVE_CLIP_MEDIA_FAILED",
                "A mídia nativa do Windows não conseguiu abrir a "
                "imagem do videoclipe.");
          });
      impl.endedRevoker = impl.player.MediaEnded(
          winrt::auto_revoke, [this](MediaPlayer const&, auto&&) {
            auto& impl2 = *m_impl;
            auto audio = AudioEngineFacade::Instance().Status();
            bool endedNow = false;
            {
              std::lock_guard lock(impl2.mutex);
              // Video leg shorter: hold last frame, audio
              // drives the real end. Only end together.
              if (audio.ended ||
                  (audio.durationMs > 0 &&
                   audio.positionMs >= audio.durationMs - 2000)) {
                impl2.state.ended = true;
                impl2.state.playing = false;
                endedNow = true;
              }
            }
            player_log::Write(
                std::string("nativeclip video ended endedNow=") +
                (endedNow ? "1" : "0"));
            if (endedNow) impl2.Notify(true);
          });
      impl.seekRevoker = session.SeekCompleted(
          winrt::auto_revoke, [this](auto&&, auto&&) {
            auto& impl2 = *m_impl;
            bool settled = false;
            {
              std::lock_guard lock(impl2.mutex);
              if (impl2.state.seekPending &&
                  std::abs(impl2.VideoPositionMs() -
                           impl2.seekTargetMs) <= 900) {
                impl2.state.seekPending = false;
                settled = true;
              }
            }
            if (settled) impl2.Notify(false);
          });
      impl.stateRevoker = session.PlaybackStateChanged(
          winrt::auto_revoke, [this](auto&&, auto&&) {
            m_impl->Notify(false);
          });
    }
    impl.player.IsMuted(true);
    impl.player.Volume(0);
    impl.PostToUi([&impl] {
      try {
        if (impl.element && impl.player) {
          impl.element.SetMediaPlayer(impl.player);
          impl.element.AreTransportControlsEnabled(false);
        }
      } catch (...) {}
    });

    MediaSource source{nullptr};
    if (IsRemote(request.videoUri)) {
      auto rangeState = std::make_shared<HttpRangeState>();
      rangeState->uri = winrt::Windows::Foundation::Uri(
          winrt::to_hstring(request.videoUri));
      rangeState->headers = request.videoHeaders;
      rangeState->contentType = L"video/mp4";
      rangeState->generation = generation;
      impl.rangeState = rangeState;
      // Probe (size/type) with the exact client headers; a
      // 403/410 here is an expired signed URL, named as such.
      HttpRangeStream::ProbeAsync(rangeState).get();
      if (!rangeState->sizeKnown || rangeState->size == 0) {
        // MF sees Size()==0 as an empty stream and fails
        // opaquely; name it here instead.
        impl.SetError("STREAM_SIZE_UNKNOWN",
                      "O servidor não informou o tamanho do "
                      "videoclipe.");
        return State();
      }
      // One content type everywhere: the probe may overwrite
      // the preset with the CDN's answer (sometimes
      // octet-stream); CreateFromStream and the stream's
      // IContentTypeProvider must agree on a video type.
      if (rangeState->contentType.rfind(L"video/", 0) != 0) {
        rangeState->contentType = L"video/mp4";
      }
      auto stream = winrt::make<HttpRangeStream>(rangeState);
      source = MediaSource::CreateFromStream(
          stream, winrt::hstring(rangeState->contentType));
    } else {
      std::wstring fileUri = LocalFileUri(request.videoUri);
      if (fileUri.empty()) {
        impl.SetError("STREAM_INVALID_MEDIA_URL",
                      "A extração não retornou URL de mídia.");
        return State();
      }
      source = MediaSource::CreateFromUri(
          winrt::Windows::Foundation::Uri(winrt::hstring(fileUri)));
    }
    impl.player.Source(source);
    if (request.positionMs > 0) impl.SeekVideo(request.positionMs);
  } catch (winrt::hresult_error const& error) {
    player_log::Write(
        "nativeclip video source failed hr=" +
        std::to_string(static_cast<int64_t>(error.code())));
    impl.SetError("NATIVE_CLIP_MEDIA_FAILED",
                  "A mídia nativa do Windows não conseguiu abrir a "
                  "imagem do videoclipe.");
    return State();
  } catch (...) {
    impl.SetError("NATIVE_CLIP_MEDIA_FAILED",
                  "A mídia nativa do Windows não conseguiu abrir a "
                  "imagem do videoclipe.");
    return State();
  }

  // --- audio leg (LomaAudioEngine, master clock) ---
  {
    AudioEngineLoadRequest audioRequest;
    audioRequest.trackId = request.trackId;
    audioRequest.uri = StartsWith(request.audioUri, "loma-ci:")
        ? std::string()
        : request.audioUri;
    if (StartsWith(request.audioUri, "loma-ci:")) {
      std::wstring base = lomatunes_identity::DataDir();
      std::wstring path = base + L"\\ci-synthetic\\" +
                          Widen(request.audioUri.substr(8));
      int size = WideCharToMultiByte(CP_UTF8, 0, path.data(),
                                     static_cast<int>(path.size()),
                                     nullptr, 0, nullptr, nullptr);
      audioRequest.uri.assign(size, '\0');
      WideCharToMultiByte(CP_UTF8, 0, path.data(),
                          static_cast<int>(path.size()),
                          audioRequest.uri.data(), size, nullptr,
                          nullptr);
    }
    for (auto const& header : request.audioHeaders) {
      auto narrow = [](const std::wstring& wide) {
        int size = WideCharToMultiByte(
            CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()),
            nullptr, 0, nullptr, nullptr);
        std::string out(size, '\0');
        WideCharToMultiByte(CP_UTF8, 0, wide.data(),
                            static_cast<int>(wide.size()), out.data(),
                            size, nullptr, nullptr);
        return out;
      };
      audioRequest.headers.emplace_back(narrow(header.first),
                                        narrow(header.second));
    }
    audioRequest.positionMs = std::max(0.0, request.positionMs);
    audioRequest.durationMs = std::max(0.0, request.durationMs);
    audioRequest.volume = std::clamp(request.volume, 0.0, 1.0);
    audioRequest.muted = request.muted;
    // Start paused; both legs start together below once the
    // first frame is presented, so audio never runs ahead of
    // a grey/black surface.
    audioRequest.shouldPlay = false;
    audioRequest.generation = request.generation;
    auto audioStatus = AudioEngineFacade::Instance().Load(audioRequest);
    if (!audioStatus.error.empty() &&
        audioStatus.stage == "device-init") {
      // No audio endpoint (CI runner, device unplugged): the
      // image leg still presents, muted, instead of the whole
      // clip failing to grey/error. Honest in log + status;
      // sync clock becomes the video leg itself.
      player_log::Write(
          "nativeclip audio leg unavailable device-init video-only");
      std::lock_guard lock(impl.mutex);
      impl.state.audioUnavailable = true;
      impl.audioLoaded = false;
    } else if (!audioStatus.error.empty()) {
      player_log::Write("nativeclip audio leg failed code=" +
                        audioStatus.errorCode);
      impl.SetError(audioStatus.errorCode.empty()
                        ? "NATIVE_CLIP_AUDIO_FAILED"
                        : audioStatus.errorCode,
                    audioStatus.error);
      return State();
    }
    std::lock_guard lock(impl.mutex);
    impl.audioLoaded = true;
    if (audioStatus.durationMs > 0) {
      impl.state.durationMs =
          std::max(impl.state.durationMs, audioStatus.durationMs);
    }
  }

  // Present a frame even for a paused flip: the muted video
  // leg plays until the first frame, then pauses back at the
  // audio clock if the intent is paused.
  try { impl.player.Play(); } catch (...) {}
  // Wait bounded for video open + first frame + surface ack.
  {
    std::unique_lock lock(impl.mutex);
    impl.cv.wait_for(lock, std::chrono::seconds(25), [&] {
      return impl.loadCancelled ||
             generation != impl.loadGeneration ||
             !impl.state.errorCode.empty() ||
             (impl.videoOpened && impl.state.firstFrameReady);
    });
    if (impl.loadCancelled || generation != impl.loadGeneration) {
      return impl.state;
    }
    if (!impl.state.errorCode.empty()) return impl.state;
    if (!impl.videoOpened || !impl.state.firstFrameReady) {
      lock.unlock();
      impl.SetError(
          "NATIVE_CLIP_FIRST_FRAME_TIMEOUT",
          "O videoclipe carregou, mas nenhum frame foi apresentado.");
      return State();
    }
    impl.state.loaded = true;
    impl.state.buffering = false;
  }
  impl.RefreshSurfaceVisible();
  if (!request.shouldPlay) {
    try { impl.player.Pause(); } catch (...) {}
    impl.SeekVideo(request.positionMs);
  }
  if (request.shouldPlay) {
    // Joint start at the audio clock.
    auto audio = AudioEngineFacade::Instance().Status();
    impl.SeekVideo(audio.positionMs > 0 ? audio.positionMs
                                        : request.positionMs);
    try { impl.player.Play(); } catch (...) {}
    AudioEngineFacade::Instance().Play();
  }
  impl.StartSyncThread();
  impl.Notify(false);
  player_log::Write("nativeclip load settled route=native-media");
  return State();
}

void NativeClipEngine::CancelPendingLoad() {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.loadCancelled = true;
    impl.loadGeneration++;
  }
  impl.cv.notify_all();
}

void NativeClipEngine::ReportError(const std::string& code,
                                   const std::string& message) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.state.active = true;
  }
  impl.SetError(code, message);
}

void NativeClipEngine::Play() {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.shouldPlay = true;
    impl.state.ended = false;
  }
  auto audio = AudioEngineFacade::Instance().Status();
  if (std::abs(impl.VideoPositionMs() - audio.positionMs) > 250) {
    impl.SeekVideo(audio.positionMs);
  }
  try { if (impl.player) impl.player.Play(); } catch (...) {}
  AudioEngineFacade::Instance().Play();
  player_log::Write("nativeclip play joint");
  impl.Notify(false);
}

void NativeClipEngine::Pause() {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.shouldPlay = false;
    impl.state.playing = false;
  }
  AudioEngineFacade::Instance().Pause();
  try { if (impl.player) impl.player.Pause(); } catch (...) {}
  impl.Notify(false);
}

void NativeClipEngine::Stop() {
  Pause();
  SeekTo(0);
}

void NativeClipEngine::Unload() {
  auto& impl = *m_impl;
  CancelPendingLoad();
  {
    std::lock_guard lock(impl.mutex);
    impl.shouldPlay = false;
    impl.audioLoaded = false;
    impl.videoOpened = false;
    impl.holdAudioForVideo = false;
    impl.holdVideoForAudio = false;
    bool mounted = impl.state.surfaceMounted;
    impl.state = NativeClipState{};
    impl.state.surfaceMounted = mounted;
    impl.state.coreReady = mounted;
    impl.state.pageReady = mounted;
  }
  if (impl.rangeState) impl.rangeState->Cancel();
  impl.rangeState = nullptr;
  try {
    if (impl.player) {
      impl.player.Pause();
      impl.player.Source(nullptr);
    }
  } catch (...) {}
  AudioEngineFacade::Instance().Unload();
  impl.RefreshSurfaceVisible();
  impl.Notify(false);
}

void NativeClipEngine::SeekTo(double positionMs) {
  auto& impl = *m_impl;
  double target = std::max(0.0, positionMs);
  {
    std::lock_guard lock(impl.mutex);
    if (impl.state.durationMs > 0) {
      target = std::min(target,
                        std::max(0.0, impl.state.durationMs - 350));
    }
    impl.state.seekGeneration++;
    impl.state.seekPending = true;
    impl.seekTargetMs = target;
    impl.seekStartedMs = NowMs();
    impl.seekRetried = false;
    impl.state.ended = false;
  }
  // Joint seek; position publishes only on settle (sync loop
  // / SeekCompleted), never the optimistic target.
  AudioEngineFacade::Instance().SeekTo(target);
  impl.SeekVideo(target);
  player_log::Write("nativeclip seek gen=" +
                    std::to_string(impl.state.seekGeneration) +
                    " targetMs=" +
                    std::to_string(static_cast<int64_t>(target)));
  impl.Notify(false);
}

void NativeClipEngine::SetVolume(double volume) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.state.volume = std::clamp(volume, 0.0, 1.0);
  }
  AudioEngineFacade::Instance().SetVolume(impl.state.volume);
  impl.Notify(false);
}

void NativeClipEngine::SetMuted(bool muted) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.state.muted = muted;
  }
  AudioEngineFacade::Instance().SetMuted(muted);
  impl.Notify(false);
}

void NativeClipEngine::SetRate(double rate) {
  auto& impl = *m_impl;
  {
    std::lock_guard lock(impl.mutex);
    impl.baseRate = std::clamp(rate, 0.25, 4.0);
    impl.state.rate = impl.baseRate;
  }
  impl.ApplyVideoRate(impl.baseRate);
  impl.Notify(false);
}

NativeClipState NativeClipEngine::State() {
  std::lock_guard lock(m_impl->mutex);
  return m_impl->state;
}

void NativeClipEngine::ReportMouseActivity() {
  std::lock_guard lock(m_impl->mutex);
  m_impl->state.lastMouseActivityMs = NowMs();
}

void NativeClipEngine::ReportPointerDown(const char* source,
                                         double x, double y) {
  // One physical click can be reported by several stages
  // (WH_GETMESSAGE hook, window subclass, XAML PointerPressed
  // on the island root): dedupe inside 250 ms so JS sees one
  // pointerDownMs change and the log names the first stage
  // that actually received the click.
  const int64_t now = NowMs();
  {
    std::lock_guard lock(m_impl->mutex);
    if (now - m_impl->state.pointerDownMs < 250) return;
    m_impl->state.pointerDownMs = now;
    m_impl->state.pointerDownX = x;
    m_impl->state.pointerDownY = y;
    m_impl->state.lastMouseActivityMs = now;
  }
  player_log::Write(std::string("nativeclip pointer down source=") +
                    (source ? source : "unknown"));
  m_impl->Notify(false);
}

void NativeClipEngine::SetCursorHidden(bool hidden) {
  std::lock_guard lock(m_impl->mutex);
  m_impl->state.cursorHidden = hidden;
}

void NativeClipEngine::SetWindowOccluded(bool occluded) {
  auto& impl = *m_impl;
  impl.occluded = occluded;
  if (occluded) {
    // Minimised: hold both legs, resume intent on restore.
    try { if (impl.player) impl.player.Pause(); } catch (...) {}
  } else if (impl.shouldPlay && impl.state.active) {
    auto audio = AudioEngineFacade::Instance().Status();
    impl.SeekVideo(audio.positionMs);
    try { if (impl.player) impl.player.Play(); } catch (...) {}
  }
  impl.RefreshSurfaceVisible();
}

void NativeClipEngine::OnAudioStatus(bool ended) {
  auto& impl = *m_impl;
  if (!impl.state.active) return;
  if (ended) {
    {
      std::lock_guard lock(impl.mutex);
      impl.state.ended = true;
      impl.state.playing = false;
    }
    impl.Notify(true);
    return;
  }
  impl.Notify(false);
}

}  // namespace lomatunes
