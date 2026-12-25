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
//
// TransitionPlan execution: per-deck gains (AutoMix loudness
// compensation) apply in every phase -- current gain solo and in
// the fade, next gain in the fade and solo after it, so promotion
// never steps the level. nextEntrySkipFrames are discarded from
// the next deck (counted in nextPositionFrames) the first time
// the fade starts or a skip jumps to it. updatePlan() may refine
// start/fade/gains/skip until the fade starts (see below).
#include <array>
#include <atomic>
#include <cstdint>

#include "Deck.hpp" // FrameSource
#include "TransitionEngine.hpp" // TransitionPlan

namespace loma {

class Mixer {
 public:
  Mixer(FrameSource& current, FrameSource& next, TransitionPlan plan,
        std::uint64_t minNextFrames = kSampleRate / 2)
      : current_(current),
        next_(next),
        activePlan_(plan),
        sharedStartFrame_(plan.crossfade.startFrame),
        sharedFadeFrames_(plan.crossfade.fadeFrames),
        sharedEntrySkipFrames_(plan.nextEntrySkipFrames),
        sharedCurrentGain_(plan.currentGainLinear),
        sharedNextGain_(plan.nextGainLinear),
        sharedBassSwap_(static_cast<float>(plan.bassSwapStrength)),
        minNextFrames_(minNextFrames) {}
  // Plain-crossfade convenience (unit gain, no entry skip).
  Mixer(FrameSource& current, FrameSource& next, CrossfadePlan plan,
        std::uint64_t minNextFrames = kSampleRate / 2)
      : Mixer(current, next, fromCrossfade(plan), minNextFrames) {}

  // Replace the pending transition plan (AutoMix replanning as
  // analysis arrives). Single writer (control thread), any time
  // before the fade starts; returns false once Crossfading/After.
  // The callback adopts the plan at the next render() via a
  // seqlock over atomics: no allocation, mutex or blocking in the
  // callback, and a torn plan is never executed. plan's
  // crossfade.startFrame must already be in mixer output frames
  // (planner origin + outputFrames() at planning time).
  bool updatePlan(const TransitionPlan& plan) noexcept {
    if (phase_.load(std::memory_order_acquire) != Phase::Before ||
        crossfadeStarted_.load(std::memory_order_acquire) != 0)
      return false;
    planSeq_.fetch_add(1, std::memory_order_acq_rel); // odd: writing
    sharedStartFrame_.store(plan.crossfade.startFrame,
                            std::memory_order_relaxed);
    sharedFadeFrames_.store(plan.crossfade.fadeFrames,
                            std::memory_order_relaxed);
    sharedEntrySkipFrames_.store(plan.nextEntrySkipFrames,
                                 std::memory_order_relaxed);
    sharedCurrentGain_.store(plan.currentGainLinear,
                             std::memory_order_relaxed);
    sharedNextGain_.store(plan.nextGainLinear, std::memory_order_relaxed);
    sharedBassSwap_.store(static_cast<float>(plan.bassSwapStrength),
                          std::memory_order_relaxed);
    planSeq_.fetch_add(1, std::memory_order_release); // even: stable
    planRevision_.fetch_add(1, std::memory_order_release);
    return true;
  }
  std::uint64_t planRevision() const noexcept {
    return planRevision_.load(std::memory_order_acquire);
  }
  std::uint64_t plannedStartFrame() const noexcept {
    return sharedStartFrame_.load(std::memory_order_acquire);
  }
  std::uint64_t plannedFadeFrames() const noexcept {
    return sharedFadeFrames_.load(std::memory_order_acquire);
  }
  std::uint64_t entrySkipAppliedFrames() const noexcept {
    return entrySkipAppliedFrames_.load(std::memory_order_relaxed);
  }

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
  static TransitionPlan fromCrossfade(CrossfadePlan plan) {
    TransitionPlan out;
    out.crossfade = plan;
    out.kind = plan.fadeFrames > 0 ? TransitionKind::Crossfade
                                   : TransitionKind::Off;
    return out;
  }
  bool nextReady() const noexcept {
    // The entry skip is discarded before the first heard frame,
    // so readiness must cover it plus the prebuffer minimum.
    const std::uint64_t skip =
        entrySkipApplied_
            ? 0
            : sharedEntrySkipFrames_.load(std::memory_order_relaxed);
    return next_.available() >= minNextFrames_ + skip || next_.exhausted();
  }
  void adoptPlanIfNeeded() noexcept; // callback thread
  void applyEntrySkip() noexcept;    // callback thread, once
  void renderInner(float* out, std::uint64_t frames) noexcept;
  void emitSolo(FrameSource& src, float* out, std::uint64_t frames,
                float gain, std::atomic<std::uint64_t>& underrun) noexcept;

  FrameSource& current_;
  FrameSource& next_;
  TransitionPlan activePlan_; // callback-owned; startFrame may shift
  std::atomic<std::uint64_t> planSeq_{0};
  std::atomic<std::uint64_t> sharedStartFrame_;
  std::atomic<std::uint64_t> sharedFadeFrames_;
  std::atomic<std::uint64_t> sharedEntrySkipFrames_;
  std::atomic<float> sharedCurrentGain_;
  std::atomic<float> sharedNextGain_;
  std::atomic<float> sharedBassSwap_;
  // One-pole low-band state per deck/channel (callback-owned),
  // kept warm in solo phases so the bass handoff has no step.
  float lowA_[kChannels] = {};
  float lowB_[kChannels] = {};
  std::atomic<std::uint64_t> planRevision_{0};
  std::atomic<std::uint64_t> entrySkipAppliedFrames_{0};
  std::uint64_t adoptedSeq_ = 0; // callback thread only
  bool entrySkipApplied_ = false; // callback thread only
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
