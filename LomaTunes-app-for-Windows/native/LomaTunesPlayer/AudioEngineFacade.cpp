#include "pch.h"
#include "AudioEngineFacade.h"
#include "PlayerLog.h"

#include "LomaAudioEngineApi.hpp"

#include <audioclient.h>
#include <mmdeviceapi.h>

#include <algorithm>
#include <cstdio>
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

// Inverse of NarrowPath: paths travel as UTF-8 std::string and
// must widen through CP_UTF8. Byte-wise widening corrupts any
// non-ASCII install path (accented user name) into a path that
// does not exist, so validation silently probed nothing.
std::wstring WidenPath(std::string const& value) {
  if (value.empty()) return {};
  int size = MultiByteToWideChar(CP_UTF8, 0, value.c_str(), -1, nullptr, 0);
  if (size <= 1) return {};
  std::wstring out(static_cast<size_t>(size - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.c_str(), -1, out.data(), size);
  return out;
}

// Bundled FFmpeg: <app>\ffmpeg\ffmpeg.exe (installer payload, same
// binary the videoclip remux spawns). LOMATUNES_FFMPEG overrides,
// mirroring the license notice shipped in that folder.
bool g_ffmpegFromEnv = false;
std::string BundledFfmpegPath() {
  wchar_t env[MAX_PATH]{};
  DWORD envLen = GetEnvironmentVariableW(L"LOMATUNES_FFMPEG_PATH", env, MAX_PATH);
  if (envLen > 0 && envLen < MAX_PATH) {
    g_ffmpegFromEnv = true;
    return NarrowPath(env);
  }
  g_ffmpegFromEnv = false;
  wchar_t exe[MAX_PATH]{};
  if (!GetModuleFileNameW(nullptr, exe, MAX_PATH)) return {};
  std::wstring path(exe);
  auto slash = path.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return {};
  path = path.substr(0, slash) + L"\\ffmpeg\\ffmpeg.exe";
  if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) return {};
  return NarrowPath(path);
}

// Run ffmpeg -version/-protocols capturing output (bounded),
// for the runtime validation log of the ACTUAL selected binary.
std::string CaptureFfmpegOutput(std::string const& exe,
                                std::wstring const& args) {
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
  HANDLE readPipe = nullptr, writePipe = nullptr;
  if (!CreatePipe(&readPipe, &writePipe, &sa, 0)) return {};
  SetHandleInformation(readPipe, HANDLE_FLAG_INHERIT, 0);
  std::wstring cmdline = L"\"" + WidenPath(exe) + L"\" " + args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdOutput = writePipe;
  si.hStdError = writePipe;
  si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  PROCESS_INFORMATION pi{};
  const BOOL ok = CreateProcessW(nullptr, cmdline.data(), nullptr, nullptr,
                                 TRUE, CREATE_NO_WINDOW, nullptr, nullptr,
                                 &si, &pi);
  CloseHandle(writePipe);
  if (!ok) { CloseHandle(readPipe); return {}; }
  std::string out;
  char buf[4096];
  DWORD got = 0;
  while (out.size() < 16384 &&
         ReadFile(readPipe, buf, sizeof(buf), &got, nullptr) && got > 0)
    out.append(buf, got);
  CloseHandle(readPipe);
  WaitForSingleObject(pi.hProcess, 5000);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  for (char& c : out)
    if (c == '\n' || c == '\r' || c == '\t') c = ' ';
  return out;
}

std::string HrHex(int64_t hr) {
  char buf[16]{};
  std::snprintf(buf, sizeof(buf), "0x%08X",
                static_cast<unsigned>(static_cast<uint32_t>(hr)));
  return buf;
}

}  // namespace

WasapiProbeResult AudioEngineFacade::ProbeWasapiShared() {
  WasapiProbeResult out;
  out.step = "co-initialize";
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool coOwned = SUCCEEDED(hr); // S_FALSE: already init, still ours to balance
  if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) {
    out.hr = static_cast<uint32_t>(hr);
    return out;
  }
  IMMDeviceEnumerator* enumerator = nullptr;
  IMMDevice* device = nullptr;
  IAudioClient* client = nullptr;
  WAVEFORMATEX* mixFormat = nullptr;
  out.step = "create-enumerator";
  hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr,
                        CLSCTX_ALL, __uuidof(IMMDeviceEnumerator),
                        reinterpret_cast<void**>(&enumerator));
  if (SUCCEEDED(hr)) {
    out.step = "default-endpoint";
    hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
  }
  if (SUCCEEDED(hr)) {
    out.step = "activate-audio-client";
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                          reinterpret_cast<void**>(&client));
  }
  if (SUCCEEDED(hr)) {
    out.step = "get-mix-format";
    hr = client->GetMixFormat(&mixFormat);
  }
  if (SUCCEEDED(hr)) {
    out.step = "initialize-shared";
    // Shared mode only, 1 s buffer, engine mix format: the same
    // shape miniaudio's WASAPI backend requests. Renders nothing.
    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        10000000, 0, mixFormat, nullptr);
  }
  if (SUCCEEDED(hr)) {
    out.step = "start";
    hr = client->Start();
    if (SUCCEEDED(hr)) client->Stop();
  }
  if (SUCCEEDED(hr)) {
    out.ok = true;
    out.step = "ok";
    out.hr = 0;
  } else {
    out.hr = static_cast<uint32_t>(hr); // step already names it
  }
  if (mixFormat) CoTaskMemFree(mixFormat);
  if (client) client->Release();
  if (device) device->Release();
  if (enumerator) enumerator->Release();
  if (coOwned) CoUninitialize();
  return out;
}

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
  std::string stage;
  int64_t nativeCode = 0;
  int64_t nativeHr = 0;
  std::string message;
  uint64_t generation = 0;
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
    {
      // Validate the binary actually selected (env override vs
      // bundled): version + protocols; https (input) and pipe
      // (stdout PCM output) presence is the PROTOCOL_NOT_FOUND
      // root-cause check.
      WIN32_FILE_ATTRIBUTE_DATA attrs{};
      const std::wstring wide = WidenPath(ffmpeg);
      uint64_t size = 0;
      if (GetFileAttributesExW(wide.c_str(), GetFileExInfoStandard,
                               &attrs))
        size = (static_cast<uint64_t>(attrs.nFileSizeHigh) << 32) |
               attrs.nFileSizeLow;
      const std::string version =
          CaptureFfmpegOutput(ffmpeg, L"-hide_banner -version");
      const std::string protocols =
          CaptureFfmpegOutput(ffmpeg, L"-hide_banner -protocols");
      const std::string formats =
          CaptureFfmpegOutput(ffmpeg, L"-hide_banner -formats");
      // CaptureFfmpegOutput flattens newlines to spaces, so a
      // protocol is a space-delimited token. https is the input
      // side, pipe the stdout-PCM output side; both missing
      // shapes previously hid behind one PROTOCOL_NOT_FOUND.
      auto hasProtocol = [&protocols](const char* name) {
        return protocols.find(" " + std::string(name) + " ") !=
               std::string::npos;
      };
      player_log::Write(
          "audio_engine event=ffmpeg_validate origin=" +
          std::string(g_ffmpegFromEnv ? "env" : "bundled") +
          " path=" + ffmpeg + " size=" + std::to_string(size) +
          " https=" + (hasProtocol("https") ? "true" : "false") +
          " pipe=" + (hasProtocol("pipe") ? "true" : "false") +
          " f32le=" +
          (formats.find(" f32le ") != std::string::npos ? "true"
                                                         : "false") +
          " version=" + version.substr(0, 160));
    }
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
    // Device failure: name the real WASAPI HRESULT before the
    // load waiter wakes, or its status snapshot races the probe
    // and reports nativeHr=0 (CI run 51661740554). Probe runs on
    // the event thread (never the audio callback), renders
    // nothing, shared mode only.
    WasapiProbeResult probe;
    const bool probed = ev.type == EventType::Error &&
                        ev.stage.rfind("device-", 0) == 0;
    if (probed) probe = AudioEngineFacade::ProbeWasapiShared();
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
          // Surfaced as-is: Testing has no fallback player.
          // Output-side payload failures (pipe protocol, f32le
          // muxer/encoder or resample filter missing from the
          // FFmpeg binary, or no CA trust store) get their own
          // codes so JS never burns the fresh-URL retry ladder
          // on a failure no URL can fix.
          error = "O motor de audio nao conseguiu reproduzir a faixa.";
          errorCode = ev.stage == "output-pipe-init"
              ? "AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE"
              : (ev.stage == "output-format-init" ||
                 ev.stage == "output-filter-init")
                  ? "AUDIO_ENGINE_OUTPUT_FORMAT_UNAVAILABLE"
                  : ev.stage == "ca-bundle"
                      ? "AUDIO_ENGINE_CA_UNAVAILABLE"
                      : "AUDIO_ENGINE_LOAD_FAILED";
          stage = ev.stage;
          nativeCode = ev.nativeCode;
          if (probed) nativeHr = probe.hr;
          message = ev.message;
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
    if (probed) {
      uint64_t gen = 0;
      {
        std::lock_guard lock(mutex);
        gen = generation;
      }
      player_log::Write("audio_engine event=wasapi_probe ok=" +
                        std::string(probe.ok ? "true" : "false") +
                        " step=" + probe.step +
                        " hr=" + HrHex(probe.hr) +
                        " generation=" + std::to_string(gen));
    }
    if (ev.type == loma::api::EventType::Error ||
        ev.type == loma::api::EventType::Underrun) {
      // Structured diagnostic, bounded ring (80) in player_log.
      // Fields only: no URL, headers or tokens. Event/monitor
      // thread -- never the realtime audio callback.
      std::string code;
      int64_t hr = 0;
      uint64_t gen = 0;
      {
        std::lock_guard lock(mutex);
        code = errorCode;
        hr = nativeHr;
        gen = generation;
      }
      player_log::Write(
          "audio_engine event=" +
          std::string(ev.type == loma::api::EventType::Error ? "error"
                                                             : "underrun") +
          " stage=" + (ev.stage.empty() ? "unknown" : ev.stage) +
          " code=" + (code.empty() ? "none" : code) +
          " nativeCode=" + std::to_string(ev.nativeCode) +
          " nativeHr=" + HrHex(hr) +
          " generation=" + std::to_string(gen) +
          " engineGeneration=" + std::to_string(ev.generation) +
          " positionMs=" +
          std::to_string(ev.positionFrames * 1000 / 48000) +
          " message=\"" + ev.message.substr(0, 512) + "\"");
    }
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
    status.stage = stage;
    status.nativeCode = nativeCode;
    status.nativeHr = nativeHr;
    status.message = message;
    status.generation = generation;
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
    status.stage = "payload";
    status.generation = request.generation;
    player_log::Write(
        "audio_engine event=error stage=payload "
        "code=AUDIO_ENGINE_UNAVAILABLE nativeCode=0 generation=" +
        std::to_string(request.generation));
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
    impl.stage.clear();
    impl.nativeCode = 0;
    impl.nativeHr = 0;
    impl.message.clear();
    impl.generation = request.generation;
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
      impl.stage = "load";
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
        impl.stage = "prebuffer-timeout";
      }
    }
  }
  if (!ok) {
    impl.engine->unload();
    status = impl.Snapshot();
    player_log::Write(
        "audio_engine event=load_failed stage=" +
        (status.stage.empty() ? std::string("unknown") : status.stage) +
        " code=" + status.errorCode +
        " nativeCode=" + std::to_string(status.nativeCode) +
        " nativeHr=" + HrHex(status.nativeHr) +
        " generation=" + std::to_string(status.generation));
    return status;
  }
  player_log::Write("audio_engine event=load_ok stage=ready generation=" +
                    std::to_string(request.generation));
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
