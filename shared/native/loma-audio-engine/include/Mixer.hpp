#pragma once
// Mixer: pure sample logic, no device/process/platform dependency.
// render() runs in the audio callback: no allocation, no mutex, no
// blocking, no exceptions. Scratch buffers are instance-owned and
// render() loops, so blocks larger than kScratchFrames work.
//
// Underrun/EOF policy (documented behaviour):
// - Fade does not start until the next deck has minNextFrames buffered
//   (or is exhausted with whatever it has). While waiting, the current
//   deck keeps playing solo past the planned start; no silence added.
// - Current deck EOF before the planned start: fade begins immediately
//   at the real EOF frame (only actually-read frames advance the
//   clock); if next has no data yet, silence is emitted, counted as
//   next-deck underrun, and the fade starts when data arrives.
// - Transient underrun of current in BEFORE: silence for the gap,
//   counted, and the planned start shifts by the gap so silence does
//   not trigger the fade early.
// - Next underrun mid-fade: fade position HOLDS (musical clock does
//   not advance), current continues at its current fade gain, gap
//   counted as next underrun; fade resumes when data returns.
// - Current EOF mid-fade: jump to AFTER (next at full gain) instead
//   of dipping through the rest of the curve. Next EOF mid-fade:
//   current continues solo (back to BEFORE with no further fade).
// - Both exhausted: done() true, remaining output zero-filled.
#include <array>
#include <atomic>
#include <cstdint>

#include "AudioTypes.hpp"
#include "Deck.hpp" // FrameSource

namespace loma {

class Mixer {
 public:
  Mixer(FrameSource& current, FrameSource& next, CrossfadePlan plan,
        std::uint64_t minNextFrames = kSampleRate / 2)
      : current_(current),
        next_(next),
        plan_(plan),
        minNextFrames_(minNextFrames) {}

  // Fills `frames` interleaved stereo frames. Callback-safe.
  void render(float* out, std::uint64_t frames) noexcept;

  Phase phase() const noexcept { return phase_.load(std::memory_order_acquire); }
  bool done() const noexcept { return done_.load(std::memory_order_acquire); }
  std::uint64_t outputFrames() const noexcept {
    return outputFrames_.load(std::memory_order_relaxed);
  }
  std::uint64_t underrunCurrent() const noexcept {
    return underrunCurrent_.load(std::memory_order_relaxed);
  }
  std::uint64_t underrunNext() const noexcept {
    return underrunNext_.load(std::memory_order_relaxed);
  }
  // Phase 2: observability for the public API event model. Counters
  // are written only by the callback thread, read anywhere.
  std::uint64_t crossfadeStartedCount() const noexcept {
    return crossfadeStarted_.load(std::memory_order_acquire);
  }
  std::uint64_t crossfadeCompletedCount() const noexcept {
    return crossfadeCompleted_.load(std::memory_order_acquire);
  }
  // Frames actually consumed from each deck (musical position of that
  // track, excluding silence/underrun). During crossfade both advance.
  std::uint64_t currentPositionFrames() const noexcept {
    return currentPos_.load(std::memory_order_relaxed);
  }
  std::uint64_t nextPositionFrames() const noexcept {
    return nextPos_.load(std::memory_order_relaxed);
  }
  // Request an immediate jump to the next deck (skip during fade or
  // before it). Applied by the callback at the next block boundary;
  // no-op effect if next is empty/exhausted (done instead).
  void requestSkipToNext() noexcept {
    skipRequested_.store(true, std::memory_order_release);
  }
  bool skipRequested() const noexcept {
    return skipRequested_.load(std::memory_order_acquire);
  }
  // Master gain (volume/mute), 0..1, applied after the soft limiter
  // so volume never changes the limiter's behaviour. Atomic: safe
  // to set from any thread while the callback renders.
  void setMasterGain(float gain) noexcept {
    if (!(gain >= 0.0f)) gain = 0.0f; // NaN/negative -> silence
    if (gain > 1.0f) gain = 1.0f;
    masterGain_.store(gain, std::memory_order_release);
  }
  float masterGain() const noexcept {
    return masterGain_.load(std::memory_order_acquire);
  }

  // Equal-power gains; t in [0,1], exact endpoints (1,0) and (0,1).
  static void gains(double t, float& gainCurrent, float& gainNext) noexcept;
  // Headroom + soft knee, identical in every phase. Linear below the
  // knee, tanh above, always |out| < 1. Not a transparent limiter.
  static float softLimit(float x) noexcept;

 private:
  bool nextReady() const noexcept {
    return next_.available() >= minNextFrames_ || next_.exhausted();
  }
  void renderInner(float* out, std::uint64_t frames) noexcept;
  void emitSolo(FrameSource& src, float* out, std::uint64_t frames,
                float gain, std::atomic<std::uint64_t>& underrun) noexcept;

  FrameSource& current_;
  FrameSource& next_;
  CrossfadePlan plan_;
  const std::uint64_t minNextFrames_;
  std::uint64_t fadePos_ = 0;      // callback-thread only
  bool fadeArmed_ = true;          // false after next-EOF-mid-fade
  std::atomic<bool> skipRequested_{false};
  std::atomic<float> masterGain_{1.0f};
  std::atomic<std::uint64_t> crossfadeStarted_{0};
  std::atomic<std::uint64_t> crossfadeCompleted_{0};
  std::atomic<std::uint64_t> currentPos_{0};
  std::atomic<std::uint64_t> nextPos_{0};
  std::atomic<Phase> phase_{Phase::Before};
  std::atomic<bool> done_{false};
  std::atomic<std::uint64_t> outputFrames_{0};
  std::atomic<std::uint64_t> underrunCurrent_{0};
  std::atomic<std::uint64_t> underrunNext_{0};
  std::array<float, kScratchFrames * kChannels> scratchA_{};
  std::array<float, kScratchFrames * kChannels> scratchB_{};
};

} // namespace loma
