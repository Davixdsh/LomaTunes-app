#pragma once
// Transition planning: Off (switch at real EOF) and plain
// equal-power Crossfade ending at the current track's end.
// The planner is a pure function of the request: no analysis,
// no I/O, no threads; the Mixer executes the resulting plan.
#include <cstdint>

#include "AudioTypes.hpp"

namespace loma {

enum class TransitionMode { Off, Crossfade };

// What the plan actually does.
enum class TransitionKind { Off, Crossfade };

enum class FallbackReason {
  None = 0,
  DurationUnknown, // no metadata duration: EOF switch only
};

struct TransitionPlan {
  // crossfade.startFrame is relative to the planning origin: the
  // current track position in the request (0 = "now"). Callers
  // that hand the plan to a running Mixer offset it by the mixer's
  // outputFrames() at adoption time.
  CrossfadePlan crossfade;
  TransitionMode requestedMode = TransitionMode::Off;
  TransitionKind kind = TransitionKind::Off;
  FallbackReason fallbackReason = FallbackReason::None;

  double fadeSeconds = 0.0;
  double startInSeconds = 0.0; // from the planning origin
  double exitSeconds = 0.0;    // absolute, current track: fade end target
  double entrySeconds = 0.0;   // absolute, next track: first heard frame
};

struct TransitionRequest {
  TransitionMode mode = TransitionMode::Off;
  bool hasNext = false;
  double currentPositionSeconds = 0.0; // absolute, planning origin
  double currentDurationSeconds = 0.0; // metadata, 0 = unknown
  double nextStartSeconds = 0.0;       // next deck's first frame
  double crossfadeSeconds = kDefaultCrossfadeSeconds;
};

class ITransitionEngine {
 public:
  virtual ~ITransitionEngine() = default;
  virtual TransitionPlan plan(const TransitionRequest& request) = 0;
};

// Plain equal-power crossfade at the end of the current track.
class SimpleTransitionEngine final : public ITransitionEngine {
 public:
  TransitionPlan plan(const TransitionRequest& request) override;
};

// Dispatch on request.mode (Off/Crossfade).
TransitionPlan planTransition(const TransitionRequest& request);

const char* toString(TransitionMode mode);
const char* toString(TransitionKind kind);
const char* toString(FallbackReason reason);

} // namespace loma
