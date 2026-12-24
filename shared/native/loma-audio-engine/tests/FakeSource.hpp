#pragma once
// In-memory FrameSource for Mixer tests: constant value or ramp,
// controllable EOF/underrun.
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <vector>

#include "Deck.hpp"

namespace test {

class FakeSource final : public loma::FrameSource {
 public:
  explicit FakeSource(std::uint64_t frames, float value = 0.5f)
      : total_(frames), value_(value) {}
  void setEof(bool eof) { eof_ = eof; }
  void addFrames(std::uint64_t frames) { total_ += frames; }
  std::uint64_t consumed() const { return pos_; }

  std::uint64_t readFrames(float* dst, std::uint64_t frames) noexcept override {
    const std::uint64_t avail = total_ - pos_;
    const std::uint64_t take = std::min(frames, avail);
    for (std::uint64_t i = 0; i < take * loma::kChannels; ++i) dst[i] = value_;
    if (take < frames)
      std::memset(dst + take * loma::kChannels, 0,
                  static_cast<std::size_t>(frames - take) * loma::kChannels *
                      sizeof(float));
    pos_ += take;
    return take;
  }
  std::uint64_t available() const noexcept override { return total_ - pos_; }
  bool exhausted() const noexcept override { return eof_ && pos_ >= total_; }

 private:
  std::uint64_t total_;
  std::uint64_t pos_ = 0;
  float value_;
  bool eof_ = false;
};

} // namespace test
