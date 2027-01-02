#pragma once
// Lock-free SPSC ring buffer of interleaved stereo f32 frames.
// Guarantees: exactly one producer thread and one consumer thread;
// producer only writes head_, consumer only writes tail_; monotonic
// counters (no ABA/wrap ambiguity), capacity is a power of two.
// Memory ordering: producer memcpy then release-store head; consumer
// acquire-loads head before memcpy, release-stores tail after.
// Consumer never reads unproduced data; producer must respect
// freeFrames() so it never overwrites unconsumed data. No mutex,
// no allocation after construction: safe for the audio callback.
#include <atomic>
#include <cstdint>
#include <cstring>
#include <memory>
#include <vector>

#include "AudioTypes.hpp"

namespace loma {

class RingBuffer {
 public:
  explicit RingBuffer(std::uint64_t capacityFrames = 1u << 18)
      : capacity_(roundUpPow2(capacityFrames < 2 ? 2 : capacityFrames)),
        mask_(capacity_ - 1),
        data_(static_cast<std::size_t>(capacity_) * kChannels) {}

  RingBuffer(const RingBuffer&) = delete;
  RingBuffer& operator=(const RingBuffer&) = delete;

  std::uint64_t capacity() const noexcept { return capacity_; }

  std::uint64_t available() const noexcept {
    // Acquire both: freeFrames() is called by the producer, which must
    // synchronize-with the consumer's release-store of tail_ or it can
    // see a stale tail and overwrite unconsumed data (audit fix).
    return head_.load(std::memory_order_acquire) -
           tail_.load(std::memory_order_acquire);
  }
  std::uint64_t freeFrames() const noexcept { return capacity_ - available(); }

  // Producer thread only. Caller guarantees frames <= freeFrames().
  void write(const float* src, std::uint64_t frames) noexcept {
    const std::uint64_t head = head_.load(std::memory_order_relaxed);
    copyIn(head & mask_, src, frames);
    head_.store(head + frames, std::memory_order_release);
  }

  // Consumer (audio callback). Never blocks: copies what exists,
  // zero-fills the rest, returns frames actually copied.
  std::uint64_t read(float* dst, std::uint64_t frames) noexcept {
    const std::uint64_t tail = tail_.load(std::memory_order_relaxed);
    const std::uint64_t avail =
        head_.load(std::memory_order_acquire) - tail;
    const std::uint64_t take = frames < avail ? frames : avail;
    copyOut(tail & mask_, dst, take);
    if (take < frames) {
      std::memset(dst + take * kChannels, 0,
                  static_cast<std::size_t>(frames - take) * kChannels *
                      sizeof(float));
    }
    tail_.store(tail + take, std::memory_order_release);
    return take;
  }

 private:
  static std::uint64_t roundUpPow2(std::uint64_t v) noexcept {
    std::uint64_t p = 1;
    while (p < v) p <<= 1;
    return p;
  }
  void copyIn(std::uint64_t pos, const float* src, std::uint64_t frames) noexcept {
    std::uint64_t first = frames;
    if (first > capacity_ - pos) first = capacity_ - pos;
    std::memcpy(&data_[static_cast<std::size_t>(pos) * kChannels], src,
                static_cast<std::size_t>(first) * kChannels * sizeof(float));
    if (frames > first) {
      std::memcpy(data_.data(), src + first * kChannels,
                  static_cast<std::size_t>(frames - first) * kChannels *
                      sizeof(float));
    }
  }
  void copyOut(std::uint64_t pos, float* dst, std::uint64_t frames) noexcept {
    std::uint64_t first = frames;
    if (first > capacity_ - pos) first = capacity_ - pos;
    std::memcpy(dst, &data_[static_cast<std::size_t>(pos) * kChannels],
                static_cast<std::size_t>(first) * kChannels * sizeof(float));
    if (frames > first) {
      std::memcpy(dst + first * kChannels, data_.data(),
                  static_cast<std::size_t>(frames - first) * kChannels *
                      sizeof(float));
    }
  }

  const std::uint64_t capacity_;
  const std::uint64_t mask_;
  std::vector<float> data_; // pre-allocated once
  alignas(64) std::atomic<std::uint64_t> head_{0}; // producer-owned
  alignas(64) std::atomic<std::uint64_t> tail_{0}; // consumer-owned
};

} // namespace loma
