#pragma once
// Windows facade over the shared LomaAudioEngine core
// (shared/native/loma-audio-engine). In the Testing identity this
// is the ONLY audio mechanism: MediaPlayer audio is disabled and
// inaccessible, there is no fallback, and failures are surfaced
// with structured diagnostics. Video always stays on
// WebVideoEngine. Transitions (off/crossfade/automix) are
// opt-in from JS via SetTransitionMode + PrepareNext; the
// default stays off, so existing playback is unchanged.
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
  // Transition bridge state, mirrored verbatim into the status
  // JSON "transition" object (transitionJson) and the dedicated
  // onTransition event. mode: off|crossfade|automix (requested);
  // coreMode: what the core actually runs (automix falls back to
  // crossfade on cores without setTransition). state: idle|
  // preparing|planned|crossfading|completed|fallback|cancelled.
  // event: last transition event (transitionPlanned|
  // transitionStarted|transitionCompleted|transitionFallback|
  // autoMixAnalysisCompleted|nextPreparing|prepareNextCancelled|
  // transitionModeChanged), eventSeq increments per event so JS
  // can dedupe status repeats. result: last command result
  // (success|in-progress|invalid-state|failure|unavailable).
  std::string transitionMode = "off";
  std::string transitionCoreMode = "off";
  double crossfadeMs = 0;
  double autoMixMaxMs = 0;
  bool autoMixSupported = false;
  std::string transitionState = "idle";
  std::string transitionEvent;
  uint64_t transitionEventSeq = 0;
  std::string transitionResult;
  std::string transitionStage;
  std::string transitionMessage;
  std::string currentTrackId;
  std::string nextTrackId;
  std::string transitionFromTrackId;
  std::string transitionToTrackId;
  std::string transitionJson;
};

struct AudioEngineLoadRequest {
  std::string trackId; // JS track id; distinguishes current/next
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

  // Transition events as JSON (the status "transition" object).
  // Set by PlayerEngine; invoked from facade/engine threads.
  void SetTransitionCallback(
      std::function<void(std::string transitionJson)> callback);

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
  // Transition bridge. mode: "off"|"crossfade"|"automix"
  // (case-insensitive, "auto-mix" accepted). Settings are stored
  // before the engine exists and applied on creation/load.
  // PrepareNext reuses the load request shape (trackId/uri/
  // headers/durationMs/generation); latest wins. Neither touches
  // MediaPlayer, WebVideoEngine or WASAPI focus handling.
  AudioEngineStatus SetTransitionMode(std::string const& mode,
                                      double crossfadeMs,
                                      double autoMixMaxMs);
  AudioEngineStatus PrepareNext(AudioEngineLoadRequest const& request);
  AudioEngineStatus CancelPrepareNext();
  // Complete a running fade / jump to the prepared next.
  AudioEngineStatus SkipToNext();
  AudioEngineStatus Status();
  bool Active();

 private:
  AudioEngineFacade();
  ~AudioEngineFacade();
  struct Impl;
  std::unique_ptr<Impl> m_impl;
};

}  // namespace lomatunes
