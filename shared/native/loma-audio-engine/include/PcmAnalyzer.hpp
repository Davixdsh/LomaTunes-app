#pragma once
// PcmAnalyzer: incremental track analysis fed with decoded PCM.
//
// Threading: feed() is called from exactly one thread (the deck's
// decoder thread, via DecoderConfig::pcmTap) and never from the
// realtime audio callback. snapshot() may be called from any other
// thread; it copies the hop series under a mutex and runs the
// BPM/beat estimation on the copy, so feed() only ever holds the
// mutex for one hop append.
//
// Method (deliberately small, no external DSP dependency):
//   - 1024-point FFT, 512-frame hop (10.67 ms at 48 kHz), mono
//     mixdown, Hann window; onset envelope = normalized spectral
//     flux (positive magnitude increases only).
//   - Tempo: autocorrelation of the onset envelope over 40..200
//     BPM with a mild log-tempo prior centred on 120 BPM and
//     parabolic peak interpolation. Confidence is the normalized
//     autocorrelation at the chosen lag, gated by onset strength
//     and analysed duration -- steady tones and silence report no
//     BPM instead of a confident invention.
//   - Beats: steady grid at the estimated period; phase chosen to
//     maximize onset strength on the grid. Bars/phrases assume
//     4/4 (4 and 16 beats); the downbeat is the strongest accent
//     class mod 4, with phraseConfidence reporting the contrast.
//   - Loudness: gated RMS in dBFS over active hops (>-50 dBFS),
//     approximate -- no K-weighting, not certified LUFS. Energy
//     is a 0..1 mapping of loudness; head/tail energy use the
//     first/last analysed seconds.
//   - Silence: hops at or below -50 dBFS RMS. Leading silence end
//     is the first active hop; trailing silence is reported only
//     for a complete (EOF) analysis, by snapshot(complete=true).
//
// Memory is bounded: the hop series is capped (kMaxHops, ~3.1 h);
// past the cap, loudness/peak/silence keep accumulating but the
// onset series stops growing (BPM then describes the capped part).
#include <cstdint>
#include <mutex>
#include <vector>

#include "TransitionEngine.hpp"

namespace loma {

class PcmAnalyzer {
 public:
  static constexpr std::uint32_t kHopFrames = 512;
  static constexpr std::uint32_t kWindowFrames = 1024;
  static constexpr std::size_t kMaxHops = 1u << 20;
  static constexpr double kSilenceThresholdDb = -50.0;

  // baseOffsetSeconds: absolute track time of the first fed frame
  // (the deck's startSeconds), so feature times are absolute.
  explicit PcmAnalyzer(double baseOffsetSeconds = 0.0)
      : baseOffsetSeconds_(baseOffsetSeconds) {}

  PcmAnalyzer(const PcmAnalyzer&) = delete;
  PcmAnalyzer& operator=(const PcmAnalyzer&) = delete;

  // Decoder thread only. Interleaved stereo f32 at kSampleRate,
  // contiguous with previously fed frames. Non-finite samples are
  // treated as silence so a corrupt decode cannot poison features.
  void feed(const float* interleaved, std::uint64_t frames);

  // Any thread. complete=true once the decoder hit EOF.
  TrackFeatures snapshot(bool complete) const;

  std::uint64_t fedFrames() const;
  double analyzedToSeconds() const;

 private:
  void processHop(); // feed thread; hopMono_ full

  const double baseOffsetSeconds_;

  // Feed-thread-only DSP state.
  float window_[kWindowFrames] = {}; // last 1024 mono samples
  float hopMono_[kHopFrames] = {};
  std::uint32_t hopFill_ = 0;
  double hopPowerSum_ = 0.0; // sum of (L^2+R^2)/2 over the hop
  double hopMidPowerSum_ = 0.0;  // ((L+R)/2)^2, vocal centeredness
  double hopSidePowerSum_ = 0.0; // ((L-R)/2)^2
  float hopPeak_ = 0.0f;
  float prevMag_[kWindowFrames / 2] = {};
  bool havePrevMag_ = false;

  mutable std::mutex mutex_;
  // Guarded by mutex_ (appended by feed, copied by snapshot).
  std::vector<float> onset_;    // per hop, normalized spectral flux
  std::vector<float> hopRmsDb_; // per hop, stereo-power RMS dBFS
  std::vector<float> hopVocal_; // per hop, vocal-activity proxy 0..1
  std::uint64_t fedFrames_ = 0;
  double gatedPowerSum_ = 0.0;  // active hops only
  std::uint64_t gatedFrames_ = 0;
  float peak_ = 0.0f;
};

} // namespace loma
