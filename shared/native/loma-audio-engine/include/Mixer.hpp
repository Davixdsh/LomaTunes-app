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
// - Current EOF mid-fade: Crossfade jumps to AFTER (next at full
//   gain); AutoMix fades next in over the remaining fade. Next
//   EOF mid-fade: current continues solo (back to BEFORE).
// - Both exhausted: done() true, remaining output zero-filled.
//
// TransitionPlan execution: per-deck gains (AutoMix loudness
// compensation) apply in every phase -- current gain solo and in
// the fade, next gain in the fade and solo after it, so promotion
// never steps the level. nextEntrySkipFrames are discarded from
// the next deck (counted in nextPositionFrames) the first time
// the fade starts or a skip jumps to it. updatePlan() may refine
// start/fade/gains/skip until the fade starts (see below).
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>

#include "Deck.hpp" // FrameSource
#include "LomaAutoMixEngine.hpp" // AutoMixProcessor (AutoMix only)
#include <memory>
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
        sharedVocalDuck_(static_cast<float>(plan.vocalDuckStrength)),
        sharedFadeShape_(static_cast<float>(plan.fadeShape)),
        sharedStretch_(static_cast<float>(plan.timeStretchRatio)),
        minNextFrames_(minNextFrames) {
    // Constructed here, never in updatePlan: the callback reads
    // processor_ lock-free, so publication must precede rendering.
    // AutoMix plans only: Crossfade/Off never allocate it.
    if (plan.requestedMode == TransitionMode::AutoMix)
      ensureProcessor();
  }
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
    sharedVocalDuck_.store(static_cast<float>(plan.vocalDuckStrength),
                           std::memory_order_relaxed);
    sharedFadeShape_.store(static_cast<float>(plan.fadeShape),
                           std::memory_order_relaxed);
    sharedStretch_.store(static_cast<float>(plan.timeStretchRatio),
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
  std::uint64_t entrySkipAppliedFrames() const noexcept {
    return entrySkipAppliedFrames_.load(std::memory_order_relaxed);
  }
  // Entry-skip remainder owed by the CURRENT deck (manual skip
  // promoted the next deck before its ring covered the whole
  // skip, and only part could be discarded synchronously).
  // Set only while the callback is quiesced (device stopped /
  // before first render); render() discards the remainder as
  // data arrives, holding silence, instead of leaking the
  // skipped intro. Counted in currentPositionFrames().
  void setCurrentEntrySkipFrames(std::uint64_t frames) noexcept {
    currentEntrySkipRemaining_ = frames;
  }
  std::uint64_t currentEntrySkipRemaining() const noexcept {
    return currentEntrySkipRemaining_;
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
    return currentPos_.load(std::memory_order_relaxed) +
           stretchHeardExtra_.load(std::memory_order_relaxed);
  }
  bool hasStretchProcessor() const noexcept {
    return processor_ != nullptr;
  }
  std::uint64_t nextPositionFrames() const noexcept {
    const std::uint64_t pos = nextPos_.load(std::memory_order_relaxed);
    const std::uint64_t latency =
        stretchLatency_.load(std::memory_order_relaxed);
    return pos > latency ? pos - latency : 0;
  }
  double stretchRate() const noexcept {
    return sharedStretch_.load(std::memory_order_relaxed);
  }
  bool stretchActive() const noexcept {
    return stretchPrimed_ || spliceLag_ < 0;
  }
  // Which deck the primed processor belongs to. Before-phase
  // stretch is the current deck's return ramp; Crossfading/
  // After stretch is the next deck's. Conflating them fed one
  // deck through the other's tail.
  enum class StretchOwner { None, Current, Next };
  StretchOwner stretchOwner() const noexcept { return stretchOwner_; }
  StretchOwner spliceOwner() const noexcept { return spliceOwner_; }
  // Move stretch state to the promoted track's mixer so the
  // rate ramp-back and processor tail survive promotion.
  struct StretchState {
    std::unique_ptr<automix::AutoMixProcessor> processor;
    bool primed = false;
    double remainder = 0.0;
    std::uint64_t afterFrames = 0;
    std::uint64_t latency = 0;
    double targetRate = 1.0;
    double afterStartRate = 1.0;
    bool draining = false;
    std::uint64_t drainRemaining = 0;
    std::uint64_t drainPos = 0;
    std::array<float, 8192 * kChannels> drainBuf{};
    std::uint64_t inputFed = 0;
    std::int64_t spliceLag = 0;
    StretchOwner spliceOwner = StretchOwner::None;
    std::array<float, 8192 * kChannels> inputHistory{};
  };
  StretchState takeStretchState() {
    StretchState state;
    state.processor = std::move(processor_);
    state.primed = stretchPrimed_;
    state.remainder = stretchInputRemainder_;
    state.afterFrames = afterFrames_;
    state.latency = stretchLatency_.load(std::memory_order_relaxed);
    state.targetRate = stretchTarget_;
    state.afterStartRate = stretchAfterStartRate_;
    state.draining = stretchDraining_;
    state.drainRemaining = stretchDrainRemaining_;
    state.drainPos = stretchDrainPos_;
    state.drainBuf = drainBuf_;
    state.inputFed = stretchInputFed_;
    state.spliceLag = spliceLag_;
    state.spliceOwner = spliceOwner_;
    state.inputHistory = inputHistory_;
    return state;
  }
  void adoptStretchState(StretchState&& state) {
    processor_ = std::move(state.processor);
    stretchPrimed_ = state.primed;
    // The carried deck becomes (or stays) the current deck.
    stretchOwner_ =
        state.primed ? StretchOwner::Current : StretchOwner::None;
    stretchInputRemainder_ = state.remainder;
    afterFrames_ = state.afterFrames;
    stretchLatency_.store(state.latency, std::memory_order_relaxed);
    stretchTarget_ = state.targetRate;
    stretchAfterStartRate_ = state.afterStartRate;
    stretchDraining_ = state.draining;
    stretchDrainRemaining_ = state.drainRemaining;
    stretchDrainPos_ = state.drainPos;
    drainBuf_ = state.drainBuf;
    stretchInputFed_ = state.inputFed;
    spliceLag_ = state.spliceLag;
    // The carried deck becomes (or stays) current.
    spliceOwner_ = state.spliceOwner == StretchOwner::Next
                       ? StretchOwner::Current
                       : state.spliceOwner;
    inputHistory_ = state.inputHistory;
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
  // AutoMix shaped gains: shape is the outgoing exponent (the
  // incoming uses 2-shape). shape == 1 is exactly gains() above,
  // so plain Crossfade rendering stays bit-exact.
  static void gains(double t, double shape, float& gainCurrent,
                    float& gainNext) noexcept;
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
    // so readiness must cover the REMAINING skip (plan total
    // minus already-discarded partial) plus the prebuffer.
    std::uint64_t skip = 0;
    if (!entrySkipApplied_) {
      const std::uint64_t applied =
          entrySkipAppliedFrames_.load(std::memory_order_relaxed);
      const std::uint64_t shared =
          sharedEntrySkipFrames_.load(std::memory_order_relaxed);
      const std::uint64_t sharedRemaining =
          shared > applied ? shared - applied : 0;
      skip = std::max(activePlan_.nextEntrySkipFrames, sharedRemaining);
    }
    const float stretch =
        sharedStretch_.load(std::memory_order_relaxed);
    const std::uint64_t prime =
        stretch != 1.0f && !stretchPrimed_
            ? static_cast<std::uint64_t>(
                  processor_ ? processor_->primeFrames(stretch) : 8192)
            : 0;
    return next_.available() >= minNextFrames_ + skip + prime ||
           next_.exhausted();
  }
  void adoptPlanIfNeeded() noexcept; // callback thread
  void ensureProcessor(); // control thread (ctor/updatePlan)
  double currentStretchRate() const noexcept; // callback thread
  // Read `outFrames` of next deck into scratchB_, through the
  // stretch processor when active. Returns input frames consumed.
  std::uint64_t readNextStretched(std::uint64_t outFrames) noexcept;
  std::uint64_t readStretchedFrom(FrameSource& src,
                                  std::atomic<std::uint64_t>& pos,
                                  float* scratchOut,
                                  std::uint64_t outFrames) noexcept;
  void applyEntrySkip() noexcept;    // callback thread, once
  void enterAfter(bool completedFade) noexcept; // callback thread
  void beginStretchDrain(bool eof = false) noexcept; // callback
  void dropStretch() noexcept;                  // callback thread
  void clearStretch() noexcept;                 // callback thread
  void noteInputFed(const float* interleaved,
                    std::uint64_t frames) noexcept;
  // Direct deck read honouring an owed splice-lag replay.
  std::uint64_t fillDirect(FrameSource& src,
                           std::atomic<std::uint64_t>& pos,
                           float* scratchOut,
                           std::uint64_t outFrames) noexcept;
  void renderInner(float* out, std::uint64_t frames) noexcept;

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
  std::atomic<float> sharedVocalDuck_{0.0f};
  std::atomic<float> sharedFadeShape_{1.0f};
  std::atomic<float> sharedStretch_{1.0f};
  // One-pole low-band state per deck/channel (callback-owned),
  // kept warm in solo phases so the bass handoff has no step.
  float lowA_[kChannels] = {};
  float lowB_[kChannels] = {};
  // One-pole ~3.5 kHz lowpass state of the outgoing deck; the
  // vocal band is this minus lowA_ (AutoMix mid duck).
  float midA_[kChannels] = {};
  std::atomic<std::uint64_t> planRevision_{0};
  std::atomic<std::uint64_t> adoptedRevision_{0};
  std::atomic<std::uint64_t> entrySkipAppliedFrames_{0};
  std::uint64_t adoptedSeq_ = 0; // callback thread only
  bool entrySkipApplied_ = false; // callback thread only
  std::uint64_t currentEntrySkipRemaining_ = 0; // callback thread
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
  // AutoMix stretch state (callback-owned after construction).
  std::unique_ptr<automix::AutoMixProcessor> processor_;
  std::array<float, 8192 * kChannels> scratchIn_{};
  bool stretchPrimed_ = false;
  StretchOwner stretchOwner_ = StretchOwner::None;
  double stretchTarget_ = 1.0;
  double stretchAfterStartRate_ = 1.0;
  double stretchInputRemainder_ = 0.0;
  std::uint64_t afterFrames_ = 0;
  bool stretchDraining_ = false;
  std::uint64_t stretchDrainRemaining_ = 0;
  std::uint64_t stretchDrainPos_ = 0;
  // Single-call flush() output (Signalsmith flush is terminal:
  // per-block calls emit one block then silence).
  std::array<float, 8192 * kChannels> drainBuf_{};
  // Ring of the last input frames fed to the processor, indexed
  // by stretchInputFed_: the drain tail is crossfaded into the
  // original audio so the flush window-out does not dip.
  std::array<float, 8192 * kChannels> inputHistory_{};
  std::uint64_t stretchInputFed_ = 0;
  // Splice alignment: after the drain, direct reading resumes
  // at consumed+lag (lag <= 0: replay -lag history frames).
  std::int64_t spliceLag_ = 0;
  StretchOwner spliceOwner_ = StretchOwner::None;
  bool fadeHeldForStretch_ = false;
  std::atomic<std::uint64_t> stretchLatency_{0};
  // Tail frames emitted by draining in the Before phase: heard
  // music the deck counter did not advance for (input was read
  // ahead by the prime). Keeps the position clock honest.
  std::atomic<std::uint64_t> stretchHeardExtra_{0};
};

} // namespace loma
