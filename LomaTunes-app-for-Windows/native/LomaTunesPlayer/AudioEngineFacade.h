#pragma once
// Windows facade over the shared LomaAudioEngine core
// (shared/native/loma-audio-engine). Testing-only, opt-in: the
// PlayerEngine routes AUDIO loads here only when JS asks
// (audioEngine:true) in the Testing identity; video always stays
// on WebVideoEngine and every failure falls back to MediaPlayer
// in JS. Crossfade is never enabled from here.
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
};

struct AudioEngineLoadRequest {
  std::string uri; // stream URL or local path; never logged
  std::vector<std::pair<std::string, std::string>> headers;
  double positionMs = 0;
  double durationMs = 0; // metadata hint, 0 = unknown
  double volume = 1.0;
  bool muted = false;
  bool shouldPlay = true;
};

class AudioEngineFacade {
 public:
  static AudioEngineFacade& Instance();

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
