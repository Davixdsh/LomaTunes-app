#pragma once
// LomaAutoMixEngine: AutoMix-only analysis/planning/processing.
// Crossfade and Off never enter this code path (planTransition
// dispatches them to SimpleTransitionEngine, unchanged).
//
// Architecture:
//   TrackAnalysis   -- TrackFeatures + per-second vocal/energy
//                      curves from PcmAnalyzer (decoder thread).
//                      Beat This! was evaluated as the neural
//                      beat/downbeat candidate (MIT code/weights)
//                      but needs an ONNX Runtime dependency and a
//                      multi-MB model bundle on both platforms;
//                      v1 keeps the DSP analyzer and exposes the
//                      same TrackAnalysis contract so a neural
//                      analyzer can replace it without replanning.
//   TransitionPlanner -- scores candidate (exit, entry, duration)
//                      triples: vocal-overlap integral, tempo
//                      compatibility, energy step, phrase/bar
//                      alignment. Chooses the best, never merely
//                      the longest.
//   AutoMixProcessor -- Signalsmith Stretch (MIT, vendored,
//                      pinned) pitch-preserving time-stretch of
//                      the incoming deck, rate ramped in/out,
//                      only during an AutoMix fade and a short
//                      return ramp after promotion. Unity rate
//                      bypasses processing entirely.
//   Executor        -- the existing Mixer; no second player,
//                      no second output.
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "TransitionEngine.hpp"

namespace loma::automix {

inline constexpr int kAnalyzerVersion = 2;
// Conservative stretch limit: beyond this, quality risk beats
// sync benefit and the planner falls back to a short overlap.
inline constexpr double kMaxStretchDeviation = 0.04;
inline constexpr double kMinStretchDeviation = 0.003;

// Vocal-overlap integral (seconds of both-sides vocal activity)
// for a fade of `fadeSeconds` ending at `exitSeconds` on the
// current track and starting at `entrySeconds` on the next.
// Uses per-second curves when present, head/tail proxies else.
double vocalOverlap(const TrackFeatures& current,
                    const TrackFeatures& next, double exitSeconds,
                    double fadeSeconds, double entrySeconds);

// Playback rate for the incoming deck to match the outgoing
// tempo (half/double folded), or 1.0 when unknown/out of the
// conservative stretch range.
double stretchRateFor(const TrackFeatures& current,
                      const TrackFeatures& next);

class TransitionPlanner {
 public:
  TransitionPlan plan(const TransitionRequest& request,
                      const TrackFeatures& current,
                      const TrackFeatures& next) const;
};

// Bounded LRU cache of track analyses, keyed by stable track id
// + analyzer version (never signed URLs). In-memory v1: the
// public API has no storage path yet; capacity-bounded so it
// cannot grow without limit.
class AnalysisCache {
 public:
  explicit AnalysisCache(std::size_t capacity = 128)
      : capacity_(capacity) {}
  // Returns cached features when they cover at least as much
  // audio as `fresh`; otherwise stores fresh and returns it.
  TrackFeatures reconcile(const std::string& trackId,
                          const TrackFeatures& fresh);
  std::size_t size() const;

 private:
  const std::size_t capacity_;
  mutable std::mutex mutex_;
  std::vector<std::string> order_; // LRU, front = oldest
  std::unordered_map<std::string, TrackFeatures> entries_;
};

// Pitch-preserving time-stretch for the incoming deck.
// Not realtime-callback-safe to construct/configure (allocates);
// process() itself uses only preallocated buffers. The Mixer
// constructs it on the control thread (constructor, AutoMix
// plans only -- Crossfade/Off never allocate it) and only calls
// process() during an AutoMix fade with rate != 1 plus the
// return ramp; the primed tail is drained via flush() before
// direct reading resumes, so no audio is skipped.
class AutoMixProcessor {
 public:
  AutoMixProcessor();
  ~AutoMixProcessor();
  AutoMixProcessor(const AutoMixProcessor&) = delete;
  AutoMixProcessor& operator=(const AutoMixProcessor&) = delete;

  int inputLatencyFrames() const;
  int outputLatencyFrames() const;
  int primeFrames(double rate) const;
  // Prime with primeFrames(rate) frames from the entry point;
  // first process() output is aligned to the entry sample.
  void prime(const float* interleaved, std::uint64_t frames,
             double rate);
  // Produce exactly `outFrames` interleaved frames consuming
  // approximately outFrames*rate input frames (caller supplies
  // `inFrames` actually read and tracks the fractional
  // remainder). Blocks are capped at 16384 frames.
  void process(const float* inInterleaved, std::uint64_t inFrames,
               float* outInterleaved, std::uint64_t outFrames);
  // Terminal: emits the primed tail and resets the processor.
  // Call ONCE with the full tail length; per-block calls emit
  // one block then silence.
  void flush(float* outInterleaved, std::uint64_t outFrames,
             double rate);
  void reset();

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

} // namespace loma::automix
