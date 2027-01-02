#include "TransitionEngine.hpp"

#include <algorithm>
#include <cmath>

namespace loma {
namespace {

constexpr std::uint64_t kNeverFrame = UINT64_MAX / 4;

double finiteOr(double v, double fallback) {
  return std::isfinite(v) ? v : fallback;
}

std::uint64_t secondsToFramesClamped(double seconds) {
  if (!(seconds > 0.0)) return 0;
  auto frames = secondsToFrames(seconds, kSampleRate);
  return frames.value_or(kNeverFrame);
}

TransitionPlan basePlan(const TransitionRequest& req) {
  TransitionPlan plan;
  plan.requestedMode = req.mode;
  plan.entrySeconds =
      std::clamp(finiteOr(req.nextStartSeconds, 0.0), 0.0, 86400.0);
  return plan;
}

TransitionPlan offPlan(const TransitionRequest& req) {
  TransitionPlan plan = basePlan(req);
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

TransitionPlan SimpleTransitionEngine::plan(
    const TransitionRequest& req) {
  if (req.mode == TransitionMode::Off || !req.hasNext)
    return offPlan(req);
  TransitionPlan plan = basePlan(req);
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

TransitionPlan planTransition(const TransitionRequest& req) {
  return SimpleTransitionEngine{}.plan(req);
}

const char* toString(TransitionMode mode) {
  switch (mode) {
    case TransitionMode::Off: return "off";
    case TransitionMode::Crossfade: return "crossfade";
  }
  return "unknown";
}
const char* toString(TransitionKind kind) {
  switch (kind) {
    case TransitionKind::Off: return "off";
    case TransitionKind::Crossfade: return "crossfade";
  }
  return "unknown";
}
const char* toString(FallbackReason reason) {
  switch (reason) {
    case FallbackReason::None: return "none";
    case FallbackReason::DurationUnknown: return "duration-unknown";
  }
  return "unknown";
}

} // namespace loma
