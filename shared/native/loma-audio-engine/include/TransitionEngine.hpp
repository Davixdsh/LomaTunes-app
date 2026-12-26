#pragma once
// Transition planning: plain crossfade and AutoMix.
//
// AutoMix is a *planner*, not a second player. PcmAnalyzer extracts
// features from decoded PCM on the decoder thread (never the audio
// callback); AutoMixTransitionEngine turns the two tracks' features
// into one TransitionPlan; the Mixer executes that plan with the
// same equal-power curve as a plain crossfade. The differences from
// a plain crossfade are all in the plan:
//   - fade start aligned to a bar/phrase boundary of the outgoing
//     track and fade length quantized to whole bars,
//   - trailing silence of the outgoing track and leading silence
//     of the incoming track trimmed (exit/entry points),
//   - overlap length capped by vocal-activity risk on both
//     sides (long only over low-vocal intro/outro regions),
//   - limited loudness compensation for the incoming deck,
//   - an explicit fallback reason when any of that is not possible.
//
// LomaAutoMixEngine may pitch-preservingly stretch the incoming
// deck by at most ~4% (Signalsmith, MIT); beyond that the plan
// reports FallbackReason::TempoMismatch and shortens overlap.
#include <cstdint>
#include <optional>
#include <vector>

#include "AudioTypes.hpp"

namespace loma {

enum class TransitionMode { Off, Crossfade, AutoMix };

// What the plan actually does (AutoMix may degrade to a fallback).
enum class TransitionKind { Off, Crossfade, AutoMix, AutoMixFallback };

enum class FallbackReason {
  None = 0,
  AnalysisUnavailable,  // features missing (not decoded/analysed yet)
  LowBeatConfidence,    // BPM/beats not trustworthy on either track
  TempoMismatch,        // tempi too far apart to beat-align honestly
  InsufficientRemaining,// too little of the current track is left
  DurationUnknown,      // no metadata duration: EOF switch only
  TrackTooShort,        // next/current too short for a musical fade
};

// Features of one track, from the PCM analysed so far. All times
// are absolute seconds in the track (seek offset included).
// `complete` means the decoder reached EOF, so trailing silence
// and the analysed end are the real end of the track; otherwise
// the features cover [analyzedFromSeconds, analyzedToSeconds] and
// loudness/energy describe that window only.
struct TrackFeatures {
  bool analyzed = false;
  bool complete = false;
  double analyzedFromSeconds = 0.0;
  double analyzedToSeconds = 0.0;

  std::optional<double> bpm;
  double bpmConfidence = 0.0; // 0..1, meaningful only with bpm
  std::vector<double> beatTimesSeconds;   // steady grid, may be empty
  std::vector<double> barTimesSeconds;    // every 4 beats (assumed 4/4)
  std::vector<double> phraseTimesSeconds; // every 16 beats
  double phraseConfidence = 0.0; // accent contrast behind the above

  // Approximate integrated loudness in dBFS (gated RMS over active
  // hops; no K-weighting, NOT a certified BS.1770 LUFS value).
  std::optional<double> loudnessDb;
  std::optional<double> peakDb; // sample peak over the analysed PCM
  double energy = 0.0;          // 0..1, from loudnessDb
  double headEnergy = 0.0;      // 0..1, first analysed seconds
  double tailEnergy = 0.0;      // 0..1, last analysed seconds
  // Vocal-activity proxy 0..1 over the head/tail windows:
  // centered mid-band (250 Hz-4 kHz) energy density. Not a
  // vocal separation -- a conservative overlap-risk signal so
  // AutoMix does not lay two sung lines over each other for
  // the full requested maximum.
  double headVocalActivity = 0.0;
  double tailVocalActivity = 0.0;

  std::optional<double> firstOnsetSeconds;
  std::optional<double> leadingSilenceEndSeconds; // first active hop
  // Trailing silence onset; set only when complete (real EOF), so
  // a merely not-yet-decoded tail is never mistaken for silence.
  std::optional<double> trailingSilenceStartSeconds;
  std::optional<double> musicalKey; // not estimated; always empty
  // Per-second curves over the analysed window (index 0 =
  // analyzedFromSeconds), for vocal-overlap scoring of the exact
  // regions a candidate fade would overlap. Empty when unknown.
  std::vector<float> vocalCurvePerSecond;
  std::vector<float> energyCurvePerSecond;
  int analyzerVersion = 0;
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
  bool beatAligned = false;   // tempi match and entry lands on a beat
  bool phraseAligned = false; // fade starts on a 16-beat phrase
  bool barAligned = false;    // fade starts on a 4-beat bar

  double fadeSeconds = 0.0;
  double startInSeconds = 0.0; // from the planning origin
  double exitSeconds = 0.0;    // absolute, current track: fade end target
  double entrySeconds = 0.0;   // absolute, next track: first heard frame
  std::uint64_t nextEntrySkipFrames = 0; // discarded from next at fade/skip

  // Deck gains executed by the Mixer. currentGainLinear is the
  // gain already applied to the current track (carried over from
  // the previous transition, so levels never step); nextGainLinear
  // is the incoming deck's absolute gain, applied during the fade
  // and kept after promotion. loudnessCompDb is the applied
  // compensation relative to the current deck, after limiting.
  float currentGainLinear = 1.0f;
  float nextGainLinear = 1.0f;
  double loudnessCompDb = 0.0;

  std::optional<double> currentBpm;
  std::optional<double> nextBpm;
  double currentBpmConfidence = 0.0;
  double nextBpmConfidence = 0.0;
  double tempoRatio = 0.0; // next/current after half/double folding, 0=unknown
  std::optional<double> currentLoudnessDb;
  std::optional<double> nextLoudnessDb;
  double currentTailVocalActivity = 0.0;
  double nextHeadVocalActivity = 0.0;
  // DJ bass handoff strength 0..1 (AutoMix only): during the
  // fade the Mixer swaps the low band (<~180 Hz) from the
  // outgoing to the incoming deck around the midpoint instead
  // of summing two basslines/kicks at full level.
  double bassSwapStrength = 0.0;
  // DJ vocal handoff (AutoMix only): strength 0..1 with which the
  // Mixer ducks the outgoing deck's mid band (~180 Hz-3.5 kHz,
  // where the lead vocal sits) across the fade, so two sung
  // lines do not stack at full level even when the blend itself
  // is long. Exactly 0 for Crossfade/Off.
  double vocalDuckStrength = 0.0;
  // Fade-curve shape (AutoMix only): exponent applied to the
  // fade position for the outgoing gain, 2-shape for the
  // incoming. <1 clears the outgoing vocal early and lets the
  // incoming rise late (vocal-on-vocal handoff); >1 holds the
  // outgoing deck and brings the incoming in early (full
  // instrumental blend). Exactly 1.0 = the plain equal-power
  // crossfade curve, bit-exact.
  double fadeShape = 1.0;

  // Incoming-deck playback rate during the fade (AutoMix only,
  // pitch preserved by Signalsmith Stretch, ramped in/out by
  // the Mixer). Exactly 1.0 for Crossfade/Off/fallbacks.
  double timeStretchRatio = 1.0;
  double vocalOverlapSeconds = 0.0; // planner estimate
  double planScore = 0.0;           // planner candidate score
};

struct TransitionRequest {
  TransitionMode mode = TransitionMode::Off;
  bool hasNext = false;
  double currentPositionSeconds = 0.0; // absolute, planning origin
  double currentDurationSeconds = 0.0; // metadata, 0 = unknown
  double nextStartSeconds = 0.0;       // next deck's first frame
  double nextDurationSeconds = 0.0;    // metadata, 0 = unknown
  double crossfadeSeconds = kDefaultCrossfadeSeconds;
  double automixSeconds = 8.0;
  float currentDeckGainLinear = 1.0f; // gain the current track plays at
};

inline constexpr double kAutoMixMaxTempoMismatch = 0.08; // 8%
inline constexpr double kAutoMixMinBeatConfidence = 0.35;
inline constexpr double kAutoMixMaxCompensationDb = 6.0;
inline constexpr double kAutoMixMaxEntrySkipSeconds = 4.0;
// Cue-point entry search may skip further into a proven
// (analysed) intro than the silence trim alone: DJ entry cues
// land the incoming vocal/drop at the end of the fade instead
// of stacking it over the outgoing line.
inline constexpr double kAutoMixMaxCueSkipSeconds = 8.0;
// Exit cue search may end the fade this far before the track's
// audible end (whole bars only, analysed region only), so a
// vocal outro can hand off at a phrase boundary instead of
// being overlapped to the last sample.
inline constexpr double kAutoMixMaxExitTrimSeconds = 8.0;

class ITransitionEngine {
 public:
  virtual ~ITransitionEngine() = default;
  virtual TransitionPlan plan(const TransitionRequest& request,
                              const TrackFeatures& current,
                              const TrackFeatures& next) = 0;
};

// Plain equal-power crossfade at the end of the current track:
// no analysis, no silence trim, no loudness compensation. This is
// also what TransitionMode::Crossfade requests.
class SimpleTransitionEngine final : public ITransitionEngine {
 public:
  TransitionPlan plan(const TransitionRequest& request,
                      const TrackFeatures& current,
                      const TrackFeatures& next) override;
};

// AutoMix planner (see header). Pure function of the request and
// features: no I/O, no threads, safe to call from control/monitor
// threads whenever fresher analysis arrives.
class AutoMixTransitionEngine final : public ITransitionEngine {
 public:
  TransitionPlan plan(const TransitionRequest& request,
                      const TrackFeatures& current,
                      const TrackFeatures& next) override;
};

// Dispatch on request.mode (Off/Crossfade/AutoMix).
TransitionPlan planTransition(const TransitionRequest& request,
                              const TrackFeatures& current,
                              const TrackFeatures& next);

const char* toString(TransitionMode mode);
const char* toString(TransitionKind kind);
const char* toString(FallbackReason reason);

} // namespace loma
