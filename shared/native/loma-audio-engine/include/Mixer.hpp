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
// - Current EOF mid-fade: jumps to AFTER (next at full gain), no
//   volume dip. Next EOF mid-fade: current continues solo (back to
//   BEFORE).
// - Both exhausted: done() true, remaining output zero-filled.
//
// The fade itself is the plain equal-power curve; a render test
// (crossfade_golden_render_unchanged) pins it bit-exactly.
// updatePlan() may refine start/fade until the fade starts.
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
        minNextFrames_(minNextFrames) {}
  // Plain-crossfade convenience.
  Mixer(FrameSource& current, FrameSource& next, CrossfadePlan plan,
        std::uint64_t minNextFrames = kSampleRate / 2)
      : Mixer(current, next, fromCrossfade(plan), minNextFrames) {}

  // Replace the pending transition plan (e.g. mode/duration
  // change while a next track is prepared). Single writer
  // (control thread), any time before the fade starts; returns
  // false once Crossfading/After. The callback adopts the plan
  // at the next render() via a seqlock over atomics: no
  // allocation, mutex or blocking in the callback, and a torn
  // plan is never executed. plan's crossfade.startFrame must
  // already be in mixer output frames (planner origin +
  // outputFrames() at planning time).
  bool updatePlan(const TransitionPlan& plan) noexcept {
    // Audit counters only: recording the call/result never
    // changes whether the plan is adopted.
    updatePlanCalls_.fetch_add(1, std::memory_order_relaxed);
    lastUpdatePlanStartFrame_.store(plan.crossfade.startFrame,
                                    std::memory_order_relaxed);
    lastUpdatePlanFadeFrames_.store(plan.crossfade.fadeFrames,
                                    std::memory_order_relaxed);
    if (phase_.load(std::memory_order_acquire) != Phase::Before ||
        crossfadeStarted_.load(std::memory_order_acquire) != 0) {
      updatePlanRejected_.fetch_add(1, std::memory_order_relaxed);
      return false;
    }
    updatePlanAccepted_.fetch_add(1, std::memory_order_relaxed);
    planSeq_.fetch_add(1, std::memory_order_acq_rel); // odd: writing
    sharedStartFrame_.store(plan.crossfade.startFrame,
                            std::memory_order_relaxed);
    sharedFadeFrames_.store(plan.crossfade.fadeFrames,
                            std::memory_order_relaxed);
    planSeq_.fetch_add(1, std::memory_order_release); // even: stable
    planRevision_.fetch_add(1, std::memory_order_release);
    return true;
  }
  std::uint64_t planRevision() const noexcept {
    return planRevision_.load(std::memory_order_acquire);
  }
  std::uint64_t adoptedRevision() const noexcept {
    return adoptedRevision_.load(std::memory_order_acquire);
  }
  std::uint64_t plannedStartFrame() const noexcept {
    return sharedStartFrame_.load(std::memory_order_acquire);
  }
  std::uint64_t plannedFadeFrames() const noexcept {
    return sharedFadeFrames_.load(std::memory_order_acquire);
  }
  // Instrumented-audit observability (read by the monitor
  // thread; written with relaxed atomic stores only, so the
  // audio callback never blocks and rendered samples are
  // unchanged -- the golden render test pins that).
  std::uint64_t updatePlanCalls() const noexcept {
    return updatePlanCalls_.load(std::memory_order_relaxed);
  }
  std::uint64_t updatePlanAccepted() const noexcept {
    return updatePlanAccepted_.load(std::memory_order_relaxed);
  }
  std::uint64_t updatePlanRejected() const noexcept {
    return updatePlanRejected_.load(std::memory_order_relaxed);
  }
  std::uint64_t lastUpdatePlanStartFrame() const noexcept {
    return lastUpdatePlanStartFrame_.load(std::memory_order_relaxed);
  }
  std::uint64_t lastUpdatePlanFadeFrames() const noexcept {
    return lastUpdatePlanFadeFrames_.load(std::memory_order_relaxed);
  }
  std::uint64_t minNextFrames() const noexcept { return minNextFrames_; }
  std::uint64_t nextReadyEvaluations() const noexcept {
    return nextReadyEvals_.load(std::memory_order_relaxed);
  }
  bool lastNextReady() const noexcept {
    return lastNextReady_.load(std::memory_order_relaxed);
  }
  std::uint64_t lastNextAvailableFrames() const noexcept {
    return lastNextAvailable_.load(std::memory_order_relaxed);
  }
  bool lastNextExhausted() const noexcept {
    return lastNextExhausted_.load(std::memory_order_relaxed);
  }
  std::uint64_t fadePositionFrames() const noexcept {
    return fadePosMirror_.load(std::memory_order_relaxed);
  }
  std::uint64_t activeFadeFrames() const noexcept {
    return activeFadeFrames_.load(std::memory_order_relaxed);
  }
  float gainCurrent() const noexcept {
    return gainCurrent_.load(std::memory_order_relaxed);
  }
  float gainNext() const noexcept {
    return gainNext_.load(std::memory_order_relaxed);
  }
  bool fadeArmed() const noexcept {
    return fadeArmed_.load(std::memory_order_relaxed);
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
  // Observability for the public API event model. Counters are
  // written only by the callback thread, read anywhere.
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
    out.requestedMode = plan.fadeFrames > 0 ? TransitionMode::Crossfade
                                            : TransitionMode::Off;
    return out;
  }
  bool nextReady() const noexcept {
    const std::uint64_t available = next_.available();
    const bool exhausted = next_.exhausted();
    const bool ready = available >= minNextFrames_ || exhausted;
    // Audit recording only (mutable atomics, relaxed stores).
    nextReadyEvals_.fetch_add(1, std::memory_order_relaxed);
    lastNextReady_.store(ready, std::memory_order_relaxed);
    lastNextAvailable_.store(available, std::memory_order_relaxed);
    lastNextExhausted_.store(exhausted, std::memory_order_relaxed);
    return ready;
  }
  void adoptPlanIfNeeded() noexcept; // callback thread
  void enterAfter(bool completedFade) noexcept; // callback thread
  void renderInner(float* out, std::uint64_t frames) noexcept;

  FrameSource& current_;
  FrameSource& next_;
  TransitionPlan activePlan_; // callback-owned; startFrame may shift
  std::atomic<std::uint64_t> planSeq_{0};
  std::atomic<std::uint64_t> sharedStartFrame_;
  std::atomic<std::uint64_t> sharedFadeFrames_;
  std::atomic<std::uint64_t> planRevision_{0};
  std::atomic<std::uint64_t> adoptedRevision_{0};
  std::uint64_t adoptedSeq_ = 0; // callback thread only
  const std::uint64_t minNextFrames_;
  std::uint64_t fadePos_ = 0;      // callback-thread only
  // false after next-EOF-mid-fade; atomic only so the monitor
  // thread can audit it (callback still the sole writer).
  std::atomic<bool> fadeArmed_{true};
  std::atomic<std::uint64_t> updatePlanCalls_{0};
  std::atomic<std::uint64_t> updatePlanAccepted_{0};
  std::atomic<std::uint64_t> updatePlanRejected_{0};
  std::atomic<std::uint64_t> lastUpdatePlanStartFrame_{0};
  std::atomic<std::uint64_t> lastUpdatePlanFadeFrames_{0};
  mutable std::atomic<std::uint64_t> nextReadyEvals_{0};
  mutable std::atomic<bool> lastNextReady_{false};
  mutable std::atomic<std::uint64_t> lastNextAvailable_{0};
  mutable std::atomic<bool> lastNextExhausted_{false};
  std::atomic<std::uint64_t> fadePosMirror_{0};
  std::atomic<std::uint64_t> activeFadeFrames_{0};
  std::atomic<float> gainCurrent_{1.0f};
  std::atomic<float> gainNext_{0.0f};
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
