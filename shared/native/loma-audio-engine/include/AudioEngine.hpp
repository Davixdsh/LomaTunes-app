#pragma once
// AudioEngine: coordinates two Decks + Mixer + miniaudio device.
// Device backend is miniaudio's choice: WASAPI on Windows, AAudio on
// Android, ALSA/null on this Linux VM. All init return codes checked;
// partial init unwinds via RAII; shutdown is bounded.
#include <cstdint>
#include <memory>
#include <string>
#include <atomic>
#include <mutex>

#include "Deck.hpp"
#include "Mixer.hpp"
#include "TransitionEngine.hpp"

struct ma_device; // miniaudio, kept out of this header

namespace loma {

struct EngineConfig {
  std::string ffmpegPath = "ffmpeg";
  std::string currentInput;
  std::string nextInput;
  double currentDurationSeconds = 0.0; // metadata; EOF may differ
  double crossfadeSeconds = kDefaultCrossfadeSeconds;
  // Legacy engine plans before decoding, so AutoMix here has no
  // analysis yet and honestly falls back (see lastTransitionPlan);
  // the public API engine replans as analysis arrives.
  TransitionMode transitionMode = TransitionMode::Crossfade;
  double automixSeconds = 8.0;
};

class AudioEngine {
 public:
  AudioEngine();
  ~AudioEngine();
  AudioEngine(const AudioEngine&) = delete;
  AudioEngine& operator=(const AudioEngine&) = delete;

  // Opens decks, prefills (bounded), inits and starts the device.
  // Returns false with lastError() set on any failure.
  bool start(const EngineConfig& config);
  // Replace tracks WITHOUT recreating the miniaudio device (audit
  // objective 9): device is stopped, decks/mixer swapped, device
  // restarted. Same device object, same backend/endpoint.
  bool replaceTracks(const EngineConfig& config);
  // Phase 2: start/replaceTracks/stop are serialized by controlMutex_
  // (defined order, no concurrent deck/device swap); pause/resume are
  // atomic and safe from any thread, ignored after stop().
  void pause() noexcept {
    if (!stopped_.load(std::memory_order_acquire))
      paused_.store(true, std::memory_order_release);
  }
  void resume() noexcept {
    if (!stopped_.load(std::memory_order_acquire))
      paused_.store(false, std::memory_order_release);
  }
  bool stopped() const noexcept {
    return stopped_.load(std::memory_order_acquire);
  }
  bool paused() const noexcept { return paused_.load(std::memory_order_acquire); }
  std::uint64_t positionFrames() const noexcept {
    return mixer_ ? mixer_->outputFrames() : 0;
  }
  void stop(); // bounded: device stop, deck stop (terminate+join)
  bool done() const noexcept { return mixer_ && mixer_->done(); }
  const std::string& lastError() const noexcept { return lastError_; }
  std::string deviceName() const;
  const Mixer* mixer() const noexcept { return mixer_.get(); }
  const TransitionPlan& lastTransitionPlan() const noexcept {
    return lastPlan_;
  }

 private:
  static void dataCallback(ma_device* device, void* output,
                           const void* input, std::uint32_t frameCount);
  bool prefill(int timeoutMs);

  std::unique_ptr<Deck> current_;
  std::unique_ptr<Deck> next_;
  std::unique_ptr<Mixer> mixer_;
  TransitionPlan lastPlan_;
  std::unique_ptr<ma_device> device_;
  bool deviceStarted_ = false;
  std::atomic<bool> paused_{false};
  std::atomic<bool> stopped_{false};
  mutable std::mutex controlMutex_; // serializes start/replaceTracks/stop
  bool loadTracks(const EngineConfig& config);
  bool replaceTracksLocked(const EngineConfig& config);
  void stopLocked();
  void stopTracksOnly(); // decks/mixer only, device preserved
  std::string lastError_;
};

} // namespace loma
