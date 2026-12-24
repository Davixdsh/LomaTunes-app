#pragma once
// Windows facade over the shared LomaAudioEngine core
// (shared/native/loma-audio-engine). In the Testing identity this
// is the ONLY audio mechanism: MediaPlayer audio is disabled and
// inaccessible, there is no fallback, and failures are surfaced
// with structured diagnostics. Video always stays on
// WebVideoEngine. Crossfade is never enabled from here.
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace lomatunes {

struct AudioEngineStatus {
  bool loaded = false;
  bool playing = false;
  bool buffering = false;
  bool ended = false;
  double positionMs = 0;
  double durationMs = 0;
  double playableMs = 0;
  double volume = 1.0;
  bool muted = false;
  std::string error;
  std::string errorCode;
  // Structured diagnostic: failing stage, native code (FFmpeg
  // exit / spawn errno / miniaudio WASAPI result / HRESULT when
  // known) and the JS correlation generation. Never URLs/secrets.
  std::string stage;
  int64_t nativeCode = 0; // ma_result for device stages
  // WASAPI HRESULT (as unsigned 32-bit) from the shared-mode
  // probe run when a device stage fails; 0 when not probed.
  // miniaudio maps HRESULTs to ma_result and does not expose
  // the original, so the facade re-runs the WASAPI shared
  // init/start sequence itself to name the real failure.
  int64_t nativeHr = 0;
  std::string message; // backend error line, no URLs/secrets
  uint64_t generation = 0;
};

struct AudioEngineLoadRequest {
  std::string uri; // stream URL or local path; never logged
  std::vector<std::pair<std::string, std::string>> headers;
  double positionMs = 0;
  double durationMs = 0; // metadata hint, 0 = unknown
  double volume = 1.0;
  bool muted = false;
  bool shouldPlay = true;
  uint64_t generation = 0; // JS correlation id for diagnostics
};

struct WasapiProbeResult {
  bool ok = false;       // shared init + start + stop succeeded
  int64_t hr = 0;        // first failing HRESULT (unsigned 32-bit)
  std::string step;      // failing step, or "ok"
};

class AudioEngineFacade {
 public:
  static AudioEngineFacade& Instance();

  // WASAPI shared-mode probe: default render endpoint ->
  // IAudioClient Initialize(AUDCLNT_SHAREMODE_SHARED) -> Start
  // -> Stop, capturing the first failing HRESULT and step.
  // Used for device-failure diagnostics and the CI smoke; it
  // renders nothing and never requests exclusive mode.
  static WasapiProbeResult ProbeWasapiShared();

  // Status callback (position ticker + engine events). Set by
  // PlayerEngine; invoked from facade/engine threads.
  void SetStatusCallback(std::function<void(bool ended)> callback);

  // True when the bundled ffmpeg.exe exists beside the app
  // (ffmpeg\ffmpeg.exe, same payload the videoclip remux uses).
  bool Available();

  // Blocking bounded load (prebuffer). On failure status carries
  // errorCode AUDIO_ENGINE_* so JS falls back to MediaPlayer.
  AudioEngineStatus Load(AudioEngineLoadRequest const& request);
  AudioEngineStatus Play();
  AudioEngineStatus Pause();
  AudioEngineStatus Stop();   // pause + back to 0, stays loaded
  AudioEngineStatus Unload(); // release track, engine reusable
  AudioEngineStatus SeekTo(double positionMs);
  AudioEngineStatus SetVolume(double volume);
  AudioEngineStatus SetMuted(bool muted);
  AudioEngineStatus Status();
  bool Active();

 private:
  AudioEngineFacade();
  ~AudioEngineFacade();
  struct Impl;
  std::unique_ptr<Impl> m_impl;
};

}  // namespace lomatunes
