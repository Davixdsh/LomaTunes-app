#include "Mixer.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace loma {
namespace {
constexpr double kHalfPi = 1.5707963267948966;
// One-pole lowpass coefficient, ~180 Hz at 48 kHz.
constexpr float kBassAlpha = 0.0233f;
// One-pole lowpass coefficient, ~3.5 kHz at 48 kHz: with the
// 180 Hz state it brackets the lead-vocal band for the duck.
constexpr float kMidAlpha = 0.367f;
float smoothstep(double lo, double hi, double t) {
  const double x = std::clamp((t - lo) / (hi - lo), 0.0, 1.0);
  return static_cast<float>(x * x * (3.0 - 2.0 * x));
}
// Split sample into low/high, scale the low band by bassGain.
float bassScaled(float sample, float& lowState, float bassGain) noexcept {
  lowState += kBassAlpha * (sample - lowState);
  return (sample - lowState) + lowState * bassGain;
}
}

void Mixer::gains(double t, float& gainCurrent, float& gainNext) noexcept {
  if (t <= 0.0) { gainCurrent = 1.0f; gainNext = 0.0f; return; }
  if (t >= 1.0) { gainCurrent = 0.0f; gainNext = 1.0f; return; }
  gainCurrent = static_cast<float>(std::cos(t * kHalfPi));
  gainNext = static_cast<float>(std::sin(t * kHalfPi));
}

void Mixer::gains(double t, double shape, float& gainCurrent,
                  float& gainNext) noexcept {
  // Plain crossfade (shape exactly 1) keeps the original curve
  // bit-exact; only AutoMix plans carry another shape.
  if (shape == 1.0 || !std::isfinite(shape)) {
    gains(t, gainCurrent, gainNext);
    return;
  }
  if (t <= 0.0) { gainCurrent = 1.0f; gainNext = 0.0f; return; }
  if (t >= 1.0) { gainCurrent = 0.0f; gainNext = 1.0f; return; }
  const double clamped = std::clamp(shape, 0.4, 1.6);
  gainCurrent =
      static_cast<float>(std::cos(std::pow(t, clamped) * kHalfPi));
  gainNext = static_cast<float>(
      std::sin(std::pow(t, 2.0 - clamped) * kHalfPi));
}

float Mixer::softLimit(float x) noexcept {
  constexpr float kKnee = 0.9f;
  const float y = x * kHeadroomGain;
  if (y > kKnee) return kKnee + (1.0f - kKnee) * std::tanh((y - kKnee) / (1.0f - kKnee));
  if (y < -kKnee) return -kKnee + (1.0f - kKnee) * std::tanh((y + kKnee) / (1.0f - kKnee));
  return y;
}

void Mixer::adoptPlanIfNeeded() noexcept {
  const std::uint64_t seq = planSeq_.load(std::memory_order_acquire);
  if (seq == adoptedSeq_ || (seq & 1u) != 0) return; // unchanged/writing
  const std::uint64_t start =
      sharedStartFrame_.load(std::memory_order_relaxed);
  const std::uint64_t fade =
      sharedFadeFrames_.load(std::memory_order_relaxed);
  const std::uint64_t skip =
      sharedEntrySkipFrames_.load(std::memory_order_relaxed);
  const float currentGain =
      sharedCurrentGain_.load(std::memory_order_relaxed);
  const float nextGain = sharedNextGain_.load(std::memory_order_relaxed);
  const float bassSwap = sharedBassSwap_.load(std::memory_order_relaxed);
  const float vocalDuck =
      sharedVocalDuck_.load(std::memory_order_relaxed);
  const float fadeShape =
      sharedFadeShape_.load(std::memory_order_relaxed);
  const float stretch = sharedStretch_.load(std::memory_order_relaxed);
  if (planSeq_.load(std::memory_order_acquire) != seq) return; // torn
  if (phase_.load(std::memory_order_relaxed) != Phase::Before) return;
  activePlan_.crossfade.startFrame = start;
  activePlan_.crossfade.fadeFrames = fade;
  if (!entrySkipApplied_) {
    // `skip` is the plan total; frames already discarded by a
    // partial application must not be discarded again when a
    // replan is adopted after falling back to Before. Never
    // latch entrySkipApplied_ here: an early plan with skip 0
    // (analysis has not found the entry cue yet) would make a
    // later replan's nonzero cue be ignored. applyEntrySkip()
    // latches it once the fade/skip actually consumes it.
    const std::uint64_t applied =
        entrySkipAppliedFrames_.load(std::memory_order_relaxed);
    activePlan_.nextEntrySkipFrames = skip > applied ? skip - applied : 0;
  }
  activePlan_.currentGainLinear = currentGain;
  activePlan_.nextGainLinear = nextGain;
  activePlan_.bassSwapStrength = bassSwap;
  activePlan_.vocalDuckStrength = vocalDuck;
  activePlan_.fadeShape = fadeShape;
  activePlan_.timeStretchRatio = stretch;
  adoptedSeq_ = seq;
  adoptedRevision_.store(seq / 2, std::memory_order_release);
}

void Mixer::applyEntrySkip() noexcept {
  if (entrySkipApplied_) return;
  std::uint64_t remaining = activePlan_.nextEntrySkipFrames;
  while (remaining > 0 && next_.available() > 0) {
    const std::uint64_t chunk = std::min<std::uint64_t>(remaining, kScratchFrames);
    const std::uint64_t got = next_.readFrames(scratchB_.data(), chunk);
    if (got == 0) break;
    nextPos_.fetch_add(got, std::memory_order_relaxed);
    entrySkipAppliedFrames_.fetch_add(got, std::memory_order_relaxed);
    remaining -= got;
  }
  activePlan_.nextEntrySkipFrames = remaining;
  // Applied only when fully discarded. Marking it applied on
  // exhaustion forgot the remainder: buffered drain/splice
  // audio (or frames arriving after a transient EOF flag)
  // could then sound the skipped intro, and an exhausted
  // fade advanced over silence instead of holding/falling
  // back. Callers handle the exhausted-with-remainder case
  // explicitly (done / back to Before).
  entrySkipApplied_ = remaining == 0;
}

void Mixer::ensureProcessor() {
  if (!processor_) processor_ = std::make_unique<automix::AutoMixProcessor>();
}

double Mixer::currentStretchRate() const noexcept {
  const double target =
      stretchTarget_ != 1.0 ? stretchTarget_ : activePlan_.timeStretchRatio;
  if (target == 1.0 || !stretchPrimed_) return 1.0;
  const Phase phase = phase_.load(std::memory_order_relaxed);
  if (phase == Phase::Crossfading) {
    // Ramp in over the first third of the fade (0.5-2 s), then
    // hold: a fixed 0.5 s ramp on a long blend is an audible
    // tempo step, and beatmatch only needs to be exact once
    // both decks are up.
    const double rampSeconds = std::clamp(
        static_cast<double>(activePlan_.crossfade.fadeFrames) /
            kSampleRate / 3.0,
        0.5, 2.0);
    const double ramp = std::min(
        1.0, static_cast<double>(fadePos_) / (rampSeconds * kSampleRate));
    return 1.0 + (target - 1.0) * ramp;
  }
  if (phase == Phase::After || stretchPrimed_) {
    // Ramp back to native rate over 2 s after promotion, from
    // the rate sounding when the fade ended (a skip inside the
    // 0.5 s ramp-in must not jump the rate); the track must not
    // stay stretched.
    const double ramp = std::min(
        1.0, static_cast<double>(afterFrames_) / (2.0 * kSampleRate));
    const double start = stretchAfterStartRate_ != 1.0
                             ? stretchAfterStartRate_
                             : target;
    return start + (1.0 - start) * ramp;
  }
  return 1.0;
}

void Mixer::enterAfter(bool completedFade) noexcept {
  if (phase_.load(std::memory_order_relaxed) == Phase::Crossfading) {
    // Capture the sounding rate before leaving the fade so the
    // return ramp is continuous even on an early skip.
    stretchAfterStartRate_ = currentStretchRate();
    afterFrames_ = 0;
  }
  phase_.store(Phase::After, std::memory_order_release);
  if (completedFade)
    crossfadeCompleted_.fetch_add(1, std::memory_order_release);
}

void Mixer::clearStretch() noexcept {
  // Fully reset so the NEXT transition can prime afresh: a
  // leftover done/target silently disabled its stretch and
  // froze nextPositionFrames.
  stretchPrimed_ = false;
  stretchOwner_ = StretchOwner::None;
  stretchDraining_ = false;
  stretchDrainRemaining_ = 0;
  stretchDrainPos_ = 0;
  stretchTarget_ = 1.0;
  stretchAfterStartRate_ = 1.0;
  stretchInputRemainder_ = 0.0;
  stretchInputFed_ = 0;
  stretchLatency_.store(0, std::memory_order_relaxed);
  if (processor_) processor_->reset();
}

void Mixer::noteInputFed(const float* interleaved,
                         std::uint64_t frames) noexcept {
  for (std::uint64_t i = 0; i < frames; ++i) {
    const std::uint64_t slot = (stretchInputFed_ + i) % 8192;
    inputHistory_[slot * kChannels] = interleaved[i * kChannels];
    inputHistory_[slot * kChannels + 1] =
        interleaved[i * kChannels + 1];
  }
  stretchInputFed_ += frames;
}

void Mixer::beginStretchDrain(bool eof) noexcept {
  if (!stretchPrimed_ || stretchDraining_) return;
  // The deck was read primeFrames ahead of what has sounded.
  // Flush exactly that tail (no new input) before reading the
  // deck directly, so no audio is skipped and the position
  // clock catches up instead of lagging ~150 ms forever.
  // Signalsmith flush() is terminal (it resets the STFT), so
  // it is called ONCE into drainBuf_ and served from there;
  // per-block flush calls emitted one block then silence.
  stretchDrainRemaining_ = std::min<std::uint64_t>(
      stretchLatency_.load(std::memory_order_relaxed), 8192);
  stretchDrainPos_ = 0;
  if (stretchDrainRemaining_ == 0 || !processor_) {
    clearStretch();
    return;
  }
  processor_->flush(drainBuf_.data(), stretchDrainRemaining_, 1.0);
  // flush() windows its last interval out: serving the whole
  // tail then splicing to direct reading dips ~16 ms to near
  // silence. Crossfade the tail into the original input audio
  // (same timeline, from the history ring) so the splice is
  // seamless and no frame is skipped or repeated.
  // At EOF the flush decay is the natural track ending: serve
  // it whole, no splice blend or trim.
  const std::uint64_t overlap =
      eof || stretchDrainRemaining_ < 6144
          ? 0
          : std::min<std::uint64_t>(2048, stretchDrainRemaining_ / 2);
  spliceLag_ = 0;
  if (overlap > 0 && stretchInputFed_ >= overlap + 2048) {
    // The stretched tail's phase drifts from the original by
    // the accumulated rate error, so a naive crossfade cancels
    // at its midpoint; flush() also windows its last ~900
    // frames out. Align by correlation over the still-full
    // head of a long overlap (lag <= 0 only: future input is
    // not in the history ring), then blend with gains
    // normalized by the measured correlation so neither a dip
    // (uncorrelated) nor a bump (correlated) appears.
    const std::uint64_t tailStart =
        stretchDrainRemaining_ - 4096 - overlap;
    const std::uint64_t corrLen = std::min<std::uint64_t>(1024, overlap);
    auto drainMono = [&](std::uint64_t i) {
      return 0.5 * (drainBuf_[(tailStart + i) * kChannels] +
                    drainBuf_[(tailStart + i) * kChannels + 1]);
    };
    auto histMono = [&](std::int64_t pos) {
      const std::uint64_t slot =
          static_cast<std::uint64_t>(pos) % 8192;
      return 0.5 * (inputHistory_[slot * kChannels] +
                    inputHistory_[slot * kChannels + 1]);
    };
    double drainEnergy = 0.0;
    for (std::uint64_t i = 0; i < corrLen; i += 2)
      drainEnergy += drainMono(i) * drainMono(i);
    double bestScore = -1e100;
    double bestRho = 0.0;
    std::int64_t bestLag = 0;
    // History segment ends at fed-1+lag so the replay starting
    // at fed+lag is the adjacent sample: no content skip.
    const std::int64_t base =
        static_cast<std::int64_t>(stretchInputFed_ - overlap);
    for (std::int64_t lag = 0; lag >= -2048; --lag) {
      double corr = 0.0, energy = 0.0;
      for (std::uint64_t i = 0; i < corrLen; i += 2) {
        const double hst =
            histMono(base + lag + static_cast<std::int64_t>(i));
        corr += drainMono(i) * hst;
        energy += hst * hst;
      }
      const double rho = (energy > 0.0 && drainEnergy > 0.0)
                             ? corr / std::sqrt(energy * drainEnergy)
                             : 0.0;
      // Tie-break toward lag 0 (least replay); a weak
      // correlation (silence/antiphase) must not force one.
      if (rho > bestScore + 1e-4) {
        bestScore = rho;
        bestRho = std::clamp(rho, 0.0, 1.0);
        bestLag = lag;
      }
    }
    if (bestRho < 0.3) { // blend/replay stay adjacent
      bestLag = 0;
      bestRho = 0.0;
    }
    spliceLag_ = bestLag;
    spliceOwner_ = stretchOwner_;
    for (std::uint64_t i = 0; i < overlap; ++i) {
      const double t = static_cast<double>(i + 1) / overlap;
      const double norm = std::sqrt((1.0 - t) * (1.0 - t) + t * t +
                                    2.0 * t * (1.0 - t) * bestRho);
      const double gDrain = (1.0 - t) / norm;
      const double gHist = t / norm;
      const std::uint64_t slot = static_cast<std::uint64_t>(
          base + bestLag + static_cast<std::int64_t>(i)) % 8192;
      for (std::uint32_t ch = 0; ch < kChannels; ++ch) {
        float& dst = drainBuf_[(tailStart + i) * kChannels + ch];
        dst = static_cast<float>(
            dst * gDrain + inputHistory_[slot * kChannels + ch] * gHist);
      }
    }
  }
  if (!eof && overlap > 0 && stretchDrainRemaining_ > 4096) {
    // Do not serve the flush decay/discontinuity region; the
    // blend above already handed over to the original audio.
    stretchDrainRemaining_ -= 4096;
    stretchLatency_.store(stretchDrainRemaining_,
                          std::memory_order_relaxed);
  }
  stretchDraining_ = true;
}

void Mixer::dropStretch() noexcept {
  // The stretched deck is gone (next died mid-fade): reset so
  // its tail never bleeds into the surviving deck.
  clearStretch();
  spliceLag_ = 0;
  spliceOwner_ = StretchOwner::None;
  stretchInputFed_ = 0;
}

std::uint64_t Mixer::fillDirect(FrameSource& src,
                                std::atomic<std::uint64_t>& pos,
                                float* scratchOut,
                                std::uint64_t outFrames) noexcept {
  std::uint64_t filled = 0;
  // Only the owning deck consumes the replay; reading the
  // other deck must not clear the debt.
  if (spliceLag_ < 0 &&
      ((&src == &current_) == (spliceOwner_ == StretchOwner::Current))) {
    const std::uint64_t replay = std::min<std::uint64_t>(
        outFrames, static_cast<std::uint64_t>(-spliceLag_));
    for (std::uint64_t i = 0; i < replay; ++i) {
      const std::uint64_t slot =
          (stretchInputFed_ + static_cast<std::uint64_t>(spliceLag_) +
           i) %
          8192;
      scratchOut[i * kChannels] = inputHistory_[slot * kChannels];
      scratchOut[i * kChannels + 1] =
          inputHistory_[slot * kChannels + 1];
    }
    filled = replay;
    spliceLag_ += static_cast<std::int64_t>(replay);
    if (&src == &current_)
      stretchHeardExtra_.fetch_add(replay, std::memory_order_relaxed);
    if (filled >= outFrames) return filled;
  }
  const std::uint64_t rest = outFrames - filled;
  const std::uint64_t got =
      src.readFrames(scratchOut + filled * kChannels, rest);
  if (got < rest)
    std::memset(scratchOut + (filled + got) * kChannels, 0,
                static_cast<std::size_t>(rest - got) * kChannels *
                    sizeof(float));
  pos.fetch_add(got, std::memory_order_relaxed);
  return filled + got;
}

std::uint64_t Mixer::readNextStretched(std::uint64_t outFrames) noexcept {
  return readStretchedFrom(next_, nextPos_, scratchB_.data(), outFrames);
}
std::uint64_t Mixer::readStretchedFrom(
    FrameSource& src, std::atomic<std::uint64_t>& pos, float* scratchOut,
    std::uint64_t outFrames) noexcept {
  // Entry-skip remainder on the next deck: nothing from it may
  // sound -- not direct frames, not the stretch prime/drain
  // tail, not a splice replay -- until the remainder has been
  // discarded. Callers normally hold before reaching here;
  // this is the belt to that brace.
  if (&src == &next_ && !entrySkipApplied_ &&
      activePlan_.nextEntrySkipFrames > 0) {
    std::memset(scratchOut, 0,
                static_cast<std::size_t>(outFrames) * kChannels *
                    sizeof(float));
    return 0;
  }
  if (!processor_ ||
      (activePlan_.timeStretchRatio == 1.0 && stretchTarget_ == 1.0) ||
      !stretchPrimed_) {
    if ((activePlan_.timeStretchRatio == 1.0 && !stretchPrimed_) ||
        !processor_)
      return fillDirect(src, pos, scratchOut, outFrames);
    // else: fall through to priming below
  }
  if (!stretchPrimed_ && spliceLag_ < 0)
    return fillDirect(src, pos, scratchOut, outFrames);
  if (stretchPrimed_ &&
      ((&src == &current_) != (stretchOwner_ == StretchOwner::Current)))
    return fillDirect(src, pos, scratchOut, outFrames);
  if (stretchPrimed_ && !stretchDraining_ && src.exhausted() &&
      src.available() == 0)
    beginStretchDrain(/*eof=*/true); // emit primed tail, finish
  if (stretchDraining_) {
    const std::uint64_t n = std::min(outFrames, stretchDrainRemaining_);
    if (n > 0)
      std::memcpy(scratchOut,
                  drainBuf_.data() + stretchDrainPos_ * kChannels,
                  static_cast<std::size_t>(n) * kChannels * sizeof(float));
    stretchDrainPos_ += n;
    stretchDrainRemaining_ -= n;
    stretchLatency_.store(stretchDrainRemaining_,
                          std::memory_order_relaxed);
    if (&src == &current_)
      stretchHeardExtra_.fetch_add(n, std::memory_order_relaxed);
    if (stretchDrainRemaining_ > 0) return n;
    const std::int64_t lag = spliceLag_;
    const std::uint64_t fed = stretchInputFed_;
    clearStretch();
    // Splice adjustment survives the clear; fillDirect replays
    // the owed history frames before reading the deck.
    spliceLag_ = lag;
    stretchInputFed_ = fed;
    if (n >= outFrames) return n;
    return n + fillDirect(src, pos, scratchOut + n * kChannels,
                          outFrames - n);
  }
  if (!stretchPrimed_) {
    stretchPrimed_ = true;
    stretchOwner_ =
        &src == &current_ ? StretchOwner::Current : StretchOwner::Next;
    const std::uint64_t prime = static_cast<std::uint64_t>(
        processor_->primeFrames(activePlan_.timeStretchRatio));
    const std::uint64_t got = src.readFrames(scratchIn_.data(), prime);
    if (got < prime)
      std::memset(scratchIn_.data() + got * kChannels, 0,
                  static_cast<std::size_t>(prime - got) * kChannels *
                      sizeof(float));
    stretchTarget_ = activePlan_.timeStretchRatio;
    noteInputFed(scratchIn_.data(), prime);
    processor_->prime(scratchIn_.data(), prime, stretchTarget_);
    stretchLatency_.store(prime, std::memory_order_relaxed);
    pos.fetch_add(got, std::memory_order_relaxed);
  }
  const double rate = currentStretchRate();
  const double wanted = outFrames * rate + stretchInputRemainder_;
  const std::uint64_t inFrames =
      static_cast<std::uint64_t>(std::floor(wanted));
  stretchInputRemainder_ = wanted - static_cast<double>(inFrames);
  const std::uint64_t capped = std::min<std::uint64_t>(inFrames, 8192);
  const std::uint64_t got = src.readFrames(scratchIn_.data(), capped);
  if (got < capped)
    std::memset(scratchIn_.data() + got * kChannels, 0,
                static_cast<std::size_t>(capped - got) * kChannels *
                    sizeof(float));
  noteInputFed(scratchIn_.data(), capped);
  processor_->process(scratchIn_.data(), capped, scratchOut, outFrames);
  pos.fetch_add(got, std::memory_order_relaxed);
  if (got >= capped) return outFrames;
  if (src.exhausted()) {
    // EOF shortfall: the primed tail still has to drain on the
    // following calls; reporting a short block here would make
    // the caller finish before the tail is heard.
    return outFrames;
  }
  const double shortfall =
      rate > 0.0 ? (capped - got) / rate : (capped - got);
  return shortfall >= outFrames
             ? 0
             : outFrames - static_cast<std::uint64_t>(shortfall);
}

void Mixer::render(float* out, std::uint64_t frames) noexcept {
  adoptPlanIfNeeded();
  renderInner(out, frames);
  const float gain = masterGain_.load(std::memory_order_acquire);
  if (gain != 1.0f)
    for (std::uint64_t i = 0; i < frames * kChannels; ++i) out[i] *= gain;
}

void Mixer::renderInner(float* out, std::uint64_t frames) noexcept {
  std::uint64_t doneFrames = 0;
  while (doneFrames < frames) {
    if (done_.load(std::memory_order_relaxed)) {
      std::memset(out + doneFrames * kChannels, 0,
                  static_cast<std::size_t>(frames - doneFrames) * kChannels *
                      sizeof(float));
      break;
    }
    if (skipRequested_.load(std::memory_order_acquire) &&
        phase_.load(std::memory_order_acquire) != Phase::After) {
      skipRequested_.store(false, std::memory_order_release);
      if (next_.available() > 0) {
        applyEntrySkip();
        const bool wasFading =
            phase_.load(std::memory_order_acquire) == Phase::Crossfading;
        if (stretchOwner_ == StretchOwner::Current ||
            spliceOwner_ == StretchOwner::Current)
          dropStretch(); // user leaves the stretched track
        enterAfter(wasFading);
        continue;
      }
      if (next_.exhausted()) {
        done_.store(true, std::memory_order_release);
        continue;
      }
      // Next not ready: keep request pending for a later block.
      skipRequested_.store(true, std::memory_order_release);
    }
    std::uint64_t chunk = std::min<std::uint64_t>(frames - doneFrames,
                                                  kScratchFrames);
    float* dst = out + doneFrames * kChannels;
    const Phase phase = phase_.load(std::memory_order_acquire);
    const std::uint64_t rendered = outputFrames_.load(std::memory_order_relaxed);

    if (phase == Phase::Before) {
      if (currentEntrySkipRemaining_ > 0) {
        // Promoted deck still owes part of its entry skip:
        // discard as data arrives, hold silence meanwhile, and
        // never let a carried stretch drain/splice replay (read
        // before the skip) sound the intro.
        if (stretchOwner_ == StretchOwner::Current ||
            spliceOwner_ == StretchOwner::Current)
          dropStretch();
        while (currentEntrySkipRemaining_ > 0 &&
               current_.available() > 0) {
          const std::uint64_t want = std::min<std::uint64_t>(
              currentEntrySkipRemaining_, kScratchFrames);
          const std::uint64_t got =
              current_.readFrames(scratchA_.data(), want);
          if (got == 0) break;
          currentPos_.fetch_add(got, std::memory_order_relaxed);
          currentEntrySkipRemaining_ -= got;
        }
        if (currentEntrySkipRemaining_ > 0) {
          if (current_.exhausted()) {
            // Whole remainder was intro and the track ended:
            // nothing to sound.
            done_.store(true, std::memory_order_release);
            continue;
          }
          std::memset(dst, 0,
                      static_cast<std::size_t>(chunk) * kChannels *
                          sizeof(float));
          underrunCurrent_.fetch_add(chunk, std::memory_order_relaxed);
          outputFrames_.fetch_add(chunk, std::memory_order_relaxed);
          doneFrames += chunk;
          continue;
        }
      }
      // A fade starting during the current deck's stretch
      // return ramp would feed the next deck through the
      // current deck's processor and skip its tail. Hold the
      // fade (current keeps sounding) until the drain ends.
      const bool stretchBusy =
          stretchPrimed_ && stretchOwner_ == StretchOwner::Current;
      if (stretchBusy && fadeArmed_ &&
          rendered >= activePlan_.crossfade.startFrame)
        fadeHeldForStretch_ = true;
      if (stretchBusy && fadeArmed_ && current_.exhausted() &&
          current_.available() == 0 && next_.available() > 0) {
        // Short promoted track: EOF before the return ramp
        // ends. Fade over the drain tail instead of stepping
        // to the next track at EOF.
        beginStretchDrain();
        activePlan_.crossfade.fadeFrames =
            std::max<std::uint64_t>(1, stretchDrainRemaining_);
        fadeHeldForStretch_ = false;
        applyEntrySkip();
        phase_.store(Phase::Crossfading, std::memory_order_release);
        crossfadeStarted_.fetch_add(1, std::memory_order_release);
        continue;
      }
      const bool atStart = fadeArmed_ && !stretchBusy &&
                           rendered >= activePlan_.crossfade.startFrame;
      if (atStart && nextReady() && (next_.available() > 0 || next_.exhausted())) {
        if (next_.available() == 0 && next_.exhausted()) {
          // Next track is empty: nothing to fade into.
          fadeArmed_ = false;
        } else {
          if (fadeHeldForStretch_) {
            // The hold ate into the fade window: shrink the
            // fade so it still ends at the exit instead of
            // jumping the incoming gain at EOF.
            fadeHeldForStretch_ = false;
            const std::uint64_t held =
                rendered - activePlan_.crossfade.startFrame;
            const std::uint64_t minFade = 64;
            activePlan_.crossfade.fadeFrames =
                activePlan_.crossfade.fadeFrames > held + minFade
                    ? activePlan_.crossfade.fadeFrames - held
                    : minFade;
          }
          { applyEntrySkip(); phase_.store(Phase::Crossfading, std::memory_order_release); crossfadeStarted_.fetch_add(1, std::memory_order_release); }
          continue;
        }
      }
      std::uint64_t segment = chunk;
      if (fadeArmed_ && !stretchBusy &&
          rendered < activePlan_.crossfade.startFrame)
        segment = std::min(segment, activePlan_.crossfade.startFrame - rendered);
      // Peek: if current is exhausted, EOF handling below starts the
      // fade immediately instead of emitting planned silence.
      std::uint64_t got;
      if ((stretchPrimed_ && stretchOwner_ == StretchOwner::Current) ||
          spliceLag_ < 0) {
        got = readStretchedFrom(current_, currentPos_, scratchA_.data(),
                                segment);
        afterFrames_ += segment;
        if (afterFrames_ >= 2 * kSampleRate) beginStretchDrain();
      } else {
        got = current_.readFrames(scratchA_.data(), segment);
        currentPos_.fetch_add(got, std::memory_order_relaxed);
      }
      for (std::uint64_t i = 0; i < segment; ++i)
        for (std::uint32_t ch = 0; ch < kChannels; ++ch) {
          float sample = scratchA_[i * kChannels + ch];
          if (activePlan_.bassSwapStrength > 0.0)
            sample = bassScaled(sample, lowA_[ch], 1.0f);
          if (activePlan_.vocalDuckStrength > 0.0)
            midA_[ch] += kMidAlpha * (sample - midA_[ch]);
          dst[i * kChannels + ch] =
              softLimit(sample * activePlan_.currentGainLinear);
        }
      if (got < segment) {
        if (current_.exhausted()) {
          // Real EOF (possibly early): only `got` frames are music.
          // Zero the tail we already wrote, advance by got only, and
          // begin the fade right here in the same block.
          std::memset(dst + got * kChannels, 0,
                      static_cast<std::size_t>(segment - got) * kChannels *
                          sizeof(float));
          outputFrames_.fetch_add(got, std::memory_order_relaxed);
          doneFrames += got;
          if (next_.available() > 0) {
            if (fadeArmed_) {
              activePlan_.crossfade.startFrame = rendered + got;
              { applyEntrySkip(); phase_.store(Phase::Crossfading, std::memory_order_release); crossfadeStarted_.fetch_add(1, std::memory_order_release); }
            }
            if (got == 0 && !fadeArmed_) {
              // Current done, no fade (next died earlier): finish.
              applyEntrySkip();
              enterAfter(false);
            }
            continue;
          }
          if (next_.exhausted()) {
            done_.store(true, std::memory_order_release);
            continue;
          }
          // Next not ready yet: emit silence for the rest of chunk,
          // count it, retry fade next block. No musical clock advance
          // beyond the silence actually emitted.
          const std::uint64_t rest = frames - doneFrames;
          std::memset(out + doneFrames * kChannels, 0,
                      static_cast<std::size_t>(rest) * kChannels * sizeof(float));
          underrunNext_.fetch_add(rest, std::memory_order_relaxed);
          outputFrames_.fetch_add(rest, std::memory_order_relaxed);
          activePlan_.crossfade.startFrame = outputFrames_.load(std::memory_order_relaxed);
          break;
        }
        // Transient underrun: silence gap, shift planned start so the
        // gap itself does not trigger the fade.
        underrunCurrent_.fetch_add(segment - got, std::memory_order_relaxed);
        activePlan_.crossfade.startFrame += (segment - got);
      }
      outputFrames_.fetch_add(segment, std::memory_order_relaxed);
      doneFrames += segment;
    } else if (phase == Phase::Crossfading) {
      if (fadePos_ >= activePlan_.crossfade.fadeFrames) {
        enterAfter(true);
        continue;
      }
      if (current_.exhausted() &&
          !(stretchPrimed_ && stretchOwner_ == StretchOwner::Current) &&
          activePlan_.requestedMode != TransitionMode::AutoMix) {
        enterAfter(true); // Crossfade EOF mid-fade: no volume dip
        continue;
      }
      // AutoMix: current EOF before/at the fade fades the next
      // track in over the remaining fade instead of stepping to
      // full gain; next starvation holds via segment==0 below.
      if (next_.exhausted() && next_.available() == 0) {
        fadeArmed_ = false; // next died: current continues solo
        if (stretchOwner_ == StretchOwner::Next)
          dropStretch(); // never feed current through next's tail
        phase_.store(Phase::Before, std::memory_order_release);
        continue;
      }
      if (!entrySkipApplied_) applyEntrySkip();
      if (!entrySkipApplied_ && next_.exhausted() &&
          next_.available() == 0) {
        // Next ended inside its entry skip: it never sounds,
        // current continues solo (same as next dying mid-fade)
        // instead of fading over silence to a dead deck.
        fadeArmed_ = false;
        if (stretchOwner_ == StretchOwner::Next) dropStretch();
        phase_.store(Phase::Before, std::memory_order_release);
        continue;
      }
      std::uint64_t segment =
          std::min(chunk, activePlan_.crossfade.fadeFrames - fadePos_);
      // Entry-skip remainder still owed: the fade clock must
      // not advance (segment 0 hold below) until it is fully
      // discarded, even though an exhausted next would
      // otherwise leave the segment uncapped.
      if (!entrySkipApplied_) segment = 0;
      // Do not advance the fade clock over frames next cannot supply
      // (unless next is exhausted, handled above / by availability).
      if (!next_.exhausted()) {
        const double rate =
            stretchPrimed_ && stretchOwner_ == StretchOwner::Current
                ? 1.0 // next reads direct while current drains
                : currentStretchRate();
        std::uint64_t available = next_.available();
        if (!stretchPrimed_ && activePlan_.timeStretchRatio != 1.0 &&
            processor_) {
          // First fade segment also consumes the prime read.
          const auto prime = static_cast<std::uint64_t>(
              processor_->primeFrames(activePlan_.timeStretchRatio));
          available = available > prime ? available - prime : 0;
        }
        const std::uint64_t supply =
            rate > 0.0 ? static_cast<std::uint64_t>(available / rate)
                       : available;
        segment = std::min(segment, supply);
      }
      if (segment == 0) {
        // Next underrun mid-fade: hold position, current solo
        // at exactly the gain/processing it had in the fade at
        // this t -- shaped gain, bass handoff and vocal duck
        // included, with low/mid state kept warm -- so the
        // hold neither steps the level nor jumps when the fade
        // resumes. Plain Crossfade (shape 1, no DJ processing)
        // renders bit-identically to before.
        float gA, gB;
        const double t = activePlan_.crossfade.fadeFrames <= 1
                             ? 1.0
                             : static_cast<double>(fadePos_) /
                                   static_cast<double>(activePlan_.crossfade.fadeFrames - 1);
        gains(t, activePlan_.fadeShape, gA, gB);
        underrunNext_.fetch_add(chunk, std::memory_order_relaxed);
        if (stretchPrimed_ && stretchOwner_ == StretchOwner::Current) {
          readStretchedFrom(current_, currentPos_, scratchA_.data(),
                            chunk);
        } else if (spliceLag_ < 0 &&
                   spliceOwner_ == StretchOwner::Current) {
          const std::uint64_t got =
              fillDirect(current_, currentPos_, scratchA_.data(), chunk);
          if (got < chunk && !current_.exhausted())
            underrunCurrent_.fetch_add(chunk - got,
                                       std::memory_order_relaxed);
        } else {
          const std::uint64_t got =
              current_.readFrames(scratchA_.data(), chunk);
          currentPos_.fetch_add(got, std::memory_order_relaxed);
          if (got < chunk && !current_.exhausted())
            underrunCurrent_.fetch_add(chunk - got,
                                       std::memory_order_relaxed);
        }
        const float strength =
            static_cast<float>(activePlan_.bassSwapStrength);
        const float duck =
            static_cast<float>(activePlan_.vocalDuckStrength);
        const float bassA = 1.0f - strength * smoothstep(0.35, 0.65, t);
        const float duckAmount = duck * smoothstep(0.2, 0.8, t);
        const bool djProcessing = strength > 0.0f || duck > 0.0f;
        // No DJ processing (plain Crossfade, including a deck
        // gain carried from a previous AutoMix): keep the
        // pre-DJ float association sample * (gA * gain) so the
        // hold stays bit-identical. The DJ path matches the
        // fade's (sample * gA) * gain expression instead.
        const float holdGain = gA * activePlan_.currentGainLinear;
        for (std::uint64_t i = 0; i < chunk; ++i)
          for (std::uint32_t ch = 0; ch < kChannels; ++ch) {
            float a = scratchA_[i * kChannels + ch];
            if (djProcessing) {
              const float origA = a;
              a = bassScaled(a, lowA_[ch], bassA);
              if (duck > 0.0f) {
                midA_[ch] += kMidAlpha * (origA - midA_[ch]);
                a -= duckAmount * (midA_[ch] - lowA_[ch]);
              }
              dst[i * kChannels + ch] =
                  softLimit(a * gA * activePlan_.currentGainLinear);
            } else {
              dst[i * kChannels + ch] = softLimit(a * holdGain);
            }
          }
        outputFrames_.fetch_add(chunk, std::memory_order_relaxed);
        doneFrames += chunk;
        continue;
      }
      const bool currentStretched =
          stretchPrimed_ && stretchOwner_ == StretchOwner::Current;
      const std::uint64_t gotA =
          currentStretched
              ? readStretchedFrom(current_, currentPos_,
                                  scratchA_.data(), segment)
              : fillDirect(current_, currentPos_, scratchA_.data(),
                           segment);
      const std::uint64_t gotB = readNextStretched(segment);
      // currentPos_ accounted inside readStretchedFrom/fillDirect.
      // nextPos_ is accounted inside readStretchedFrom in every
      // path (direct, stretched, drain remainder).
      if (gotA < segment && !current_.exhausted())
        underrunCurrent_.fetch_add(segment - gotA, std::memory_order_relaxed);
      if (gotB < segment && !next_.exhausted())
        underrunNext_.fetch_add(segment - gotB, std::memory_order_relaxed);
      const std::uint64_t denom =
          activePlan_.crossfade.fadeFrames <= 1 ? 1 : activePlan_.crossfade.fadeFrames - 1;
      for (std::uint64_t i = 0; i < segment; ++i) {
        const double t = activePlan_.crossfade.fadeFrames <= 1
                             ? 1.0
                             : static_cast<double>(fadePos_ + i) /
                                   static_cast<double>(denom);
        float gA, gB;
        gains(t, activePlan_.fadeShape, gA, gB);
        // Bass handoff around the midpoint: outgoing low band
        // leaves as incoming low band arrives, never both full.
        const float strength =
            static_cast<float>(activePlan_.bassSwapStrength);
        const float duck =
            static_cast<float>(activePlan_.vocalDuckStrength);
        const float swap = smoothstep(0.35, 0.65, t);
        const float bassA = 1.0f - strength * swap;
        const float bassB = (1.0f - strength) + strength * swap;
        // Vocal duck follows the handoff: the outgoing mid band
        // is pulled down as the incoming line takes over.
        const float duckAmount = duck * smoothstep(0.2, 0.8, t);
        for (std::uint32_t ch = 0; ch < kChannels; ++ch) {
          float a = scratchA_[i * kChannels + ch];
          float b = scratchB_[i * kChannels + ch];
          if (strength > 0.0f || duck > 0.0f) {
            a = bassScaled(a, lowA_[ch], bassA);
            b = bassScaled(b, lowB_[ch], bassB);
          }
          if (duck > 0.0f) {
            const float origA = scratchA_[i * kChannels + ch];
            midA_[ch] += kMidAlpha * (origA - midA_[ch]);
            a -= duckAmount * (midA_[ch] - lowA_[ch]);
          }
          const float mixed = a * gA * activePlan_.currentGainLinear +
                              b * gB * activePlan_.nextGainLinear;
          dst[i * kChannels + ch] = softLimit(mixed);
        }
      }
      fadePos_ += segment;
      outputFrames_.fetch_add(segment, std::memory_order_relaxed);
      doneFrames += segment;
      if (fadePos_ >= activePlan_.crossfade.fadeFrames) enterAfter(true);
    } else { // Phase::After
      if (!entrySkipApplied_) {
        applyEntrySkip();
        if (!entrySkipApplied_ && next_.exhausted() &&
            next_.available() == 0) {
          // Track ended inside its entry skip: nothing may
          // sound, including a stretch drain/splice tail read
          // before the skip completed. End cleanly.
          if (stretchOwner_ == StretchOwner::Next ||
              spliceOwner_ == StretchOwner::Next)
            dropStretch();
          done_.store(true, std::memory_order_release);
          continue; // loop top zero-fills the rest
        }
        if (!entrySkipApplied_) {
          // Entry skip not fully discarded yet: hold silence
          // until enough of the next deck has arrived.
          std::memset(dst, 0,
                      static_cast<std::size_t>(chunk) * kChannels *
                          sizeof(float));
          underrunNext_.fetch_add(chunk, std::memory_order_relaxed);
          outputFrames_.fetch_add(chunk, std::memory_order_relaxed);
          doneFrames += chunk;
          continue;
        }
      }
      std::uint64_t got;
      if ((processor_ && stretchPrimed_ &&
           stretchOwner_ == StretchOwner::Next) ||
          spliceLag_ < 0) {
        got = readNextStretched(chunk);
        std::memcpy(dst, scratchB_.data(),
                    static_cast<std::size_t>(chunk) * kChannels *
                        sizeof(float));
        afterFrames_ += chunk;
        // Rate back to 1.0: drain the primed tail before direct
        // reading (EOF drains inside readStretchedFrom). A short
        // `got` at EOF falls through to the done handling below;
        // starvation counts as underrun, never masked.
        if (afterFrames_ >= 2 * kSampleRate) beginStretchDrain();
      } else {
        got = next_.readFrames(dst, chunk);
        nextPos_.fetch_add(got, std::memory_order_relaxed);
      }
      for (std::uint64_t i = 0; i < chunk; ++i)
        for (std::uint32_t ch = 0; ch < kChannels; ++ch) {
          float sample = dst[i * kChannels + ch];
          if (activePlan_.bassSwapStrength > 0.0)
            sample = bassScaled(sample, lowB_[ch], 1.0f);
          dst[i * kChannels + ch] =
              softLimit(sample * activePlan_.nextGainLinear);
        }
      if (got < chunk) {
        if (next_.exhausted()) {
          std::memset(dst + got * kChannels, 0,
                      static_cast<std::size_t>(chunk - got) * kChannels *
                          sizeof(float));
          outputFrames_.fetch_add(got, std::memory_order_relaxed);
          doneFrames += got;
          done_.store(true, std::memory_order_release);
          continue; // loop top zero-fills the rest of the block
        }
        underrunNext_.fetch_add(chunk - got, std::memory_order_relaxed);
      }
      outputFrames_.fetch_add(chunk, std::memory_order_relaxed);
      doneFrames += chunk;
    }
  }
}

} // namespace loma
