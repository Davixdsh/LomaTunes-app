#pragma once
// LomaAudioEngine public API (implemented in src/PublicApi.cpp).
// Only header the React Native bridges (Windows facade / Android
// JNI+Kotlin) should include. No
// Decoder/RingBuffer/Mixer/Deck/process types leak through it.
//
// Ownership: the app owns the full queue; the engine owns only the
// current track + one prepared next. Track is copied by value on
// load()/prepareNext(); caller may destroy its copy immediately.
// Input strings are never logged.
//
// Threading: any thread except the audio callback. Commands are
// serialized on an engine control thread in enqueue order.
// load()/prepareNext() return immediately (InProgress); preparation
// is async, completion via events + state(). Events are delivered
// on an engine event thread, never the audio callback or caller
// thread; the bridge marshals to JS itself.
//
// Position: positionFrames() = musical position of the CURRENT track
// in 48 kHz stereo frames (L+R pair, not samples), counting only
// frames actually consumed from it (silence/underrun excluded).
// Resets on load/skip/replace, freezes paused, during crossfade
// reports the outgoing track until CrossfadeCompleted, then the
// incoming track with frames already consumed during the fade.
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace loma::api {

struct Track {
  std::string id;
  std::string input;            // path or stream URL; never logged
  double durationSeconds = 0.0; // metadata hint, 0 = unknown; EOF wins
  // HTTP headers for stream inputs (never logged). Sanitized in the
  // decoder: CRLF/colon injection and hop-by-hop headers are dropped,
  // User-Agent maps to FFmpeg's -user_agent. Ignored for local files.
  std::vector<std::pair<std::string, std::string>> headers;
  double startSeconds = 0.0; // initial position (flip/seek restore)
  bool playOnLoad = true;    // false: load paused at startSeconds
};

enum class State {
  Idle, Loading, Ready, Playing, Paused, Crossfading, Ended, Error,
  Stopped // after shutdown(); terminal
};

enum class Result { Success, InProgress, InvalidState, Failure };

enum class EventType {
  TrackLoading, TrackStarted, TrackEnded, CrossfadeStarted,
  CrossfadeCompleted, Underrun, Error, PlaybackPaused,
  PlaybackResumed, SeekCompleted, TrackUnloaded,
  EngineStopped, // final event, nothing after it
  // Appended after EngineStopped to preserve existing ordinals.
  // A transition plan was computed/refined for the prepared next
  // (see Event::transition); not a playback state change.
  TransitionPlanned
};

// How the current -> prepared-next transition is planned.
// Off: switch at real EOF. Crossfade: plain equal-power fade of
// crossfadeSeconds ending at the track end. AutoMix: analysis-
// driven plan (bar/phrase-aligned start, bar-quantized fade of
// about automixSeconds, silence trim, limited loudness
// compensation) with an explicit fallback reason when analysis
// cannot support it. LomaAutoMixEngine may pitch-preservingly
// time-stretch the incoming deck by at most ~4% during the
// fade (ramped back after promotion); Crossfade/Off never do.
enum class TransitionMode { Off, Crossfade, AutoMix };
enum class TransitionKind { Off, Crossfade, AutoMix, AutoMixFallback };
enum class TransitionFallback {
  None = 0, AnalysisUnavailable, LowBeatConfidence, TempoMismatch,
  InsufficientRemaining, DurationUnknown, TrackTooShort
};

// Snapshot of the latest transition plan for the prepared next
// track. Carried on every Event (latest known plan) and readable
// via transitionDiagnostics(). Times are absolute track seconds
// except startInSeconds (from the planning position). BPM /
// loudness are 0 when unknown (has* flags for loudness).
// Loudness is approximate gated-RMS dBFS, not certified LUFS.
struct TransitionDiagnostics {
  bool hasPlan = false;
  // The plan can actually execute a scheduled fade: fade > 0,
  // kind != Off, no DurationUnknown fallback, and a finite
  // fade window (exit after the absolute fade start). A plan
  // may exist (hasPlan) yet be invalid -- e.g. unknown current
  // duration means EOF switch only, no scheduled fade -- in
  // which case bridges must not present it as a timed fade.
  bool validPlan = false;
  TransitionMode requestedMode = TransitionMode::Off;
  TransitionKind kind = TransitionKind::Off;
  TransitionFallback fallbackReason = TransitionFallback::None;
  std::string currentTrackId;
  std::string nextTrackId;
  bool beatAligned = false;
  bool phraseAligned = false;
  bool barAligned = false;
  double fadeSeconds = 0.0;
  double startInSeconds = 0.0;
  double exitSeconds = 0.0;  // current track: fade end
  double entrySeconds = 0.0; // next track: first heard frame
  double currentBpm = 0.0;
  double nextBpm = 0.0;
  double currentBpmConfidence = 0.0; // 0..1
  double nextBpmConfidence = 0.0;
  double tempoRatio = 0.0; // next/current, half/double folded
  double timeStretchRatio = 1.0; // incoming rate, AutoMix only
  double vocalOverlapSeconds = 0.0;
  double planScore = 0.0;
  bool hasCurrentLoudness = false;
  bool hasNextLoudness = false;
  double currentLoudnessDb = 0.0;
  double nextLoudnessDb = 0.0;
  double loudnessCompDb = 0.0; // applied, limited to +/-6 dB
  double currentEnergy = 0.0;  // 0..1 over analysed PCM
  double nextEnergy = 0.0;
  double currentTailVocalActivity = 0.0; // 0..1 proxy, see planner
  double nextHeadVocalActivity = 0.0;
  double currentAnalyzedToSeconds = 0.0;
  double nextAnalyzedToSeconds = 0.0;
  std::uint64_t planRevision = 0; // increments per adopted plan
};

const char* toString(TransitionMode mode);
const char* toString(TransitionKind kind);
const char* toString(TransitionFallback reason);

enum class ErrorCode {
  None = 0, InvalidTrack, SpawnFailed, DecodeFailed,
  PrebufferTimeout, DeviceFailed, Cancelled
};

struct Event {
  EventType type;
  std::string trackId;
  std::uint64_t generation = 0; // stale-generation events suppressed
  std::uint64_t positionFrames = 0;
  std::uint64_t underrunFrames = 0; // cumulative, for Underrun
  ErrorCode error = ErrorCode::None;
  std::string message; // never contains URLs/tokens
  // Structured diagnostic (Testing-only engine: failures are
  // surfaced, never masked by a fallback player). stage names the
  // failing step (spawn/decode/prebuffer/device-init/device-start/
  // seek/unload/render-underrun); nativeCode carries the FFmpeg
  // exit code or the miniaudio result (WASAPI/AAudio) when known.
  // generation above is the correlation id bridges log alongside
  // their JS generation. Emitted from control/monitor/prep
  // threads only -- never the realtime audio callback.
  std::string stage;
  std::int64_t nativeCode = 0;
  // Latest transition plan snapshot (hasPlan=false until a next
  // track is prepared). On CrossfadeStarted/Completed this is
  // the plan being executed.
  TransitionDiagnostics transition;
};

struct Config {
  std::string ffmpegPath = "ffmpeg"; // absolute bundled path in prod
  bool crossfadeEnabled = false;     // legacy: see transitionMode
  double crossfadeSeconds = 4.0;     // plain-crossfade duration
  // Transition planning mode. Precedence: a non-Off
  // transitionMode wins; otherwise crossfadeEnabled=true means
  // Crossfade and false means Off (existing bridges keep working
  // unchanged). automixSeconds is the target AutoMix fade length
  // before bar quantization (clamped to 0..30 by the planner).
  TransitionMode transitionMode = TransitionMode::Off;
  double automixSeconds = 8.0;
  std::uint32_t prebufferMs = 500;   // PCM needed before playback
  std::uint32_t prebufferTimeoutMs = 10000; // then Error + cleanup
  double volume = 1.0; // 0..1, applied as master gain in the mixer
  bool muted = false;
};

class IAudioEngine {
 public:
  virtual ~IAudioEngine() = default;
  // Replace current (clears prepared next), async. Old track keeps
  // playing while the new prepares; swap only when ready. On failure
  // the old track is kept and Error is emitted.
  virtual Result load(const Track& current) = 0;
  // Prepare next while current plays, async. Repeated: latest wins,
  // previous preparation cancelled.
  virtual Result prepareNext(const Track& next) = 0;
  // Drop the prepared next (and cancel an in-flight preparation)
  // without touching the current track or the transition mode;
  // the bridge may prepareNext() again afterwards. Idempotent:
  // Success when nothing is prepared. InvalidState while a
  // crossfade is sounding or has completed but not yet been
  // promoted (too late to cancel; the fade completes and the
  // next track becomes current).
  virtual Result cancelPrepareNext() { return Result::Failure; }
  virtual Result play() = 0;   // Ready/Paused; intent if Loading
  virtual Result pause() = 0;  // freezes position
  virtual Result resume() = 0; // Failure after shutdown
  // Immediate transition to prepared next; during crossfade completes
  // it at once. InProgress if next still preparing.
  virtual Result skipToNext() = 0;
  // Legacy alias: true -> TransitionMode::Crossfade with the
  // given duration, false -> TransitionMode::Off. Prefer
  // setTransitionMode() in new bridge code.
  virtual Result setCrossfade(bool enabled, double seconds) = 0;
  // Set transition mode + durations (seconds, finite, >= 0).
  // Applies to the pending transition when a next track is
  // already prepared (plan rebuilt; if the fade already started,
  // the running fade is untouched and the mode applies to the
  // following transition). Pause/resume/seek/skip semantics are
  // unchanged in every mode: pause freezes the musical clock so
  // the fade shifts with it, seek clears the prepared next (the
  // bridge re-prepares it and the plan is recomputed from the new
  // position), skip jumps to the planned entry point.
  virtual Result setTransitionMode(TransitionMode mode,
                                   double crossfadeSeconds,
                                   double automixSeconds) {
    (void)mode; (void)crossfadeSeconds; (void)automixSeconds;
    return Result::Failure;
  }
  virtual TransitionMode transitionMode() const {
    return TransitionMode::Off;
  }
  virtual TransitionDiagnostics transitionDiagnostics() const {
    return TransitionDiagnostics{};
  }
  // Seek by restarting the decoder at the target (input seeking);
  // async like load(): old audio keeps playing until the new
  // position is prebuffered, then SeekCompleted. Play/pause intent
  // is preserved. Clears any prepared next. Failure keeps playing.
  virtual Result seekTo(double positionSeconds) = 0;
  virtual Result setVolume(double volume) = 0; // clamped 0..1
  virtual Result setMuted(bool muted) = 0;
  // Stop and release the current/next track; engine stays reusable
  // (unlike shutdown()). Emits TrackUnloaded, state -> Idle.
  virtual Result unload() = 0;
  virtual State state() const = 0;
  virtual std::uint64_t positionFrames() const = 0;
  virtual double positionSeconds() const = 0;
  virtual std::uint64_t underrunFrames() const = 0;
  virtual std::uint64_t generation() const = 0;
  virtual std::string currentTrackId() const = 0;
  // Seconds of decoded PCM buffered ahead of the position, and the
  // metadata duration (0 = unknown). playable = position + buffered.
  virtual double bufferedSeconds() const = 0;
  virtual double durationSeconds() const = 0;
  virtual double volume() const = 0;
  virtual bool muted() const = 0;
  // Replace/remove callback; safe from any thread incl. inside the
  // callback. Queued events for a removed callback are dropped.
  virtual void setEventCallback(std::function<void(const Event&)> cb) = 0;
  // Bounded, idempotent, rejects new commands, EngineStopped last.
  // From inside the event callback returns InProgress (no deadlock).
  virtual Result shutdown() = 0;
};

std::unique_ptr<IAudioEngine> createAudioEngine(const Config& config);

} // namespace loma::api
