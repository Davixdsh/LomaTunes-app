#include "LomaAutoMixEngine.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>

#include "signalsmith-stretch/signalsmith-stretch.h"

namespace loma::automix {
namespace {
constexpr std::uint64_t kNeverFrame = UINT64_MAX / 4;
constexpr double kMaxAutoMixSeconds = 30.0;

double finiteOr(double v, double fallback) {
  return std::isfinite(v) ? v : fallback;
}
std::uint64_t secondsToFramesClamped(double seconds) {
  if (!(seconds > 0.0)) return 0;
  return secondsToFrames(seconds, kSampleRate).value_or(kNeverFrame);
}
double foldTempoRatio(double ratio) {
  if (!std::isfinite(ratio) || ratio <= 0.0) return 1.0;
  while (ratio > 1.4142135623730951) ratio /= 2.0;
  while (ratio < 0.7071067811865476) ratio *= 2.0;
  return ratio;
}
// Planner contract: features may come from cache/hand-built
// sources, so non-finite values must never hang the control
// thread or poison gains.
TrackFeatures sanitized(TrackFeatures f) {
  if (f.bpm && (!std::isfinite(*f.bpm) || *f.bpm < 20.0 ||
                *f.bpm > 400.0))
    f.bpm.reset();
  if (!std::isfinite(f.bpmConfidence)) f.bpmConfidence = 0.0;
  f.bpmConfidence = std::clamp(f.bpmConfidence, 0.0, 1.0);
  if (f.loudnessDb && !std::isfinite(*f.loudnessDb)) f.loudnessDb.reset();
  if (f.peakDb && !std::isfinite(*f.peakDb)) f.peakDb.reset();
  if (!std::isfinite(f.tailVocalActivity)) f.tailVocalActivity = 0.0;
  if (!std::isfinite(f.headVocalActivity)) f.headVocalActivity = 0.0;
  if (!std::isfinite(f.analyzedFromSeconds)) f.analyzedFromSeconds = 0.0;
  if (!std::isfinite(f.analyzedToSeconds)) f.analyzedToSeconds = 0.0;
  if (!std::isfinite(f.phraseConfidence)) f.phraseConfidence = 0.0;
  for (double* e : {&f.energy, &f.headEnergy, &f.tailEnergy})
    if (!std::isfinite(*e)) *e = 0.0;
  auto cleanTimes = [](std::vector<double>& v) {
    v.erase(std::remove_if(v.begin(), v.end(),
                           [](double x) {
                             return !std::isfinite(x) ||
                                    std::fabs(x) > 86400.0;
                           }),
            v.end());
  };
  cleanTimes(f.beatTimesSeconds);
  cleanTimes(f.barTimesSeconds);
  cleanTimes(f.phraseTimesSeconds);
  auto cleanCurve = [](std::vector<float>& v) {
    for (float& x : v)
      x = std::isfinite(x) ? std::clamp(x, -2.0f, 2.0f) : 0.0f;
  };
  f.tailVocalActivity = std::clamp(f.tailVocalActivity, 0.0, 2.0);
  f.headVocalActivity = std::clamp(f.headVocalActivity, 0.0, 2.0);
  f.phraseConfidence = std::clamp(f.phraseConfidence, 0.0, 1.0);
  for (double* e : {&f.energy, &f.headEnergy, &f.tailEnergy})
    *e = std::clamp(*e, 0.0, 2.0);
  cleanCurve(f.vocalCurvePerSecond);
  cleanCurve(f.energyCurvePerSecond);
  for (auto* opt : {&f.leadingSilenceEndSeconds,
                    &f.trailingSilenceStartSeconds, &f.firstOnsetSeconds})
    if (*opt && (!std::isfinite(**opt) || std::fabs(**opt) > 86400.0))
      opt->reset();
  return f;
}
double latestGridPoint(double origin, double step, double t) {
  return origin + std::floor((t - origin) / step + 1e-9) * step;
}
double earliestGridPoint(double origin, double step, double t) {
  return origin + std::ceil((t - origin) / step - 1e-9) * step;
}
float curveAt(const std::vector<float>& curve, double fromSeconds,
              double atSeconds, float fallback) {
  if (curve.empty() || !std::isfinite(fromSeconds) ||
      !std::isfinite(atSeconds))
    return std::isfinite(fallback) ? fallback : 0.0f;
  const double idx = atSeconds - fromSeconds;
  if (idx < 0.0) return curve.front();
  if (idx >= static_cast<double>(curve.size() - 1)) return curve.back();
  const std::size_t i = static_cast<std::size_t>(idx);
  const double frac = idx - static_cast<double>(i);
  return static_cast<float>(curve[i] * (1.0 - frac) + curve[i + 1] * frac);
}
} // namespace

double vocalOverlap(const TrackFeatures& current,
                    const TrackFeatures& next, double exitSeconds,
                    double fadeSeconds, double entrySeconds) {
  if (!std::isfinite(fadeSeconds) || fadeSeconds <= 0.0 ||
      !std::isfinite(exitSeconds) || !std::isfinite(entrySeconds))
    return 0.0;
  fadeSeconds = std::min(fadeSeconds, 3600.0);
  // Integrate both-sides vocal activity over the overlap in
  // 0.25 s steps, weighted by the equal-power audibility of the
  // quieter side (a voice at -20 dB under the other is not a
  // clash). Curves describe exact regions when available.
  double overlap = 0.0;
  const double step = 0.25;
  for (double t = step / 2; t < fadeSeconds; t += step) {
    const double frac = t / fadeSeconds;
    const double audibility =
        std::sin(frac * 1.5707963267948966) *
        std::cos(frac * 1.5707963267948966) * 2.0; // 0..1, peak mid
    const float curVocal = curveAt(
        current.vocalCurvePerSecond, current.analyzedFromSeconds,
        exitSeconds - fadeSeconds + t,
        static_cast<float>(current.tailVocalActivity));
    const float nextVocal = curveAt(
        next.vocalCurvePerSecond, next.analyzedFromSeconds,
        entrySeconds + t, static_cast<float>(next.headVocalActivity));
    overlap += step * audibility * curVocal * nextVocal;
  }
  return overlap;
}

double stretchRateFor(const TrackFeatures& current,
                      const TrackFeatures& next) {
  if (!current.bpm || !next.bpm || !std::isfinite(*current.bpm) ||
      !std::isfinite(*next.bpm) || *current.bpm <= 0.0 ||
      *next.bpm <= 0.0 ||
      !std::isfinite(current.bpmConfidence) ||
      !std::isfinite(next.bpmConfidence) ||
      current.bpmConfidence < kAutoMixMinBeatConfidence ||
      next.bpmConfidence < kAutoMixMinBeatConfidence)
    return 1.0;
  // Rate that brings the incoming tempo to the outgoing tempo.
  const double rate = foldTempoRatio(*current.bpm / *next.bpm);
  const double deviation = std::fabs(rate - 1.0);
  if (deviation < kMinStretchDeviation ||
      deviation > kMaxStretchDeviation)
    return 1.0;
  return rate;
}

TransitionPlan TransitionPlanner::plan(const TransitionRequest& req,
                                       const TrackFeatures& currentIn,
                                       const TrackFeatures& nextIn) const {
  const TrackFeatures current = sanitized(currentIn);
  const TrackFeatures next = sanitized(nextIn);
  TransitionPlan plan;
  plan.requestedMode = req.mode;
  const float gain = std::isfinite(req.currentDeckGainLinear) &&
                             req.currentDeckGainLinear > 0.0f
                         ? std::min(req.currentDeckGainLinear, 4.0f)
                         : 1.0f;
  plan.currentGainLinear = gain;
  plan.nextGainLinear = gain;
  plan.entrySeconds =
      std::clamp(finiteOr(req.nextStartSeconds, 0.0), 0.0, 86400.0);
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
  if (req.mode == TransitionMode::Off || !req.hasNext) {
    plan.kind = TransitionKind::Off;
    plan.crossfade = CrossfadePlan{kNeverFrame, 0, kNeverFrame};
    plan.exitSeconds = finiteOr(req.currentDurationSeconds, 0.0);
    return plan;
  }
  const double position =
      std::clamp(finiteOr(req.currentPositionSeconds, 0.0), 0.0, 86400.0);
  const double duration =
      std::clamp(finiteOr(req.currentDurationSeconds, 0.0), 0.0, 86400.0);
  const double requestedMax =
      std::clamp(finiteOr(req.automixSeconds, 0.0), 0.0,
                 kMaxAutoMixSeconds);

  // Entry: trim leading silence (capped), snap to first beat
  // only when essentially at the silence end.
  double entry = plan.entrySeconds;
  if (next.leadingSilenceEndSeconds &&
      *next.leadingSilenceEndSeconds > entry)
    entry += std::min(*next.leadingSilenceEndSeconds - entry,
                      kAutoMixMaxEntrySkipSeconds);
  if (next.bpm && *next.bpm > 0.0 && !next.beatTimesSeconds.empty()) {
    const double beatPeriod = 60.0 / *next.bpm;
    const double beat = earliestGridPoint(next.beatTimesSeconds.front(),
                                          beatPeriod, entry);
    if (beat - entry <= 0.25 * beatPeriod &&
        beat - plan.entrySeconds <= kAutoMixMaxEntrySkipSeconds &&
        beat <= 86400.0)
      entry = beat;
  }
  plan.entrySeconds = entry;
  plan.nextEntrySkipFrames = secondsToFramesClamped(
      entry - std::clamp(finiteOr(req.nextStartSeconds, 0.0), 0.0, 86400.0));

  // Loudness compensation, limited, peak-safe (as before).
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

  auto setTiming = [&](double startAbsolute, double fadeSeconds) {
    plan.fadeSeconds = std::max(0.0, fadeSeconds);
    plan.startInSeconds = std::max(0.0, startAbsolute - position);
    plan.exitSeconds = startAbsolute + plan.fadeSeconds;
    plan.crossfade.startFrame = secondsToFramesClamped(plan.startInSeconds);
    plan.crossfade.fadeFrames = secondsToFramesClamped(plan.fadeSeconds);
    plan.crossfade.durationFrames =
        secondsToFramesClamped(duration - position);
  };

  if (duration <= 0.0) {
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = FallbackReason::DurationUnknown;
    plan.crossfade = CrossfadePlan{kNeverFrame, 0, kNeverFrame};
    return plan;
  }
  double exit = duration;
  if (current.trailingSilenceStartSeconds &&
      *current.trailingSilenceStartSeconds < exit)
    exit = std::max(position, *current.trailingSilenceStartSeconds);
  // Trailing silence is only proven ~2 s before the end (paced
  // decoding), so a late replan could see exit == position and
  // zero the fade into a hard cut. Keep an audible floor: the
  // fade may run into the silence tail, bringing the next track
  // in over it instead of cutting to it.
  const double audibleFloor = std::min(requestedMax, 4.0);
  if (audibleFloor > 0.0)
    exit = std::max(exit, std::min(duration, position + audibleFloor));
  const double available = std::max(0.0, exit - position);
  double nextCap = kMaxAutoMixSeconds;
  if (req.nextDurationSeconds > 0.0)
    nextCap = std::max(0.0, req.nextDurationSeconds - entry);
  double cap = std::min({requestedMax, available, nextCap});
  if (!current.analyzed || !next.analyzed) cap = std::min(cap, 6.0);

  // DJ processing for whatever fade is chosen below (also the
  // short fallback fade): full bass handoff, mid-band vocal duck
  // scaled by the both-sides vocal risk, and an asymmetric fade
  // curve -- vocal-on-vocal clears the outgoing line early,
  // instrumental blends hold both decks up. Without these an
  // AutoMix fade is sample-for-sample a plain crossfade of the
  // chosen length, which is exactly what Davi heard.
  const double vocalRisk =
      std::clamp(current.tailVocalActivity, 0.0, 1.0) *
      std::clamp(next.headVocalActivity, 0.0, 1.0);
  const double vocalDuck =
      std::clamp((vocalRisk - 0.10) / 0.60, 0.0, 1.0) * 0.75;
  const double fadeShape = vocalRisk >= 0.50   ? 0.72
                           : vocalRisk >= 0.25 ? 0.85
                           : vocalRisk >= 0.10 ? 1.0
                                               : 1.25;
  auto applyDjProcessing = [&](double fadeSeconds) {
    if (fadeSeconds >= 1.5) {
      plan.bassSwapStrength = 1.0;
      plan.vocalDuckStrength = vocalDuck;
      plan.fadeShape = fadeShape;
    } else {
      plan.bassSwapStrength = 0.0;
      plan.vocalDuckStrength = 0.0;
      plan.fadeShape = 1.0;
    }
  };

  if (requestedMax <= 0.0) {
    plan.kind = TransitionKind::AutoMix;
    setTiming(exit, 0.0);
    return plan;
  }
  if (cap < 1.0) {
    plan.kind = TransitionKind::AutoMixFallback;
    plan.fallbackReason = available < 1.0
                              ? FallbackReason::InsufficientRemaining
                              : FallbackReason::TrackTooShort;
    if (available <= 0.0) {
      // Already at/past the audible exit: fade the next track
      // in from now instead of a zero-length hard cut.
      setTiming(position, std::min(requestedMax, 4.0));
    } else {
      setTiming(exit - cap, cap);
    }
    applyDjProcessing(plan.fadeSeconds);
    return plan;
  }

  const bool currentConfident =
      current.bpm && current.bpmConfidence >= kAutoMixMinBeatConfidence &&
      !current.barTimesSeconds.empty();
  const bool nextConfident =
      next.bpm && next.bpmConfidence >= kAutoMixMinBeatConfidence &&
      !next.beatTimesSeconds.empty();
  const double stretchRate = stretchRateFor(current, next);
  const double mismatch =
      plan.tempoRatio > 0.0 ? std::fabs(plan.tempoRatio - 1.0) : 1.0;
  const bool tempoMatched =
      stretchRate != 1.0 || mismatch <= kMinStretchDeviation;

  // Candidate durations: whole bars when a grid exists, else a
  // seconds ladder. A vocal clash caps the overlap, but never
  // below an audible musical fade (floor 4 s when the user's
  // maximum and the remaining track allow it).
  double vocalCap = cap;
  if (current.analyzed && next.analyzed) {
    if (vocalRisk >= 0.50) vocalCap = std::min(cap, 4.0);
    else if (vocalRisk >= 0.25) vocalCap = std::min(cap, 6.0);
    else if (vocalRisk >= 0.10) vocalCap = std::min(cap, 8.0);
  }
  const double minFade =
      std::min(vocalCap, std::max(3.0, std::min(requestedMax, 4.0)));
  std::vector<double> candidates;
  if (currentConfident) {
    const double barSeconds = 240.0 / *current.bpm;
    for (long bars = 1; bars <= 16; ++bars) {
      const double fade = bars * barSeconds;
      if (fade >= minFade && fade <= vocalCap)
        candidates.push_back(fade);
    }
  }
  if (candidates.empty()) {
    for (double fade : {3.0, 4.0, 6.0, 8.0, 12.0})
      if (fade >= minFade && fade <= vocalCap)
        candidates.push_back(fade);
    if (candidates.empty()) candidates.push_back(vocalCap);
  }
  // Joint cue-point search, the part that makes this a DJ
  // transition instead of a timed crossfade: fade duration x
  // entry cue x exit cue, scored on the actual per-second
  // vocal/energy curves of the regions that would overlap.
  // Entry cues step by the beat (1 s without a grid) up to the
  // cue-skip cap, but only into analysed audio and never past
  // untrimmed leading silence; exit cues end the fade whole
  // bars early, only over analysed audio, and pay a truncation
  // penalty so the track is cut only when the vocal/energy
  // gain is real. Early plans (tail not decoded yet) therefore
  // stay conservative and replanning adopts cues as analysis
  // reaches the tail -- never blind.
  const double nextStart =
      std::clamp(finiteOr(req.nextStartSeconds, 0.0), 0.0, 86400.0);
  const double baseEntry = entry;
  std::vector<double> entryOptions{entry};
  const bool silenceRemains = next.leadingSilenceEndSeconds &&
                              *next.leadingSilenceEndSeconds > entry + 0.05;
  if (next.analyzed && !silenceRemains) {
    const double step = nextConfident ? 60.0 / *next.bpm : 1.0;
    for (double off = step; off <= kAutoMixMaxCueSkipSeconds;
         off += step) {
      const double option = entry + off;
      if (option - nextStart > kAutoMixMaxCueSkipSeconds) break;
      // The whole fade region must be analysed, not just the
      // cue point: a cue whose overlap runs past analysedTo
      // was scored on the clamped curve tail (blind).
      if (option < next.analyzedFromSeconds) continue;
      if (option + minFade > next.analyzedToSeconds) break;
      if (req.nextDurationSeconds > 0.0 &&
          option + minFade > req.nextDurationSeconds)
        break;
      entryOptions.push_back(option);
    }
  }
  std::vector<double> exitOptions{exit};
  if (currentConfident && current.analyzed) {
    const double barSeconds = 240.0 / *current.bpm;
    for (long bars = 1; bars <= 2; ++bars) {
      const double trim = bars * barSeconds;
      if (trim > kAutoMixMaxExitTrimSeconds) break;
      const double option = exit - trim;
      if (option < position + minFade) break;
      if (option > current.analyzedToSeconds) continue; // blind cut
      // Fade region [option-fade, option] must start inside
      // the analysed window too (seek-window analysis may
      // start after the fade would).
      if (option - minFade < current.analyzedFromSeconds) break;
      exitOptions.push_back(option);
    }
  }
  double bestFade = candidates.front();
  double bestScore = 1e100;
  double bestOverlap = 0.0;
  double bestEntry = entry;
  double bestExit = exit;
  // The mid-band duck audibly removes part of the outgoing
  // vocal, so the overlap the listener hears is smaller than
  // the raw curve integral; score what is heard.
  const double heardOverlapFactor = 1.0 - 0.45 * vocalDuck;
  for (double fade : candidates) {
    for (double entryOption : entryOptions) {
      if (req.nextDurationSeconds > 0.0 &&
          fade > req.nextDurationSeconds - entryOption)
        continue;
      for (double exitOption : exitOptions) {
        if (exitOption - fade < position) continue;
        // Exact fade-region bounds for cues (the option lists
        // only pruned with minFade): an entry cue is blind if
        // its overlap leaves the analysed window on either
        // side, an exit trim is blind if its overlap starts
        // before analysedFrom. Base entry / untrimmed exit are
        // the unavoidable fallback and stay allowed.
        if (entryOption > baseEntry && next.analyzed &&
            (entryOption < next.analyzedFromSeconds ||
             entryOption + fade > next.analyzedToSeconds))
          continue;
        if (exitOption < exit && current.analyzed &&
            (exitOption > current.analyzedToSeconds ||
             exitOption - fade < current.analyzedFromSeconds))
          continue;
        const double overlap =
            vocalOverlap(current, next, exitOption, fade, entryOption);
        double score = overlap * heardOverlapFactor;
        if (!tempoMatched && plan.tempoRatio > 0.0)
          score += fade * mismatch * 6.0;
        const float curEnergy = curveAt(
            current.energyCurvePerSecond, current.analyzedFromSeconds,
            exitOption - fade / 2,
            static_cast<float>(current.tailEnergy));
        const float nextEnergy = curveAt(
            next.energyCurvePerSecond, next.analyzedFromSeconds,
            entryOption + fade / 2,
            static_cast<float>(next.headEnergy));
        score += std::fabs(curEnergy - nextEnergy) * 0.5;
        if (!current.analyzed || !next.analyzed) score += fade * 0.01;
        score -= std::min(fade, requestedMax) * 0.20;
        // Prefer hearing the intro/outro: cues must earn the skip.
        score += (entryOption - baseEntry) * 0.05;
        score += (exit - exitOption) * 0.12;
        if (score < bestScore) {
          bestScore = score;
          bestFade = fade;
          bestOverlap = overlap;
          bestEntry = entryOption;
          bestExit = exitOption;
        }
      }
    }
  }
  entry = bestEntry;
  double exitTrimSeconds = exit - bestExit;
  const double untrimmedExit = exit;
  exit = bestExit;
  plan.entrySeconds = entry;
  plan.nextEntrySkipFrames =
      secondsToFramesClamped(entry - nextStart);
  plan.vocalOverlapSeconds = bestOverlap;
  plan.planScore = bestScore;
  applyDjProcessing(bestFade);

  const double scoredFade = bestFade;
  double entryCap = kMaxAutoMixSeconds;
  if (req.nextDurationSeconds > 0.0)
    entryCap = std::max(0.0, req.nextDurationSeconds - entry);
  const double hardCap =
      std::min({requestedMax, available, entryCap, vocalCap,
                (!current.analyzed || !next.analyzed) ? 6.0
                                                      : kMaxAutoMixSeconds});
  double start = exit - bestFade;
  if (currentConfident) {
    const double beatPeriod = 60.0 / *current.bpm;
    const double barSeconds = 4.0 * beatPeriod;
    double aligned = latestGridPoint(current.barTimesSeconds.front(),
                                     barSeconds, start);
    plan.barAligned = true;
    if (!current.phraseTimesSeconds.empty() &&
        current.phraseConfidence >= 0.25) {
      const double phrase = latestGridPoint(
          current.phraseTimesSeconds.front(), 16.0 * beatPeriod, start);
      if (phrase >= start - barSeconds && phrase >= position) {
        aligned = phrase;
        plan.phraseAligned = true;
      }
    }
    if (aligned >= position + 0.1) {
      start = aligned;
      bestFade = exit - start;
      // Alignment must not stretch the scored candidate beyond
      // the user maximum or by more than half a bar: vocal-clash
      // caps are a quality decision, not a suggestion.
      if (bestFade > std::min(hardCap, scoredFade + barSeconds / 2)) {
        // Keep bar alignment, shorten instead of stretching the
        // scored candidate: first bar at/after the ideal start.
        start = earliestGridPoint(current.barTimesSeconds.front(),
                                  barSeconds, exit - scoredFade);
        if (start >= exit) {
          start = exit - scoredFade;
          plan.barAligned = false;
        }
        bestFade = exit - start;
        plan.phraseAligned = false;
        if (bestFade < std::min(minFade, scoredFade)) {
          // Alignment would crush the fade to a near-cut; keep
          // the scored duration unaligned instead.
          start = exit - scoredFade;
          bestFade = scoredFade;
          plan.barAligned = false;
        }
      }
    } else {
      // Aligned start already past: next bar, whole bars that fit.
      const double nextBar = earliestGridPoint(
          current.barTimesSeconds.front(), barSeconds, position + 0.1);
      const long fitBars =
          static_cast<long>(std::floor((exit - nextBar) / barSeconds));
      if (fitBars >= 1) {
        start = nextBar;
        bestFade = std::min(fitBars * barSeconds, hardCap);
        plan.phraseAligned = false;
        if (start + bestFade < exit) {
          // Cap bound: shift the start so the fade still ends
          // at the exit; ending early truncates the track.
          start = exit - bestFade;
          plan.barAligned = false;
        }
      } else {
        plan.barAligned = false;
        plan.phraseAligned = false;
      }
    }
  }

  if (bestFade < minFade && available >= minFade &&
      entryCap >= minFade) {
    // Alignment (whole bars that fit) must not crush the fade
    // back below the audible floor.
    bestFade = minFade;
    start = exit - bestFade;
    plan.barAligned = false;
    plan.phraseAligned = false;
  }
  if (bestFade > hardCap) { // alignment never breaks the caps
    bestFade = hardCap;
    start = exit - bestFade;
    plan.barAligned = false;
    plan.phraseAligned = false;
  }
  // Alignment may have lengthened the fade past the scored
  // candidate: re-check the cue fade regions against the
  // analysed windows and drop a cue that became blind rather
  // than executing it on clamped curves.
  if (entry > baseEntry && next.analyzed &&
      (entry < next.analyzedFromSeconds ||
       entry + bestFade > next.analyzedToSeconds)) {
    entry = baseEntry;
    plan.entrySeconds = entry;
    plan.nextEntrySkipFrames =
        secondsToFramesClamped(entry - nextStart);
  }
  if (exitTrimSeconds > 0.0 && current.analyzed &&
      (exit > current.analyzedToSeconds ||
       exit - bestFade < current.analyzedFromSeconds)) {
    start += untrimmedExit - exit;
    exit = untrimmedExit;
    exitTrimSeconds = 0.0;
    plan.barAligned = false;
    plan.phraseAligned = false;
  }
  applyDjProcessing(bestFade);
  if (currentConfident && nextConfident && tempoMatched) {
    plan.kind = TransitionKind::AutoMix;
    plan.timeStretchRatio = stretchRate;
    // Beatmatch, not just beat reporting: shift the entry cue
    // by the phase difference (at most one incoming beat) so
    // the incoming downbeats land on the outgoing grid at the
    // bar-aligned fade start. The stretch holds the tempo;
    // this sets the phase. Skipped when it would push the cue
    // past the skip cap or the analysed/next-track bounds.
    if (plan.barAligned && !current.beatTimesSeconds.empty()) {
      const double curPeriod = 60.0 / *current.bpm;
      const double nextPeriod = 60.0 / *next.bpm;
      auto phaseOf = [](double origin, double period, double t) {
        double ph = std::fmod(t - origin, period) / period;
        return ph < 0.0 ? ph + 1.0 : ph;
      };
      const double curPhase =
          phaseOf(current.beatTimesSeconds.front(), curPeriod, start);
      const double nextPhase =
          phaseOf(next.beatTimesSeconds.front(), nextPeriod, entry);
      double shiftPhase = curPhase - nextPhase;
      if (shiftPhase < 0.0) shiftPhase += 1.0;
      const double shifted = entry + shiftPhase * nextPeriod;
      // The phase shift is a cue move like any other: its
      // whole fade region must stay inside the analysed
      // window, not just under the skip/duration caps.
      const bool analysedOk =
          !next.analyzed ||
          (shifted >= next.analyzedFromSeconds &&
           shifted + bestFade <= next.analyzedToSeconds);
      if (analysedOk &&
          shifted - nextStart <= kAutoMixMaxCueSkipSeconds &&
          (req.nextDurationSeconds <= 0.0 ||
           shifted + bestFade <= req.nextDurationSeconds)) {
        entry = shifted;
        plan.entrySeconds = entry;
        plan.nextEntrySkipFrames =
            secondsToFramesClamped(entry - nextStart);
      }
      const double alignedPhase =
          phaseOf(next.beatTimesSeconds.front(), nextPeriod, entry);
      double diff = std::fabs(curPhase - alignedPhase);
      diff = std::min(diff, 1.0 - diff);
      plan.beatAligned = diff <= 0.15;
    }
  } else {
    plan.kind = TransitionKind::AutoMixFallback;
    plan.timeStretchRatio = 1.0;
    plan.fallbackReason =
        (!current.analyzed || !next.analyzed)
            ? FallbackReason::AnalysisUnavailable
            : (!currentConfident || !nextConfident)
                  ? FallbackReason::LowBeatConfidence
                  : FallbackReason::TempoMismatch;
  }
  plan.vocalOverlapSeconds =
      vocalOverlap(current, next, exit, bestFade, entry);
  // Score of the fade actually adopted, not the pre-alignment
  // candidate.
  plan.planScore = plan.vocalOverlapSeconds * heardOverlapFactor -
                   std::min(bestFade, requestedMax) * 0.20;
  if (!tempoMatched && plan.tempoRatio > 0.0)
    plan.planScore += bestFade * mismatch * 6.0;
  {
    const float curEnergy = curveAt(current.energyCurvePerSecond,
                                    current.analyzedFromSeconds,
                                    exit - bestFade / 2,
                                    static_cast<float>(current.tailEnergy));
    const float nextEnergy = curveAt(next.energyCurvePerSecond,
                                     next.analyzedFromSeconds,
                                     entry + bestFade / 2,
                                     static_cast<float>(next.headEnergy));
    plan.planScore += std::fabs(curEnergy - nextEnergy) * 0.5;
    if (!current.analyzed || !next.analyzed)
      plan.planScore += bestFade * 0.01;
    plan.planScore += (entry - baseEntry) * 0.05;
    plan.planScore += exitTrimSeconds * 0.12;
  }
  setTiming(start, bestFade);
  return plan;
}

TrackFeatures AnalysisCache::reconcile(const std::string& trackId,
                                       const TrackFeatures& fresh) {
  if (trackId.empty()) return fresh;
  if (!fresh.analyzed) {
    std::lock_guard<std::mutex> lock(mutex_);
    const std::string key =
        trackId + "#" + std::to_string(kAnalyzerVersion);
    auto it = entries_.find(key);
    if (it != entries_.end() && it->second.complete) {
      order_.erase(std::remove(order_.begin(), order_.end(), key),
                   order_.end());
      order_.push_back(key); // consulted entries stay resident
      return it->second;
    }
    return fresh;
  }
  const std::string key =
      trackId + "#" + std::to_string(kAnalyzerVersion);
  std::lock_guard<std::mutex> lock(mutex_);
  auto it = entries_.find(key);
  if (it != entries_.end() && it->second.complete && !fresh.complete) {
    // A seek-window re-analysis must not evict the complete
    // head/tail analysis the planner depends on.
    order_.erase(std::remove(order_.begin(), order_.end(), key),
                 order_.end());
    order_.push_back(key);
    return it->second;
  }
  if (it != entries_.end() && fresh.analyzerVersion == kAnalyzerVersion &&
      (it->second.complete || !fresh.complete) &&
      it->second.analyzedToSeconds >= fresh.analyzedToSeconds &&
      it->second.analyzedFromSeconds <= fresh.analyzedFromSeconds) {
    // Touch LRU.
    order_.erase(std::remove(order_.begin(), order_.end(), key),
                 order_.end());
    order_.push_back(key);
    return it->second;
  }
  entries_[key] = fresh;
  order_.erase(std::remove(order_.begin(), order_.end(), key),
               order_.end());
  order_.push_back(key);
  while (entries_.size() > capacity_ && !order_.empty()) {
    entries_.erase(order_.front());
    order_.erase(order_.begin());
  }
  return fresh;
}
std::size_t AnalysisCache::size() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return entries_.size();
}

// ---- AutoMixProcessor (Signalsmith Stretch, MIT) ----------------
struct AutoMixProcessor::Impl {
  signalsmith::stretch::SignalsmithStretch<float> stretch;
  // Planar scratch, sized for the largest block the Mixer sends
  // (kScratchFrames output, rate <= 1.04 input) plus latency.
  static constexpr std::uint64_t kMaxFrames = 16384;
  std::vector<float> inPlanar;
  std::vector<float> outPlanar;
  Impl() {
    stretch.presetDefault(2, static_cast<float>(kSampleRate),
                          /*splitComputation=*/true);
    inPlanar.assign(kMaxFrames * 2, 0.0f);
    outPlanar.assign(kMaxFrames * 2, 0.0f);
  }
  struct PlanarView {
    float* base;
    std::uint64_t stride;
    float* operator[](int ch) const {
      return base + static_cast<std::uint64_t>(ch) * stride;
    }
  };
  void deinterleave(const float* in, std::uint64_t frames) {
    const std::uint64_t n = std::min(frames, kMaxFrames);
    for (std::uint64_t i = 0; i < n; ++i) {
      inPlanar[i] = in[i * 2];
      inPlanar[kMaxFrames + i] = in[i * 2 + 1];
    }
  }
  void interleave(float* out, std::uint64_t frames) {
    const std::uint64_t n = std::min(frames, kMaxFrames);
    for (std::uint64_t i = 0; i < n; ++i) {
      out[i * 2] = outPlanar[i];
      out[i * 2 + 1] = outPlanar[kMaxFrames + i];
    }
    if (frames > n)
      std::memset(out + n * 2, 0,
                  static_cast<std::size_t>(frames - n) * 2 * sizeof(float));
  }
};

AutoMixProcessor::AutoMixProcessor() : impl_(std::make_unique<Impl>()) {}
AutoMixProcessor::~AutoMixProcessor() = default;
int AutoMixProcessor::inputLatencyFrames() const {
  return impl_->stretch.inputLatency();
}
int AutoMixProcessor::outputLatencyFrames() const {
  return impl_->stretch.outputLatency();
}
void AutoMixProcessor::prime(const float* interleaved,
                             std::uint64_t frames, double rate) {
  if (!interleaved || frames == 0) return;
  impl_->deinterleave(interleaved, frames);
  Impl::PlanarView in{impl_->inPlanar.data(), Impl::kMaxFrames};
  // outputSeek aligns the first process() output to the entry
  // sample; caller supplies outputSeekLength(rate) frames.
  impl_->stretch.outputSeek(
      in, static_cast<int>(std::min<std::uint64_t>(frames,
                                                   Impl::kMaxFrames)));
  (void)rate;
}
int AutoMixProcessor::primeFrames(double rate) const {
  return impl_->stretch.outputSeekLength(static_cast<float>(rate));
}
void AutoMixProcessor::process(const float* inInterleaved,
                               std::uint64_t inFrames,
                               float* outInterleaved,
                               std::uint64_t outFrames) {
  impl_->deinterleave(inInterleaved, inFrames);
  Impl::PlanarView in{impl_->inPlanar.data(), Impl::kMaxFrames};
  Impl::PlanarView out{impl_->outPlanar.data(), Impl::kMaxFrames};
  impl_->stretch.process(
      in, static_cast<int>(std::min<std::uint64_t>(inFrames,
                                                   Impl::kMaxFrames)),
      out, static_cast<int>(std::min<std::uint64_t>(outFrames,
                                                    Impl::kMaxFrames)));
  impl_->interleave(outInterleaved, outFrames);
}
void AutoMixProcessor::flush(float* outInterleaved,
                             std::uint64_t outFrames, double rate) {
  Impl::PlanarView out{impl_->outPlanar.data(), Impl::kMaxFrames};
  impl_->stretch.flush(
      out, static_cast<int>(std::min<std::uint64_t>(outFrames,
                                                    Impl::kMaxFrames)),
      static_cast<float>(rate));
  impl_->interleave(outInterleaved, outFrames);
}
void AutoMixProcessor::reset() { impl_->stretch.reset(); }

} // namespace loma::automix
