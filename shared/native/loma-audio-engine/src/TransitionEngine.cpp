#include "TransitionEngine.hpp"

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
  while (ratio > 1.4142135623730951) ratio /= 2.0;
  while (ratio < 0.7071067811865476) ratio *= 2.0;
  return ratio;
}

// Latest point of the grid {origin + k*step} at or before t.
// Grids are extrapolated beyond the analysed range: the outgoing
// track's tail is usually not decoded yet when planning starts.
double latestGridPoint(double origin, double step, double t) {
  const double k = std::floor((t - origin) / step + 1e-9);
  return origin + k * step;
}
double earliestGridPoint(double origin, double step, double t) {
  const double k = std::ceil((t - origin) / step - 1e-9);
  return origin + k * step;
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
  plan.entrySeconds = finiteOr(req.nextStartSeconds, 0.0);
  plan.currentBpm = current.bpm;
  plan.nextBpm = next.bpm;
  plan.currentBpmConfidence = current.bpmConfidence;
  plan.nextBpmConfidence = next.bpmConfidence;
  plan.currentLoudnessDb = current.loudnessDb;
  plan.nextLoudnessDb = next.loudnessDb;
  plan.currentTailVocalActivity = current.tailVocalActivity;
  plan.nextHeadVocalActivity = next.headVocalActivity;
  if (current.bpm && next.bpm && *current.bpm > 0.0)
    plan.tempoRatio = foldTempoRatio(*next.bpm / *current.bpm);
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
  if (req.mode == TransitionMode::Off || !req.hasNext)
    return offPlan(req, current, next);
  TransitionPlan plan = basePlan(req, current, next);
  const double position = finiteOr(req.currentPositionSeconds, 0.0);
  const double duration = finiteOr(req.currentDurationSeconds, 0.0);
  const double requestedMax =
      std::clamp(finiteOr(req.automixSeconds, 0.0), 0.0,
                 kMaxAutoMixSeconds);
  // automixSeconds is a MAXIMUM, not a target: the old planner
  // always spent it all, laying up to 12 s of sung line over
  // sung line (Davi: worse than plain Crossfade). Cap the
  // overlap by vocal-activity risk on both sides; long fades
  // are reserved for low-vocal intro/outro regions. Unknown
  // analysis is conservative too, never the full maximum.
  double vocalCap = requestedMax;
  if (!current.analyzed || !next.analyzed) {
    vocalCap = std::min(vocalCap, 6.0);
  } else {
    const double tail = std::clamp(current.tailVocalActivity, 0.0, 1.0);
    const double head = std::clamp(next.headVocalActivity, 0.0, 1.0);
    const double risk = tail * head;
    if (risk >= 0.20) vocalCap = std::min(vocalCap, 3.0);
    else if (risk >= 0.06) vocalCap = std::min(vocalCap, 4.0);
    else if (risk >= 0.12) vocalCap = std::min(vocalCap, 6.0);
    else if (std::max(tail, head) >= 0.75 &&
             std::min(tail, head) >= 0.40)
      vocalCap = std::min(vocalCap, 4.0);
    // Tempo mismatch without time-stretch (none is faked):
    // beats drift during a long overlap, so cap it. A limited
    // pitch-preserving stretch (WSOLA/Signalsmith-class) is
    // future work; until then alignment + short overlap is the
    // honest beatmatch.
    if (plan.tempoRatio > 0.0) {
      const double mismatch = std::fabs(plan.tempoRatio - 1.0);
      if (mismatch > 0.08) vocalCap = std::min(vocalCap, 4.0);
      else if (mismatch > 0.04) vocalCap = std::min(vocalCap, 6.0);
    }
    // Big energy step across the join: shorter, phrase-aligned
    // overlap reads as intentional; a long one smears both.
    if (std::fabs(current.tailEnergy - next.headEnergy) > 0.45)
      vocalCap = std::min(vocalCap, 6.0);
  }
  const double requested = vocalCap;
  if (requested >= 1.5) plan.bassSwapStrength = 0.85;

  // ---- entry point: trim leading silence (capped), snap to the
  // first beat only when it is essentially at the silence end, so
  // pickup/intro music is never cut to reach a grid point.
  double entry = plan.entrySeconds;
  if (next.leadingSilenceEndSeconds &&
      *next.leadingSilenceEndSeconds > entry) {
    entry += std::min(*next.leadingSilenceEndSeconds - entry,
                      kAutoMixMaxEntrySkipSeconds);
  }
  if (next.bpm && *next.bpm > 0.0 && !next.beatTimesSeconds.empty()) {
    const double beatPeriod = 60.0 / *next.bpm;
    const double beat = earliestGridPoint(next.beatTimesSeconds.front(),
                                          beatPeriod, entry);
    if (beat - entry <= 0.25 * beatPeriod &&
        beat - plan.entrySeconds <= kAutoMixMaxEntrySkipSeconds)
      entry = beat;
  }
  plan.entrySeconds = entry;
  plan.nextEntrySkipFrames =
      secondsToFramesClamped(entry - finiteOr(req.nextStartSeconds, 0.0));

  // ---- loudness compensation: match the incoming deck to the
  // outgoing one, limited to +/-kAutoMixMaxCompensationDb, never
  // boosting the incoming peak past -0.3 dBFS, and with the
  // absolute deck gain clamped so compensation cannot drift
  // without bound across many transitions.
  if (current.loudnessDb && next.loudnessDb) {
    double compDb = std::clamp(*current.loudnessDb - *next.loudnessDb,
                               -kAutoMixMaxCompensationDb,
                               kAutoMixMaxCompensationDb);
    if (compDb > 0.0 && next.peakDb)
      compDb = std::min(compDb, std::max(0.0, -0.3 - *next.peakDb));
    const double wanted =
        plan.currentGainLinear * std::pow(10.0, compDb / 20.0);
    plan.nextGainLinear =
        static_cast<float>(std::clamp(wanted, 0.25, 2.0));
    plan.loudnessCompDb =
        20.0 * std::log10(plan.nextGainLinear / plan.currentGainLinear);
  }

  if (duration <= 0.0) {
    // Entry trim and compensation still apply at the EOF switch;
    // only the scheduled fade is impossible.
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = FallbackReason::DurationUnknown;
    plan.crossfade = CrossfadePlan{kNeverFrame, 0, kNeverFrame};
    return plan;
  }

  // ---- exit point: end the fade by the trailing-silence onset
  // when the complete analysis proves it, else at the duration.
  double exit = duration;
  if (current.trailingSilenceStartSeconds &&
      *current.trailingSilenceStartSeconds < exit)
    exit = std::max(position, *current.trailingSilenceStartSeconds);
  const double available = std::max(0.0, exit - position);

  // A fade longer than the incoming track would run it dry
  // mid-fade; cap by what is left of the next track after entry.
  double nextCap = kMaxAutoMixSeconds;
  bool nextCapped = false;
  if (req.nextDurationSeconds > 0.0) {
    nextCap = std::max(0.0, req.nextDurationSeconds - entry);
    nextCapped = nextCap < requested;
  }

  if (requested <= 0.0) {
    plan.kind = TransitionKind::AutoMix;
    setTiming(plan, req, exit, 0.0);
    return plan;
  }
  if (available < kMinMusicalFadeSeconds) {
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = FallbackReason::InsufficientRemaining;
    const double fade = std::min({requested, available, nextCap});
    setTiming(plan, req, exit - fade, fade);
    return plan;
  }

  const bool currentConfident =
      current.bpm && current.bpmConfidence >= kAutoMixMinBeatConfidence &&
      !current.barTimesSeconds.empty();
  const bool nextConfident =
      next.bpm && next.bpmConfidence >= kAutoMixMinBeatConfidence &&
      !next.beatTimesSeconds.empty();
  const bool tempoOk = plan.tempoRatio > 0.0 &&
                       std::fabs(plan.tempoRatio - 1.0) <=
                           kAutoMixMaxTempoMismatch;

  if (!currentConfident) {
    // No trustworthy outgoing grid: plain timing to the (possibly
    // silence-trimmed) exit, compensation/entry trim still apply.
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = (!current.analyzed || !next.analyzed)
                              ? FallbackReason::AnalysisUnavailable
                              : FallbackReason::LowBeatConfidence;
    const double fade = std::min({requested, available, nextCap});
    setTiming(plan, req, exit - fade, fade);
    return plan;
  }

  // Bar-quantized fade on the outgoing grid. Full AutoMix also
  // needs a confident, tempo-matched incoming track; otherwise
  // this is a partial fallback and says why.
  const double beatPeriod = 60.0 / *current.bpm;
  const double barSeconds = 4.0 * beatPeriod;
  const double cap = std::min(available, nextCap);
  long bars = std::max(
      1L, static_cast<long>(std::floor(requested / barSeconds)));
  double fade = std::min(bars * barSeconds, requested);
  while (fade > cap && bars > 1) {
    --bars;
    fade = bars * barSeconds;
  }
  if (fade > cap) {
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = nextCapped && nextCap < available
                              ? FallbackReason::TrackTooShort
                              : FallbackReason::InsufficientRemaining;
    fade = cap;
    setTiming(plan, req, exit - fade, fade);
    return plan;
  }

  const double idealStart = exit - fade;
  double start = latestGridPoint(current.barTimesSeconds.front(),
                                 barSeconds, idealStart);
  plan.barAligned = true;
  if (!current.phraseTimesSeconds.empty() &&
      current.phraseConfidence >= 0.25) {
    const double phrase = latestGridPoint(
        current.phraseTimesSeconds.front(), 16.0 * beatPeriod, idealStart);
    // Prefer a phrase boundary only when it costs less than one
    // extra bar of the outgoing track.
    if (phrase >= idealStart - barSeconds && phrase >= position) {
      start = phrase;
      plan.phraseAligned = true;
    }
  }
  if (start < position + 0.1) {
    // The aligned start is already past (late prepareNext / seek):
    // take the next bar and shorten the fade to whole bars.
    start = earliestGridPoint(current.barTimesSeconds.front(), barSeconds,
                              position + 0.1);
    plan.phraseAligned = false;
    const long fitBars =
        static_cast<long>(std::floor((exit - start) / barSeconds));
    if (fitBars < 1) {
      plan.kind = TransitionKind::AutoMixFallback;
      plan.fallbackReason = FallbackReason::InsufficientRemaining;
      plan.barAligned = false;
      const double shortFade = std::min({requested, available, nextCap});
      setTiming(plan, req, exit - shortFade, shortFade);
      return plan;
    }
    fade = std::min(fitBars * barSeconds, requested);
  }

  if (nextConfident && tempoOk) {
    plan.kind = TransitionKind::AutoMix;
    // Beat alignment additionally requires the entry point to
    // land on the incoming beat grid.
    const double nextBeatPeriod = 60.0 / *next.bpm;
    const double nearestBeat = latestGridPoint(
        next.beatTimesSeconds.front(), nextBeatPeriod,
        entry + 0.5 * nextBeatPeriod);
    plan.beatAligned =
        std::fabs(nearestBeat - entry) <= 0.15 * nextBeatPeriod;
  } else {
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = !next.analyzed
                              ? FallbackReason::AnalysisUnavailable
                              : !nextConfident
                                    ? FallbackReason::LowBeatConfidence
                                    : FallbackReason::TempoMismatch;
  }
  setTiming(plan, req, start, fade);
  return plan;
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
