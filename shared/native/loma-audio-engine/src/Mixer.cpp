#include "Mixer.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace loma {
namespace {
constexpr double kHalfPi = 1.5707963267948966;
}

void Mixer::gains(double t, float& gainCurrent, float& gainNext) noexcept {
  if (t <= 0.0) { gainCurrent = 1.0f; gainNext = 0.0f; return; }
  if (t >= 1.0) { gainCurrent = 0.0f; gainNext = 1.0f; return; }
  gainCurrent = static_cast<float>(std::cos(t * kHalfPi));
  gainNext = static_cast<float>(std::sin(t * kHalfPi));
}

float Mixer::softLimit(float x) noexcept {
  constexpr float kKnee = 0.9f;
  const float y = x * kHeadroomGain;
  if (y > kKnee) return kKnee + (1.0f - kKnee) * std::tanh((y - kKnee) / (1.0f - kKnee));
  if (y < -kKnee) return -kKnee + (1.0f - kKnee) * std::tanh((y + kKnee) / (1.0f - kKnee));
  return y;
}

void Mixer::emitSolo(FrameSource& src, float* out, std::uint64_t frames,
                     float gain,
                     std::atomic<std::uint64_t>& underrun) noexcept {
  const std::uint64_t got = src.readFrames(out, frames);
  currentPos_.fetch_add(got, std::memory_order_relaxed);
  if (got < frames && !src.exhausted())
    underrun.fetch_add(frames - got, std::memory_order_relaxed);
  for (std::uint64_t i = 0; i < frames * kChannels; ++i)
    out[i] = softLimit(out[i] * gain);
}

void Mixer::render(float* out, std::uint64_t frames) noexcept {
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
        const bool wasFading =
            phase_.load(std::memory_order_acquire) == Phase::Crossfading;
        phase_.store(Phase::After, std::memory_order_release);
        if (wasFading)
          crossfadeCompleted_.fetch_add(1, std::memory_order_release);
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
      const bool atStart = fadeArmed_ && rendered >= plan_.startFrame;
      if (atStart && nextReady() && (next_.available() > 0 || next_.exhausted())) {
        if (next_.available() == 0 && next_.exhausted()) {
          // Next track is empty: nothing to fade into.
          fadeArmed_ = false;
        } else {
          { phase_.store(Phase::Crossfading, std::memory_order_release); crossfadeStarted_.fetch_add(1, std::memory_order_release); }
          continue;
        }
      }
      std::uint64_t segment = chunk;
      if (fadeArmed_ && rendered < plan_.startFrame)
        segment = std::min(segment, plan_.startFrame - rendered);
      // Peek: if current is exhausted, EOF handling below starts the
      // fade immediately instead of emitting planned silence.
      const std::uint64_t got = current_.readFrames(scratchA_.data(), segment);
      currentPos_.fetch_add(got, std::memory_order_relaxed);
      for (std::uint64_t i = 0; i < segment * kChannels; ++i)
        dst[i] = softLimit(scratchA_[i]);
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
              plan_.startFrame = rendered + got;
              { phase_.store(Phase::Crossfading, std::memory_order_release); crossfadeStarted_.fetch_add(1, std::memory_order_release); }
            }
            if (got == 0 && !fadeArmed_) {
              // Current done, no fade (next died earlier): finish.
              phase_.store(Phase::After, std::memory_order_release);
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
          plan_.startFrame = outputFrames_.load(std::memory_order_relaxed);
          break;
        }
        // Transient underrun: silence gap, shift planned start so the
        // gap itself does not trigger the fade.
        underrunCurrent_.fetch_add(segment - got, std::memory_order_relaxed);
        plan_.startFrame += (segment - got);
      }
      outputFrames_.fetch_add(segment, std::memory_order_relaxed);
      doneFrames += segment;
    } else if (phase == Phase::Crossfading) {
      if (fadePos_ >= plan_.fadeFrames) {
        phase_.store(Phase::After, std::memory_order_release);
        crossfadeCompleted_.fetch_add(1, std::memory_order_release);
        continue;
      }
      if (current_.exhausted()) { // EOF mid-fade: no volume dip
        phase_.store(Phase::After, std::memory_order_release);
        crossfadeCompleted_.fetch_add(1, std::memory_order_release);
        continue;
      }
      if (next_.exhausted() && next_.available() == 0) {
        fadeArmed_ = false; // next died: current continues solo
        phase_.store(Phase::Before, std::memory_order_release);
        continue;
      }
      std::uint64_t segment =
          std::min(chunk, plan_.fadeFrames - fadePos_);
      // Do not advance the fade clock over frames next cannot supply
      // (unless next is exhausted, handled above / by availability).
      if (!next_.exhausted())
        segment = std::min(segment, next_.available());
      if (segment == 0) {
        // Next underrun mid-fade: hold position, current solo at its
        // current fade gain.
        float gA, gB;
        const double t = plan_.fadeFrames <= 1
                             ? 1.0
                             : static_cast<double>(fadePos_) /
                                   static_cast<double>(plan_.fadeFrames - 1);
        gains(t, gA, gB);
        underrunNext_.fetch_add(chunk, std::memory_order_relaxed);
        emitSolo(current_, dst, chunk, gA, underrunCurrent_);
        outputFrames_.fetch_add(chunk, std::memory_order_relaxed);
        doneFrames += chunk;
        continue;
      }
      const std::uint64_t gotA = current_.readFrames(scratchA_.data(), segment);
      const std::uint64_t gotB = next_.readFrames(scratchB_.data(), segment);
      currentPos_.fetch_add(gotA, std::memory_order_relaxed);
      nextPos_.fetch_add(gotB, std::memory_order_relaxed);
      if (gotA < segment && !current_.exhausted())
        underrunCurrent_.fetch_add(segment - gotA, std::memory_order_relaxed);
      if (gotB < segment && !next_.exhausted())
        underrunNext_.fetch_add(segment - gotB, std::memory_order_relaxed);
      const std::uint64_t denom =
          plan_.fadeFrames <= 1 ? 1 : plan_.fadeFrames - 1;
      for (std::uint64_t i = 0; i < segment; ++i) {
        const double t = plan_.fadeFrames <= 1
                             ? 1.0
                             : static_cast<double>(fadePos_ + i) /
                                   static_cast<double>(denom);
        float gA, gB;
        gains(t, gA, gB);
        for (std::uint32_t ch = 0; ch < kChannels; ++ch) {
          const float mixed = scratchA_[i * kChannels + ch] * gA +
                              scratchB_[i * kChannels + ch] * gB;
          dst[i * kChannels + ch] = softLimit(mixed);
        }
      }
      fadePos_ += segment;
      outputFrames_.fetch_add(segment, std::memory_order_relaxed);
      doneFrames += segment;
      if (fadePos_ >= plan_.fadeFrames) {
        phase_.store(Phase::After, std::memory_order_release);
        crossfadeCompleted_.fetch_add(1, std::memory_order_release);
      }
    } else { // Phase::After
      const std::uint64_t got = next_.readFrames(dst, chunk);
      nextPos_.fetch_add(got, std::memory_order_relaxed);
      for (std::uint64_t i = 0; i < chunk * kChannels; ++i)
        dst[i] = softLimit(dst[i]);
      if (got < chunk) {
        if (next_.exhausted()) {
          std::memset(dst + got * kChannels, 0,
                      static_cast<std::size_t>(chunk - got) * kChannels *
                          sizeof(float));
          outputFrames_.fetch_add(got, std::memory_order_relaxed);
          done_.store(true, std::memory_order_release);
          break;
        }
        underrunNext_.fetch_add(chunk - got, std::memory_order_relaxed);
      }
      outputFrames_.fetch_add(chunk, std::memory_order_relaxed);
      doneFrames += chunk;
    }
  }
}

} // namespace loma
