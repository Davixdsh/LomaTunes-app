#include "AudioEngine.hpp"

#include <chrono>
#include <thread>
#include <cmath>
#include <cstring>

#include "miniaudio.h"

namespace loma {

AudioEngine::AudioEngine() = default;
AudioEngine::~AudioEngine() { stop(); }

void AudioEngine::dataCallback(ma_device* device, void* output,
                               const void* /*input*/,
                               std::uint32_t frameCount) {
  auto* self = static_cast<AudioEngine*>(device->pUserData);
  // Realtime: Mixer::render only reads ring buffers and mixes.
  // Paused or mid-swap: silence, never dereference a swapping mixer.
  // Swap protocol: replaceTracks stops the device before touching
  // mixer_, so this guard is belt-and-braces, not the mechanism.
  if (!self->mixer_ || self->paused_.load(std::memory_order_acquire)) {
    std::memset(output, 0, static_cast<std::size_t>(frameCount) *
                               kChannels * sizeof(float));
    return;
  }
  self->mixer_->render(static_cast<float*>(output), frameCount);
}

bool AudioEngine::prefill(int timeoutMs) {
  const std::uint64_t target = kSampleRate / 2;
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    const bool curOk = current_->available() >= target || current_->eof();
    const bool nxtOk = next_->available() >= target || next_->eof();
    if (curOk && nxtOk) return true;
    if (current_->decodeFailed() || next_->decodeFailed()) return false;
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  return false;
}

bool AudioEngine::loadTracks(const EngineConfig& config) {
  lastError_.clear();
  TransitionRequest req;
  req.mode = config.transitionMode;
  req.hasNext = !config.nextInput.empty();
  req.currentDurationSeconds = config.currentDurationSeconds;
  req.crossfadeSeconds = config.crossfadeSeconds;
  req.automixSeconds = config.automixSeconds;
  if (!(config.currentDurationSeconds > 0.0) ||
      !std::isfinite(config.crossfadeSeconds) ||
      config.crossfadeSeconds < 0.0) {
    lastError_ = "invalid duration/crossfade";
    return false;
  }
  lastPlan_ = planTransition(req, TrackFeatures{}, TrackFeatures{});
  try {
    const std::uint64_t ringFrames =
        deckRingCapacityFrames(config.transitionMode);
    current_ = std::make_unique<Deck>(ringFrames);
    next_ = std::make_unique<Deck>(ringFrames);
    mixer_ = std::make_unique<Mixer>(*current_, *next_, lastPlan_);
  } catch (...) {
    lastError_ = "allocation failure";
    stopTracksOnly();
    return false;
  }
  DecoderConfig cur;
  cur.ffmpegPath = config.ffmpegPath;
  cur.input = config.currentInput;
  DecoderConfig nxt;
  nxt.ffmpegPath = config.ffmpegPath;
  nxt.input = config.nextInput;
  if (!current_->open(cur)) {
    lastError_ = "failed to start FFmpeg for current track";
    stopTracksOnly();
    return false;
  }
  if (!next_->open(nxt)) {
    lastError_ = "failed to start FFmpeg for next track";
    stopTracksOnly();
    return false;
  }
  if (!prefill(10000)) {
    lastError_ = "prefill timeout or decode failure";
    stopTracksOnly();
    return false;
  }
  return true;
}

bool AudioEngine::start(const EngineConfig& config) {
  std::lock_guard<std::mutex> lock(controlMutex_);
  stopped_.store(false, std::memory_order_release);
  if (device_) return replaceTracksLocked(config);
  if (!loadTracks(config)) return false;
  device_ = std::make_unique<ma_device>();
  ma_device_config devConfig = ma_device_config_init(ma_device_type_playback);
  devConfig.playback.format = ma_format_f32;
  devConfig.playback.channels = kChannels;
    devConfig.playback.shareMode = ma_share_mode_shared; // never exclusive
  devConfig.sampleRate = kSampleRate;
  devConfig.dataCallback = &AudioEngine::dataCallback;
  devConfig.pUserData = this;
  if (ma_device_init(nullptr, &devConfig, device_.get()) != MA_SUCCESS) {
    lastError_ = "ma_device_init failed (no audio device?)";
    device_.reset();
    stopLocked();
    return false;
  }
  if (ma_device_start(device_.get()) != MA_SUCCESS) {
    lastError_ = "ma_device_start failed";
    ma_device_uninit(device_.get());
    device_.reset();
    stopLocked();
    return false;
  }
  deviceStarted_ = true;
  return true;
}

bool AudioEngine::replaceTracks(const EngineConfig& config) {
  std::lock_guard<std::mutex> lock(controlMutex_);
  if (stopped_.load(std::memory_order_acquire)) {
    lastError_ = "engine stopped";
    return false;
  }
  return replaceTracksLocked(config);
}

bool AudioEngine::replaceTracksLocked(const EngineConfig& config) {
  if (!device_) {
    // No device yet: same as start without re-locking.
    if (!loadTracks(config)) return false;
    device_ = std::make_unique<ma_device>();
    ma_device_config devConfig =
        ma_device_config_init(ma_device_type_playback);
    devConfig.playback.format = ma_format_f32;
    devConfig.playback.channels = kChannels;
    devConfig.playback.shareMode = ma_share_mode_shared; // never exclusive
    devConfig.sampleRate = kSampleRate;
    devConfig.dataCallback = &AudioEngine::dataCallback;
    devConfig.pUserData = this;
    if (ma_device_init(nullptr, &devConfig, device_.get()) != MA_SUCCESS) {
      lastError_ = "ma_device_init failed (no audio device?)";
      device_.reset();
      stopLocked();
      return false;
    }
    if (ma_device_start(device_.get()) != MA_SUCCESS) {
      lastError_ = "ma_device_start failed";
      ma_device_uninit(device_.get());
      device_.reset();
      stopLocked();
      return false;
    }
    deviceStarted_ = true;
    return true;
  }
  const bool wasStarted = deviceStarted_;
  if (wasStarted) ma_device_stop(device_.get()); // callback quiesced
  deviceStarted_ = false;
  if (current_) current_->stop();
  if (next_) next_->stop();
  mixer_.reset(); current_.reset(); next_.reset();
  paused_.store(false, std::memory_order_release);
  if (!loadTracks(config)) return false; // device kept for retry
  if (ma_device_start(device_.get()) != MA_SUCCESS) {
    lastError_ = "ma_device_start failed on replaceTracks";
    return false;
  }
  deviceStarted_ = true;
  return true;
}

void AudioEngine::stopTracksOnly() {
  if (current_) current_->stop();
  if (next_) next_->stop();
  mixer_.reset(); current_.reset(); next_.reset();
}

void AudioEngine::stop() {
  std::lock_guard<std::mutex> lock(controlMutex_);
  stopLocked();
}

void AudioEngine::stopLocked() {
  stopped_.store(true, std::memory_order_release);
  paused_.store(false, std::memory_order_release);
  if (device_) {
    if (deviceStarted_) ma_device_stop(device_.get());
    ma_device_uninit(device_.get());
    device_.reset();
    deviceStarted_ = false;
  }
  if (current_) current_->stop();
  if (next_) next_->stop();
  mixer_.reset();
  current_.reset();
  next_.reset();
}

std::string AudioEngine::deviceName() const {
  std::lock_guard<std::mutex> lock(controlMutex_);
  return device_ ? std::string(device_->playback.name) : std::string{};
}

} // namespace loma
