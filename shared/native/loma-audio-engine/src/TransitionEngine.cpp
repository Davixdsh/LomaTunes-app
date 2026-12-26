#include "TransitionEngine.hpp"
#include "LomaAutoMixEngine.hpp"

#include <algorithm>
#include <cmath>

namespace loma {
namespace {

constexpr std::uint64_t kNeverFrame = UINT64_MAX / 4;
constexpr double kMaxAutoMixSeconds = 30.0;
constexpr double kMinMusicalFadeSeconds = 1.0;

double finiteOr(double v, double fallback) {
  return std::isfinite(v) ? v : fallback;
}

std::uint64_t secondsToFramesClamped(double seconds) {
  if (!(seconds > 0.0)) return 0;
  auto frames = secondsToFrames(seconds, kSampleRate);
  return frames.value_or(kNeverFrame);
}

// Fold a tempo ratio by octaves into [1/sqrt(2), sqrt(2)]: a
// 140 BPM track beat-aligns with a 70 BPM track at double time.
double foldTempoRatio(double ratio) {
  if (!std::isfinite(ratio) || ratio <= 0.0) return 1.0;
  while (ratio > 1.4142135623730951) ratio /= 2.0;
  while (ratio < 0.7071067811865476) ratio *= 2.0;
  return ratio;
}


TransitionPlan basePlan(const TransitionRequest& req,
                        const TrackFeatures& current,
                        const TrackFeatures& next) {
  TransitionPlan plan;
  plan.requestedMode = req.mode;
  const float gain = std::isfinite(req.currentDeckGainLinear) &&
                             req.currentDeckGainLinear > 0.0f
                         ? req.currentDeckGainLinear
                         : 1.0f;
  plan.currentGainLinear = gain;
  plan.nextGainLinear = gain; // level continuity unless compensated
  plan.entrySeconds =
      std::clamp(finiteOr(req.nextStartSeconds, 0.0), 0.0, 86400.0);
  auto finiteOpt = [](std::optional<double> v) {
    return v && std::isfinite(*v) ? v : std::nullopt;
  };
  auto finiteOr0 = [](double v) { return std::isfinite(v) ? v : 0.0; };
  plan.currentBpm = finiteOpt(current.bpm);
  plan.nextBpm = finiteOpt(next.bpm);
  plan.currentBpmConfidence =
      std::clamp(finiteOr0(current.bpmConfidence), 0.0, 1.0);
  plan.nextBpmConfidence =
      std::clamp(finiteOr0(next.bpmConfidence), 0.0, 1.0);
  plan.currentLoudnessDb = finiteOpt(current.loudnessDb);
  plan.nextLoudnessDb = finiteOpt(next.loudnessDb);
  plan.currentTailVocalActivity =
      std::clamp(finiteOr0(current.tailVocalActivity), 0.0, 2.0);
  plan.nextHeadVocalActivity =
      std::clamp(finiteOr0(next.headVocalActivity), 0.0, 2.0);
  if (plan.currentBpm && plan.nextBpm && *plan.currentBpm > 0.0 &&
      *plan.nextBpm > 0.0)
    plan.tempoRatio = foldTempoRatio(*plan.nextBpm / *plan.currentBpm);
  plan.timeStretchRatio = 1.0; // never stretched, see header
  return plan;
}

TransitionPlan offPlan(const TransitionRequest& req,
                       const TrackFeatures& current,
                       const TrackFeatures& next) {
  TransitionPlan plan = basePlan(req, current, next);
  plan.kind = TransitionKind::Off;
  plan.crossfade = CrossfadePlan{kNeverFrame, 0, kNeverFrame};
  plan.exitSeconds = finiteOr(req.currentDurationSeconds, 0.0);
  return plan;
}

void setTiming(TransitionPlan& plan, const TransitionRequest& req,
               double startAbsolute, double fadeSeconds) {
  const double position = finiteOr(req.currentPositionSeconds, 0.0);
  plan.fadeSeconds = std::max(0.0, fadeSeconds);
  plan.startInSeconds = std::max(0.0, startAbsolute - position);
  plan.exitSeconds = startAbsolute + plan.fadeSeconds;
  plan.crossfade.startFrame = secondsToFramesClamped(plan.startInSeconds);
  plan.crossfade.fadeFrames = secondsToFramesClamped(plan.fadeSeconds);
  const double remaining =
      finiteOr(req.currentDurationSeconds, 0.0) - position;
  plan.crossfade.durationFrames = secondsToFramesClamped(remaining);
}

} // namespace

TransitionPlan SimpleTransitionEngine::plan(const TransitionRequest& req,
                                            const TrackFeatures& current,
                                            const TrackFeatures& next) {
  if (req.mode == TransitionMode::Off || !req.hasNext)
    return offPlan(req, current, next);
  TransitionPlan plan = basePlan(req, current, next);
  plan.kind = TransitionKind::Crossfade;
  const double position = finiteOr(req.currentPositionSeconds, 0.0);
  const double duration = finiteOr(req.currentDurationSeconds, 0.0);
  if (duration <= 0.0) {
    // Unknown duration: no scheduled fade; the Mixer switches
    // decks at real EOF.
    plan.fallbackReason = FallbackReason::DurationUnknown;
    plan.crossfade = CrossfadePlan{kNeverFrame, 0, kNeverFrame};
    return plan;
  }
  const double remaining = std::max(0.0, duration - position);
  const double fade = std::clamp(finiteOr(req.crossfadeSeconds, 0.0), 0.0,
                                 remaining);
  setTiming(plan, req, duration - fade, fade);
  return plan;
}

TransitionPlan AutoMixTransitionEngine::plan(const TransitionRequest& req,
                                             const TrackFeatures& current,
                                             const TrackFeatures& next) {
  // Replaced by LomaAutoMixEngine (candidate-scoring planner +
  // Signalsmith stretch). Crossfade/Off above are untouched.
  return automix::TransitionPlanner{}.plan(req, current, next);
}

TransitionPlan planTransition(const TransitionRequest& req,
                              const TrackFeatures& current,
                              const TrackFeatures& next) {
  if (req.mode == TransitionMode::AutoMix)
    return AutoMixTransitionEngine{}.plan(req, current, next);
  return SimpleTransitionEngine{}.plan(req, current, next);
}

const char* toString(TransitionMode mode) {
  switch (mode) {
    case TransitionMode::Off: return "off";
    case TransitionMode::Crossfade: return "crossfade";
    case TransitionMode::AutoMix: return "automix";
  }
  return "unknown";
}
const char* toString(TransitionKind kind) {
  switch (kind) {
    case TransitionKind::Off: return "off";
    case TransitionKind::Crossfade: return "crossfade";
    case TransitionKind::AutoMix: return "automix";
    case TransitionKind::AutoMixFallback: return "automix-fallback";
  }
  return "unknown";
}
const char* toString(FallbackReason reason) {
  switch (reason) {
    case FallbackReason::None: return "none";
    case FallbackReason::AnalysisUnavailable: return "analysis-unavailable";
    case FallbackReason::LowBeatConfidence: return "low-beat-confidence";
    case FallbackReason::TempoMismatch: return "tempo-mismatch";
    case FallbackReason::InsufficientRemaining:
      return "insufficient-remaining";
    case FallbackReason::DurationUnknown: return "duration-unknown";
    case FallbackReason::TrackTooShort: return "track-too-short";
  }
  return "unknown";
}

} // namespace loma
