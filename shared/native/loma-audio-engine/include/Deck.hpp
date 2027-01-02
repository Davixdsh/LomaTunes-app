#pragma once
// Deck: one track = RingBuffer + Decoder. Implements FrameSource so
// the Mixer (and its tests, with fakes) never touches FFmpeg/processes.
#include <cstdint>
#include <memory>
#include <optional>
#include <string>

#include "Decoder.hpp"
#include "RingBuffer.hpp"

namespace loma {

// ~10.9 s (4 MB) of decoded PCM cushion per deck. Deck count is
// bounded (current + next + deferred + one preparation in
// flight), so worst-case ring memory is capped at 4 decks x
// 4 MB; the empty placeholder is ~zero.
inline constexpr std::uint64_t kDeckRingFramesStandard = 1u << 19;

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
  explicit Deck(std::uint64_t ringCapacityFrames =
                    kDeckRingFramesStandard)
      : ring_(ringCapacityFrames), decoder_(ring_) {}
  // Empty placeholder deck (no next track): exhausted from birth so
  // the Mixer ends cleanly instead of waiting for data forever.
  // Minimal ring: it never decodes, so it must not cost 4 MB.
  static std::unique_ptr<Deck> empty() {
    auto d = std::make_unique<Deck>(2);
    d->empty_ = true;
    return d;
  }
  std::uint64_t ringCapacityFrames() const noexcept {
    return ring_.capacity();
  }
  ~Deck() override { stop(); }

  bool open(const DecoderConfig& config) {
    return decoder_.start(config);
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
  RingBuffer ring_; // declared before decoder_: outlives it
  Decoder decoder_;
};

} // namespace loma
