#pragma once
// AutoMix extension point (NOT implemented): a future TransitionEngine
// analyses both tracks and returns a TransitionPlan the Mixer executes
// without being rewritten. Analysis (BPM/beats/silence/energy/loudness/
// key) runs off the audio thread; only the plan crosses into Mixer.
#include <cstdint>
#include <optional>
#include <vector>

#include "AudioTypes.hpp"

namespace loma {

struct TrackFeatures {
  std::optional<double> bpm;
  std::optional<double> musicalKey;      // pitch class / Camelot, TBD
  std::optional<double> integratedLufs;
  std::optional<double> energy;          // 0..1
  std::vector<double> beatTimesSeconds;  // empty until analysed
  std::optional<double> silenceStartSeconds; // trailing silence onset
};

struct TransitionPlan {
  CrossfadePlan crossfade;
  double timeStretchRatio = 1.0; // beat matching, future
  bool beatAligned = false;
};

class ITransitionEngine {
 public:
  virtual ~ITransitionEngine() = default;
  virtual TransitionPlan plan(const TrackFeatures& current,
                              const TrackFeatures& next,
                              double durationSeconds,
                              double requestedFadeSeconds) = 0;
};

// Default: plain equal-power crossfade, today's behaviour.
class SimpleTransitionEngine final : public ITransitionEngine {
 public:
  TransitionPlan plan(const TrackFeatures&, const TrackFeatures&,
                      double durationSeconds,
                      double requestedFadeSeconds) override {
    TransitionPlan out;
    if (auto p = planCrossfade(durationSeconds, requestedFadeSeconds,
                               kSampleRate)) {
      out.crossfade = *p;
    }
    return out;
  }
};

} // namespace loma
