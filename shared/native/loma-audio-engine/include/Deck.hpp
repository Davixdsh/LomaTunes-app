#pragma once
// Deck: one track = RingBuffer + Decoder. Implements FrameSource so
// the Mixer (and its tests, with fakes) never touches FFmpeg/processes.
#include <atomic>
#include <cstdint>
#include <algorithm>
#include <memory>

#include "Decoder.hpp"
#include "PcmAnalyzer.hpp"
#include "RingBuffer.hpp"

namespace loma {

// What the Mixer consumes. readFrames/available/exhausted must be
// non-blocking, allocation-free and mutex-free (audio callback).
struct FrameSource {
  virtual ~FrameSource() = default;
  virtual std::uint64_t readFrames(float* dst, std::uint64_t frames) noexcept = 0;
  virtual std::uint64_t available() const noexcept = 0;
  virtual bool exhausted() const noexcept = 0; // EOF and ring empty
};

class Deck final : public FrameSource {
 public:
  // 1<<20 frames = ~21.8 s at 48 kHz (8 MB/deck): cushion against
  // CDN jitter/throttling, and the AutoMix analysis horizon --
  // the decoder (and its PCM tap) can only run one ring ahead of
  // playback, so this bounds how much of the current tail / next
  // head the planner has actually heard when it must commit to a
  // fade of up to the user's AutoMix maximum (12 s default, 20 s
  // max). At the old ~10.9 s the tail/head vocal windows and the
  // per-second curves described the wrong region for long fades
  // and entry cues beyond ~11 s were blind.
  explicit Deck(std::uint64_t ringCapacityFrames = 1u << 20)
      : ring_(ringCapacityFrames), decoder_(ring_) {}
  // Empty placeholder deck (no next track): exhausted from birth so
  // the Mixer ends cleanly instead of waiting for data forever.
  static std::unique_ptr<Deck> empty() {
    auto d = std::make_unique<Deck>();
    d->empty_ = true;
    return d;
  }
  ~Deck() override { stop(); }

  bool open(const DecoderConfig& config) {
    // AutoMix analysis: fed by the decoder thread via the PCM
    // tap, based at the deck's start offset so feature times are
    // absolute track seconds. Created before the decoder starts;
    // declared before decoder_ so it outlives the decoder thread.
    if (analyzer_) decoder_.stop(); // join tap thread before replacing
    analyzer_ = std::make_unique<PcmAnalyzer>(config.startSeconds);
    DecoderConfig cfg = config;
    PcmAnalyzer* analyzer = analyzer_.get();
    cfg.pcmTap = [analyzer](const float* pcm, std::uint64_t frames) {
      analyzer->feed(pcm, frames);
    };
    return decoder_.start(cfg);
  }
  // Analysis snapshot (any thread except the audio callback).
  TrackFeatures features() const {
    return analyzer_ ? analyzer_->snapshot(eof()) : TrackFeatures{};
  }
  double analyzedToSeconds() const {
    return analyzer_ ? analyzer_->analyzedToSeconds() : 0.0;
  }
  // Discard buffered frames (manual skip to the AutoMix entry
  // point). Caller guarantees the audio callback is not consuming
  // this deck (device stopped / deck not yet current).
  std::uint64_t discardFrames(std::uint64_t frames) {
    float scratch[1024 * kChannels];
    std::uint64_t done = 0;
    while (done < frames) {
      const std::uint64_t chunk =
          std::min<std::uint64_t>(frames - done, 1024);
      const std::uint64_t got = ring_.read(scratch, chunk);
      done += got;
      if (got < chunk) break;
    }
    return done;
  }
  void stop() { decoder_.stop(); }
  bool decodeFailed() const noexcept { return decoder_.failed(); }
  int spawnError() const noexcept { return decoder_.spawnError(); }
  std::string stderrTail() const { return decoder_.stderrTail(); }
  std::string failureStage() const { return decoder_.failureStage(); }
  std::optional<int> exitCode() const noexcept { return decoder_.exitCode(); }

  std::uint64_t readFrames(float* dst, std::uint64_t frames) noexcept override {
    return ring_.read(dst, frames);
  }
  std::uint64_t available() const noexcept override { return ring_.available(); }
  bool exhausted() const noexcept override {
    return empty_ || (decoder_.eof() && ring_.available() == 0);
  }
  bool eof() const noexcept { return decoder_.eof(); }

 private:
  bool empty_ = false;
  RingBuffer ring_;   // declared before decoder_: outlives it
  std::unique_ptr<PcmAnalyzer> analyzer_; // likewise outlives decoder_
  Decoder decoder_;
};

} // namespace loma
