#pragma once
// Deck: one track = RingBuffer + Decoder. Implements FrameSource so
// the Mixer (and its tests, with fakes) never touches FFmpeg/processes.
#include <atomic>
#include <cstdint>
#include <memory>

#include "Decoder.hpp"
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
  // 1<<19 frames = ~10.9 s at 48 kHz (2 MB/deck): cushion against
  // CDN jitter/throttling so a slow stretch underruns late, not
  // at the old ~5.5 s mark where 0.2.0Testing died.
  explicit Deck(std::uint64_t ringCapacityFrames = 1u << 19)
      : ring_(ringCapacityFrames), decoder_(ring_) {}
  // Empty placeholder deck (no next track): exhausted from birth so
  // the Mixer ends cleanly instead of waiting for data forever.
  static std::unique_ptr<Deck> empty() {
    auto d = std::make_unique<Deck>();
    d->empty_ = true;
    return d;
  }
  ~Deck() override { stop(); }

  bool open(const DecoderConfig& config) { return decoder_.start(config); }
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
  Decoder decoder_;
};

} // namespace loma
