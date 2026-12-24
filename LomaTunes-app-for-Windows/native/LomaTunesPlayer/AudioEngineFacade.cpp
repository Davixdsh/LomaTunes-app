#include "pch.h"
#include "AudioEngineFacade.h"
#include "PlayerLog.h"

#include "LomaAudioEngineApi.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace lomatunes {
namespace {

std::string NarrowPath(std::wstring const& value) {
  if (value.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1, nullptr, 0,
                                 nullptr, nullptr);
  if (size <= 1) return {};
  std::string out(static_cast<size_t>(size - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1, out.data(), size,
                      nullptr, nullptr);
  return out;
}

// Bundled FFmpeg: <app>\ffmpeg\ffmpeg.exe (installer payload, same
// binary the videoclip remux spawns). LOMATUNES_FFMPEG overrides,
// mirroring the license notice shipped in that folder.
std::string BundledFfmpegPath() {
  wchar_t env[MAX_PATH]{};
  DWORD envLen = GetEnvironmentVariableW(L"LOMATUNES_FFMPEG_PATH", env, MAX_PATH);
  if (envLen > 0 && envLen < MAX_PATH) return NarrowPath(env);
  wchar_t exe[MAX_PATH]{};
  if (!GetModuleFileNameW(nullptr, exe, MAX_PATH)) return {};
  std::wstring path(exe);
  auto slash = path.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return {};
  path = path.substr(0, slash) + L"\\ffmpeg\\ffmpeg.exe";
  if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) return {};
  return NarrowPath(path);
}

}  // namespace

struct AudioEngineFacade::Impl {
  std::unique_ptr<loma::api::IAudioEngine> engine;
  std::mutex mutex;
  std::condition_variable loadCv;
  bool loadDone = false;
  bool loadOk = false;
  bool active = false;
  bool ended = false;
  std::string error;
  std::string errorCode;
  double durationMs = 0;
  std::function<void(bool)> callback;
  std::atomic<bool> tickerStop{false};
  std::thread ticker;

  ~Impl() {
    tickerStop = true;
    if (ticker.joinable()) ticker.join();
    if (engine) engine->shutdown();
  }

  bool EnsureEngine() {
    if (engine) return true;
    std::string ffmpeg = BundledFfmpegPath();
    if (ffmpeg.empty()) return false;
    loma::api::Config config;
    config.ffmpegPath = ffmpeg;
    config.crossfadeEnabled = false; // LomaMix stays visual-only
    config.prebufferMs = 500;
    config.prebufferTimeoutMs = 20000;
    engine = loma::api::createAudioEngine(config);
    engine->setEventCallback([this](loma::api::Event const& ev) {
      OnEvent(ev);
    });
    return true;
  }

  void OnEvent(loma::api::Event const& ev) {
    using loma::api::EventType;
    bool notify = false;
    bool endedNow = false;
    {
      std::lock_guard lock(mutex);
      switch (ev.type) {
        case EventType::TrackStarted:
        case EventType::SeekCompleted:
          loadOk = true;
          loadDone = true;
          error.clear();
          errorCode.clear();
          notify = true;
          break;
        case EventType::TrackEnded:
          if (active && !ended) {
            ended = true;
            endedNow = true;
            notify = true;
          }
          break;
        case EventType::Error:
          // Load-time failure: JS falls back to MediaPlayer.
          // Mid-playback decode failure: surface as status error.
          error = "O motor de audio nao conseguiu reproduzir a faixa.";
          errorCode = "AUDIO_ENGINE_LOAD_FAILED";
          loadOk = false;
          loadDone = true;
          notify = true;
          break;
        case EventType::PlaybackPaused:
        case EventType::PlaybackResumed:
        case EventType::Underrun:
          notify = true;
          break;
        default:
          break;
      }
    }
    loadCv.notify_all();
    if (notify) Emit(endedNow);
  }

  void Emit(bool endedNow) {
    std::function<void(bool)> cb;
    {
      std::lock_guard lock(mutex);
      cb = callback;
    }
    if (cb) cb(endedNow);
  }

  // Position ticker: the engine has no periodic event, and JS
  // lyrics/HUD need ~4 updates/s like MediaPlayer PositionChanged.
  void StartTicker() {
    if (ticker.joinable()) return;
    tickerStop = false;
    ticker = std::thread([this] {
      while (!tickerStop.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
        bool isActive = false;
        bool isPlaying = false;
        {
          std::lock_guard lock(mutex);
          isActive = active;
        }
        if (isActive && engine)
          isPlaying = engine->state() == loma::api::State::Playing;
        if (isActive && isPlaying) Emit(false);
      }
    });
  }

  AudioEngineStatus Snapshot() {
    AudioEngineStatus status;
    std::lock_guard lock(mutex);
    status.loaded = active && error.empty();
    status.ended = ended;
    status.durationMs = durationMs;
    status.error = error;
    status.errorCode = errorCode;
    if (engine && active) {
      auto state = engine->state();
      status.playing = state == loma::api::State::Playing;
      status.buffering = state == loma::api::State::Loading;
      status.positionMs = engine->positionSeconds() * 1000.0;
      double playable =
          status.positionMs + engine->bufferedSeconds() * 1000.0;
      status.playableMs =
          durationMs > 0 ? std::min(playable, durationMs) : playable;
      status.volume = engine->volume();
      status.muted = engine->muted();
      if (state == loma::api::State::Ended) status.ended = true;
    }
    return status;
  }
};

AudioEngineFacade::AudioEngineFacade() : m_impl(std::make_unique<Impl>()) {}
AudioEngineFacade::~AudioEngineFacade() = default;

AudioEngineFacade& AudioEngineFacade::Instance() {
  static AudioEngineFacade facade;
  return facade;
}

void AudioEngineFacade::SetStatusCallback(
    std::function<void(bool ended)> callback) {
  std::lock_guard lock(m_impl->mutex);
  m_impl->callback = std::move(callback);
}

bool AudioEngineFacade::Available() {
  return !BundledFfmpegPath().empty();
}

bool AudioEngineFacade::Active() {
  std::lock_guard lock(m_impl->mutex);
  return m_impl->active;
}

AudioEngineStatus AudioEngineFacade::Load(
    AudioEngineLoadRequest const& request) {
  Impl& impl = *m_impl;
  if (!impl.EnsureEngine()) {
    AudioEngineStatus status;
    status.error = "FFmpeg do motor de audio nao encontrado.";
    status.errorCode = "AUDIO_ENGINE_UNAVAILABLE";
    return status;
  }
  impl.StartTicker();
  {
    std::lock_guard lock(impl.mutex);
    impl.active = true;
    impl.ended = false;
    impl.loadDone = false;
    impl.loadOk = false;
    impl.error.clear();
    impl.errorCode.clear();
    impl.durationMs = request.durationMs;
  }
  impl.engine->setVolume(request.volume);
  impl.engine->setMuted(request.muted);
  loma::api::Track track;
  track.id = "current";
  track.input = request.uri;
  track.headers = request.headers;
  track.durationSeconds = request.durationMs / 1000.0;
  track.startSeconds = std::max(0.0, request.positionMs) / 1000.0;
  track.playOnLoad = request.shouldPlay;
  if (impl.engine->load(track) == loma::api::Result::Failure) {
    {
      std::lock_guard lock(impl.mutex);
      impl.active = false;
      impl.error = "O motor de audio recusou a faixa.";
      impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
    }
    return impl.Snapshot();
  }
  if (!request.shouldPlay) {
    // Ready (paused) is success too; TrackStarted only fires on play.
    std::unique_lock lock(impl.mutex);
    bool done = impl.loadCv.wait_for(lock, std::chrono::seconds(25), [&] {
      return impl.loadDone ||
             impl.engine->state() == loma::api::State::Paused ||
             impl.engine->state() == loma::api::State::Ready;
    });
    if (done && impl.error.empty()) {
      impl.loadOk = true;
      impl.loadDone = true;
    }
  } else {
    std::unique_lock lock(impl.mutex);
    impl.loadCv.wait_for(lock, std::chrono::seconds(25),
                         [&] { return impl.loadDone; });
  }
  AudioEngineStatus status = impl.Snapshot();
  bool ok = false;
  {
    std::lock_guard lock(impl.mutex);
    ok = impl.loadOk && impl.error.empty();
    if (!ok) {
      impl.active = false;
      if (impl.error.empty()) {
        impl.error = "O motor de audio demorou demais para abrir a faixa.";
        impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
      }
    }
  }
  if (!ok) {
    impl.engine->unload();
    player_log::Write("audio_engine load_failed fallback=mediaplayer");
    return impl.Snapshot();
  }
  player_log::Write("audio_engine load_ok");
  return status;
}

AudioEngineStatus AudioEngineFacade::Play() {
  if (m_impl->engine) m_impl->engine->play();
  return Status();
}
AudioEngineStatus AudioEngineFacade::Pause() {
  if (m_impl->engine) m_impl->engine->pause();
  return Status();
}
AudioEngineStatus AudioEngineFacade::Stop() {
  if (m_impl->engine) {
    m_impl->engine->pause();
    m_impl->engine->seekTo(0);
    std::lock_guard lock(m_impl->mutex);
    m_impl->ended = false;
  }
  return Status();
}
AudioEngineStatus AudioEngineFacade::Unload() {
  if (m_impl->engine) m_impl->engine->unload();
  {
    std::lock_guard lock(m_impl->mutex);
    m_impl->active = false;
    m_impl->ended = false;
    m_impl->error.clear();
    m_impl->errorCode.clear();
    m_impl->durationMs = 0;
  }
  return Status();
}
AudioEngineStatus AudioEngineFacade::SeekTo(double positionMs) {
  if (m_impl->engine) {
    {
      std::lock_guard lock(m_impl->mutex);
      m_impl->ended = false;
      m_impl->loadDone = false;
    }
    m_impl->engine->seekTo(std::max(0.0, positionMs) / 1000.0);
  }
  return Status();
}
AudioEngineStatus AudioEngineFacade::SetVolume(double volume) {
  if (m_impl->engine) m_impl->engine->setVolume(volume);
  return Status();
}
AudioEngineStatus AudioEngineFacade::SetMuted(bool muted) {
  if (m_impl->engine) m_impl->engine->setMuted(muted);
  return Status();
}
AudioEngineStatus AudioEngineFacade::Status() {
  return m_impl->Snapshot();
}

}  // namespace lomatunes
