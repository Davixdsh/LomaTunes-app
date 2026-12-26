// JNI bridge for the shared LomaAudioEngine core (Android).
// Testing opt-in only; Kotlin module owns audio focus, the
// foreground service and JS events. No Java callback is invoked
// from engine threads: Kotlin polls nativeStatusJson() on its
// ticker and detects track end from the state field.
//
// Decoder payload: the engine spawns FFmpeg from
// nativeLibraryDir/libffmpeg.so (the only exec-allowed location
// for bundled binaries; Testing builds therefore extract native
// libraries). libffmpeg.so is a tiny launcher that inserts
// -ca_file <device CA bundle> for https inputs and execs the real
// minimal LGPL FFmpeg in libffmpegreal.so (FFmpeg's mbedTLS
// backend has no default trust store on Android). Payload staged
// per ABI under src/testing/jniLibs by
// tools/build-ffmpeg-android.sh. In Testing the engine is the
// ONLY audio mechanism: a missing payload surfaces
// AUDIO_ENGINE_UNAVAILABLE (stage=payload), never an ExoPlayer
// fallback. Real-device exec/playback proof still required.
#include <jni.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#include "LomaAudioEngineApi.hpp"

namespace {

struct EngineHolder {
  std::unique_ptr<loma::api::IAudioEngine> engine;
  std::mutex mutex;
  std::condition_variable loadCv;
  bool loadDone = false;
  bool loadOk = false;
  // Seek waiter generation: a newer seek/load/unload bumps it
  // so a superseded nativeSeekTo stops waiting instead of
  // timing out on (or claiming) the newer operation.
  uint64_t seekSeq = 0;
  bool active = false;
  bool ended = false;
  std::string error;
  std::string errorCode;
  std::string stage;
  int64_t nativeCode = 0;
  int64_t generation = 0;
  double durationMs = 0;
  // Transition bridge state, mirrored into the status JSON
  // "transition" object (same contract as the Windows facade).
  // Settings survive load/unload; per-track fields reset on load.
  std::string transitionMode = "off";
  double crossfadeMs = 0;
  double autoMixMaxMs = 0;
  std::string transitionState = "idle";
  std::string transitionEvent;
  uint64_t transitionEventSeq = 0;
  std::string transitionResult;
  std::string transitionStage;
  std::string transitionMessage;
  std::string currentTrackId;
  std::string nextTrackId;
  std::string transitionFromTrackId;
  std::string transitionToTrackId;
  double nextDurationMs = 0;
  int64_t nextGeneration = 0;
  // Cores without cancelPrepareNext keep the prepared deck;
  // while set, the core fade stays disabled so the cancelled
  // track can never sound. Cleared by prepareNext/load/seek/
  // unload (core drops or replaces the prepared next itself).
  bool nextCancelledStale = false;
  // Outgoing TrackEnded after a completed transition must not
  // report didJustFinish; next track is already playing.
  bool suppressNextEnded = false;
  bool skipRequested = false;
  std::string transitionPlanJson = "null";
  std::string transitionPlanKind;
};

EngineHolder& Holder() {
  static EngineHolder holder;
  return holder;
}

std::string ToString(JNIEnv* env, jstring value) {
  if (!value) return {};
  const char* chars = env->GetStringUTFChars(value, nullptr);
  if (!chars) return {};
  std::string out(chars);
  env->ReleaseStringUTFChars(value, chars);
  return out;
}

std::string JsonEscape(std::string const& value) {
  std::string out;
  for (char c : value) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

// Minimal flat-object string parser for the headers JSON the JS
// bridge sends ({"Name":"Value",...}). Values are never logged.
std::vector<std::pair<std::string, std::string>> ParseHeaders(
    std::string const& json) {
  std::vector<std::pair<std::string, std::string>> out;
  std::size_t i = 0;
  auto parseString = [&]() -> std::string {
    std::string value;
    if (i >= json.size() || json[i] != '"') return value;
    ++i;
    while (i < json.size() && json[i] != '"') {
      if (json[i] == '\\' && i + 1 < json.size()) {
        ++i;
        switch (json[i]) {
          case 'n': value += '\n'; break;
          case 'r': value += '\r'; break;
          case 't': value += '\t'; break;
          default: value += json[i]; break;
        }
      } else {
        value += json[i];
      }
      ++i;
    }
    ++i; // closing quote
    return value;
  };
  while (i < json.size()) {
    if (json[i] != '"') { ++i; continue; }
    std::string name = parseString();
    while (i < json.size() && json[i] != ':' && json[i] != '"') ++i;
    if (i >= json.size() || json[i] != ':') break;
    ++i;
    while (i < json.size() && json[i] != '"') ++i;
    std::string value = parseString();
    if (!name.empty()) out.emplace_back(name, value);
  }
  return out;
}

// ---- Transition bridge core-API adaptation --------------------
// Same compile-time detection as the Windows facade: the core
// may or may not expose TransitionMode/setTransition/
// cancelPrepareNext and TransitionPlanned/TransitionFallback/
// AutoMixAnalysisCompleted yet. Without them, crossfade maps
// to setCrossfade(bool, seconds), automix to a fixed crossfade
// with a diagnostic stage, cancel is emulated, and
// CrossfadeStarted/Completed + stage strings drive events.
struct TransitionModeArg {
  int value; // Off=0, Crossfade=1, AutoMix=2 (declared order)
  template <typename U>
  operator U() const {
    return static_cast<U>(value);
  }
};
template <typename E>
concept HasSetTransition = requires(E& e) {
  e.setTransitionMode(TransitionModeArg{0}, 0.0, 0.0);
} || requires(E& e) {
  e.setTransition(TransitionModeArg{0}, 0.0, 0.0);
};
template <typename E>
concept HasSetTransitionMode = requires(E& e) {
  e.setTransitionMode(TransitionModeArg{0}, 0.0, 0.0);
};
template <typename E>
concept HasTransitionDiagnostics = requires(E const& e) {
  e.transitionDiagnostics();
};
template <typename E>
concept HasCancelPrepareNext = requires(E& e) { e.cancelPrepareNext(); };
template <typename T>
concept HasTransitionPlanned = requires { T::TransitionPlanned; };
template <typename T>
concept HasTransitionFallback = requires { T::TransitionFallback; };
template <typename T>
concept HasAutoMixAnalysisCompleted =
    requires { T::AutoMixAnalysisCompleted; };

constexpr bool kHasSetTransition =
    HasSetTransition<loma::api::IAudioEngine>;
constexpr bool kHasCancelPrepareNext =
    HasCancelPrepareNext<loma::api::IAudioEngine>;

template <typename T>
bool IsTransitionPlanned(T type) {
  if constexpr (HasTransitionPlanned<T>) {
    return type == T::TransitionPlanned;
  } else {
    return false;
  }
}

template <typename T>
bool IsTransitionFallback(T type) {
  if constexpr (HasTransitionFallback<T>) {
    return type == T::TransitionFallback;
  } else {
    return false;
  }
}
template <typename T>
bool IsAutoMixAnalysisCompleted(T type) {
  if constexpr (HasAutoMixAnalysisCompleted<T>) {
    return type == T::AutoMixAnalysisCompleted;
  } else {
    return false;
  }
}

std::string NormalizeTransitionMode(std::string mode) {
  std::string out;
  for (char c : mode) {
    if (c == '-' || c == '_' || c == ' ') continue;
    out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  }
  if (out == "off" || out == "none" || out == "disabled") return "off";
  if (out == "crossfade") return "crossfade";
  if (out == "automix") return "automix";
  return {};
}
int TransitionModeValue(std::string const& mode) {
  if (mode == "crossfade") return 1;
  if (mode == "automix") return 2;
  return 0;
}
std::string ResultName(loma::api::Result result) {
  switch (result) {
    case loma::api::Result::Success: return "success";
    case loma::api::Result::InProgress: return "in-progress";
    case loma::api::Result::InvalidState: return "invalid-state";
    case loma::api::Result::Failure: return "failure";
  }
  return "failure";
}
bool ValidTransitionMs(double value) {
  return std::isfinite(value) && value >= 0.0;
}
double ClampTransitionMs(double value) { return std::min(value, 60000.0); }
double EffectiveCrossfadeSeconds(std::string const& mode,
                                 double crossfadeMs,
                                 double autoMixMaxMs) {
  double ms = crossfadeMs;
  if (mode == "automix") {
    ms = crossfadeMs > 0 ? crossfadeMs : autoMixMaxMs;
    if (crossfadeMs > 0 && autoMixMaxMs > 0)
      ms = std::min(crossfadeMs, autoMixMaxMs);
  }
  return ms / 1000.0;
}

// Transition plan diagnostics (newer cores): kind/fallback
// names by declared ordinal; plan JSON rides inside the
// transition object as "plan" (null until a plan exists).
inline const char* TransitionKindName(int value) {
  switch (value) {
    case 1: return "crossfade";
    case 2: return "automix";
    case 3: return "automix-fallback";
    default: return "off";
  }
}
inline const char* TransitionFallbackName(int value) {
  switch (value) {
    case 1: return "analysis-unavailable";
    case 2: return "low-beat-confidence";
    case 3: return "tempo-mismatch";
    case 4: return "insufficient-remaining";
    case 5: return "duration-unknown";
    case 6: return "track-too-short";
    default: return "none";
  }
}
template <typename D>
std::string TransitionPlanJson(D const& d) {
  if (!d.hasPlan) return "null";
  auto num = [](double v) { return std::to_string(v); };
  std::string out = "{\"hasPlan\":true,\"valid\":";
  // Older cores have no validPlan; report false rather than
  // presenting an unverified plan as an executable fade.
  if constexpr (requires { d.validPlan; }) {
    out += d.validPlan ? "true" : "false";
  } else {
    out += "false";
  }
  out += ",\"kind\":\"";
  out += TransitionKindName(static_cast<int>(d.kind));
  out += "\",\"fallbackReason\":\"";
  out += TransitionFallbackName(static_cast<int>(d.fallbackReason));
  out += "\",\"beatAligned\":";
  out += d.beatAligned ? "true" : "false";
  out += ",\"phraseAligned\":";
  out += d.phraseAligned ? "true" : "false";
  out += ",\"barAligned\":";
  out += d.barAligned ? "true" : "false";
  out += ",\"fadeSeconds\":" + num(d.fadeSeconds);
  out += ",\"startInSeconds\":" + num(d.startInSeconds);
  out += ",\"exitSeconds\":" + num(d.exitSeconds);
  out += ",\"entrySeconds\":" + num(d.entrySeconds);
  out += ",\"currentBpm\":" + num(d.currentBpm);
  out += ",\"nextBpm\":" + num(d.nextBpm);
  out += ",\"currentBpmConfidence\":" + num(d.currentBpmConfidence);
  out += ",\"nextBpmConfidence\":" + num(d.nextBpmConfidence);
  out += ",\"tempoRatio\":" + num(d.tempoRatio);
  out += ",\"timeStretchRatio\":" + num(d.timeStretchRatio);
  out += ",\"vocalOverlapSeconds\":" + num(d.vocalOverlapSeconds);
  out += ",\"planScore\":" + num(d.planScore);
  out += ",\"hasCurrentLoudness\":";
  out += d.hasCurrentLoudness ? "true" : "false";
  out += ",\"hasNextLoudness\":";
  out += d.hasNextLoudness ? "true" : "false";
  out += ",\"currentLoudnessDb\":" + num(d.currentLoudnessDb);
  out += ",\"nextLoudnessDb\":" + num(d.nextLoudnessDb);
  out += ",\"loudnessCompDb\":" + num(d.loudnessCompDb);
  out += ",\"currentEnergy\":" + num(d.currentEnergy);
  out += ",\"currentTailVocalActivity\":" +
         num(d.currentTailVocalActivity);
  out += ",\"nextHeadVocalActivity\":" + num(d.nextHeadVocalActivity);
  out += ",\"nextEnergy\":" + num(d.nextEnergy);
  out += ",\"planRevision\":" + std::to_string(d.planRevision);
  out += "}";
  return out;
}
template <typename Ev>
bool PlanFromEvent(Ev const& ev, std::string& planJson,
                   std::string& planKind, std::string& fallback) {
  if constexpr (requires { ev.transition.hasPlan; }) {
    if (!ev.transition.hasPlan) return false;
    planJson = TransitionPlanJson(ev.transition);
    planKind =
        TransitionKindName(static_cast<int>(ev.transition.kind));
    fallback = TransitionFallbackName(
        static_cast<int>(ev.transition.fallbackReason));
    return true;
  } else {
    (void)ev; (void)planJson; (void)planKind; (void)fallback;
    return false;
  }
}

// Templated so if-constexpr discards branches naming core
// methods that a given header may not declare.
template <typename E>
loma::api::Result ApplyTransitionImpl(E& engine,
                                      std::string const& mode,
                                      double fadeMs, double maxMs,
                                      bool stale) {
  if constexpr (HasSetTransitionMode<E>) {
    const int value = stale ? 0 : TransitionModeValue(mode);
    return engine.setTransitionMode(TransitionModeArg{value},
                                    fadeMs / 1000.0, maxMs / 1000.0);
  } else if constexpr (HasSetTransition<E>) {
    const int value = stale ? 0 : TransitionModeValue(mode);
    return engine.setTransition(TransitionModeArg{value},
                                fadeMs / 1000.0, maxMs / 1000.0);
  } else {
    return engine.setCrossfade(
        mode != "off" && !stale,
        EffectiveCrossfadeSeconds(mode, fadeMs, maxMs));
  }
}
template <typename E>
bool CancelPrepareImpl(E& engine, loma::api::Result& result) {
  if constexpr (HasCancelPrepareNext<E>) {
    result = engine.cancelPrepareNext();
    return result == loma::api::Result::Success ||
           result == loma::api::Result::InProgress;
  } else {
    (void)engine; (void)result;
    return false;
  }
}
template <typename E, typename Store>
void RefreshPlanImpl(E& engine, Store&& store) {
  if constexpr (HasTransitionDiagnostics<E>) {
    auto diag = engine.transitionDiagnostics();
    if (!diag.hasPlan) return;
    store(TransitionPlanJson(diag),
          std::string(
              TransitionKindName(static_cast<int>(diag.kind))));
  } else {
    (void)engine; (void)store;
  }
}

// Caller holds holder.mutex.
std::string CoreModeLocked(EngineHolder const& h) {
  if (h.transitionMode == "off" || h.nextCancelledStale) return "off";
  if (h.transitionMode == "automix" &&
      (!kHasSetTransition || h.transitionPlanKind == "automix-fallback"))
    return "crossfade";
  return h.transitionMode;
}
std::string TransitionJsonLocked(EngineHolder const& h) {
  std::ostringstream out;
  out << "{\"mode\":\"" << JsonEscape(h.transitionMode)
      << "\",\"coreMode\":\"" << JsonEscape(CoreModeLocked(h))
      << "\",\"crossfadeMs\":"
      << static_cast<int64_t>(h.crossfadeMs)
      << ",\"autoMixMaxMs\":"
      << static_cast<int64_t>(h.autoMixMaxMs)
      << ",\"autoMixSupported\":"
      << (kHasSetTransition ? "true" : "false")
      << ",\"state\":\"" << JsonEscape(h.transitionState)
      << "\",\"event\":\"" << JsonEscape(h.transitionEvent)
      << "\",\"eventSeq\":" << h.transitionEventSeq
      << ",\"result\":\"" << JsonEscape(h.transitionResult)
      << "\",\"stage\":\"" << JsonEscape(h.transitionStage)
      << "\",\"message\":\"" << JsonEscape(h.transitionMessage)
      << "\",\"currentTrackId\":\"" << JsonEscape(h.currentTrackId)
      << "\",\"nextTrackId\":\"" << JsonEscape(h.nextTrackId)
      << "\",\"fromTrackId\":\""
      << JsonEscape(h.transitionFromTrackId)
      << "\",\"toTrackId\":\"" << JsonEscape(h.transitionToTrackId)
      << "\",\"generation\":" << h.generation
      << ",\"nextGeneration\":" << h.nextGeneration
      << ",\"positionMillis\":"
      << static_cast<int64_t>(
             h.engine ? h.engine->positionSeconds() * 1000.0 : 0.0)
      << ",\"plan\":" << h.transitionPlanJson << "}";
  return out.str();
}
// Caller holds holder.mutex.
void RecordTransitionLocked(EngineHolder& h, std::string const& event,
                            std::string const& state) {
  h.transitionEvent = event;
  h.transitionState = state;
  ++h.transitionEventSeq;
}
void ClearNextLocked(EngineHolder& h) {
  h.nextTrackId.clear();
  h.nextDurationMs = 0;
  h.nextGeneration = 0;
  h.nextCancelledStale = false;
}
// Push stored settings into the core. Caller must NOT hold
// holder.mutex. No-op success before the engine exists.
loma::api::Result ApplyTransitionToCore() {
  EngineHolder& h = Holder();
  if (!h.engine) return loma::api::Result::Success;
  std::string mode;
  double fadeMs = 0, maxMs = 0;
  bool stale = false;
  {
    std::lock_guard lock(h.mutex);
    mode = h.transitionMode;
    fadeMs = h.crossfadeMs;
    maxMs = h.autoMixMaxMs;
    stale = h.nextCancelledStale;
  }
  return ApplyTransitionImpl(*h.engine, mode, fadeMs, maxMs, stale);
}

void RefreshPlan() {
  EngineHolder& h = Holder();
  if (!h.engine) return;
  RefreshPlanImpl(*h.engine, [&h](std::string planJson,
                                  std::string planKind) {
    std::lock_guard lock(h.mutex);
    h.transitionPlanJson = std::move(planJson);
    h.transitionPlanKind = std::move(planKind);
  });
}

std::string StatusJson(bool didJustFinish) {
  EngineHolder& h = Holder();
  // Snapshot holder fields under the mutex, then query the engine
  // without it: the event callback takes this mutex from engine
  // threads, so holding it across engine calls inverts lock order.
  bool active, ended;
  double durationMs;
  std::string error, errorCode, stage, transitionJson;
  int64_t nativeCode, generation;
  {
    std::lock_guard lock(h.mutex);
    active = h.active;
    ended = h.ended;
    durationMs = h.durationMs;
    error = h.error;
    errorCode = h.errorCode;
    stage = h.stage;
    nativeCode = h.nativeCode;
    generation = h.generation;
    transitionJson = TransitionJsonLocked(h);
  }
  bool loaded = false, playing = false, buffering = false;
  double positionMs = 0, playableMs = 0, volume = 1.0;
  bool muted = false;
  if (h.engine && active) {
    auto state = h.engine->state();
    loaded = error.empty() && state != loma::api::State::Idle &&
             state != loma::api::State::Error;
    playing = state == loma::api::State::Playing ||
              state == loma::api::State::Crossfading;
    buffering = state == loma::api::State::Loading;
    if (state == loma::api::State::Ended) ended = true;
    positionMs = h.engine->positionSeconds() * 1000.0;
    playableMs = positionMs + h.engine->bufferedSeconds() * 1000.0;
    if (durationMs > 0) playableMs = std::min(playableMs, durationMs);
    volume = h.engine->volume();
    muted = h.engine->muted();
  }
  std::ostringstream out;
  out << "{\"isLoaded\":" << (loaded ? "true" : "false")
      << ",\"isPlaying\":" << (playing ? "true" : "false")
      << ",\"isBuffering\":" << (buffering ? "true" : "false")
      << ",\"isLoading\":" << (buffering && !loaded ? "true" : "false")
      << ",\"positionMillis\":" << static_cast<int64_t>(positionMs)
      << ",\"durationMillis\":" << static_cast<int64_t>(durationMs)
      << ",\"playableDurationMillis\":" << static_cast<int64_t>(playableMs)
      << ",\"rate\":1,\"volume\":" << volume
      << ",\"isMuted\":" << (muted ? "true" : "false")
      << ",\"didJustFinish\":" << (didJustFinish ? "true" : "false")
      << ",\"ended\":" << (ended ? "true" : "false")
      << ",\"mediaType\":\"audio\",\"audioEngine\":true"
      << ",\"transition\":" << transitionJson
      << ",\"diagnostic\":{\"engine\":\"loma-audio-engine\""
      << ",\"stage\":\"" << JsonEscape(stage) << "\""
      << ",\"code\":\"" << JsonEscape(errorCode) << "\""
      << ",\"nativeCode\":" << nativeCode
      << ",\"generation\":" << generation << "}";
  if (!error.empty()) {
    out << ",\"error\":\"" << JsonEscape(error) << "\""
        << ",\"errorCode\":\"" << JsonEscape(errorCode) << "\"";
  } else {
    out << ",\"error\":null,\"errorCode\":null";
  }
  out << "}";
  return out.str();
}

} // namespace

extern "C" {

JNIEXPORT jboolean JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeCreate(
    JNIEnv* env, jobject /*thiz*/, jstring ffmpegPath, jstring caFilePath) {
  // The libffmpeg.so launcher reads this to insert -ca_file for
  // https inputs; set before any decoder process can spawn.
  std::string caFile = ToString(env, caFilePath);
  if (!caFile.empty()) setenv("LOMA_FFMPEG_CA_FILE", caFile.c_str(), 1);
  else unsetenv("LOMA_FFMPEG_CA_FILE"); // no stale CA from a prior load
  EngineHolder& h = Holder();
  std::unique_lock lock(h.mutex);
  if (h.engine) return JNI_TRUE;
  std::string path = ToString(env, ffmpegPath);
  if (path.empty()) return JNI_FALSE;
  loma::api::Config config;
  config.ffmpegPath = path;
  // Transition settings chosen before the first load apply
  // from creation; default mode is off (unchanged playback).
  config.crossfadeEnabled =
      h.transitionMode != "off" && !h.nextCancelledStale;
  config.crossfadeSeconds = EffectiveCrossfadeSeconds(
      h.transitionMode, h.crossfadeMs, h.autoMixMaxMs);
  config.prebufferMs = 500;
  config.prebufferTimeoutMs = 20000;
  h.engine = loma::api::createAudioEngine(config);
  h.engine->setEventCallback([](loma::api::Event const& ev) {
    EngineHolder& holder = Holder();
    {
      std::lock_guard lock(holder.mutex);
      {
        std::string planJson, planKind, fallback;
        if (PlanFromEvent(ev, planJson, planKind, fallback)) {
          holder.transitionPlanJson = planJson;
          holder.transitionPlanKind = planKind;
          if (fallback != "none" && holder.transitionStage.empty())
            holder.transitionStage = fallback;
        }
      }
      using loma::api::EventType;
      // Transition events from newer cores; on older cores
      // these are always false and CrossfadeStarted/Completed
      // plus diagnostic stage strings carry the same states.
      // Kotlin's ticker surfaces eventSeq changes to JS.
      if (IsTransitionPlanned(ev.type)) {
        if (!ev.trackId.empty() && ev.trackId != holder.currentTrackId)
          holder.transitionToTrackId = ev.trackId;
        holder.transitionStage = ev.stage;
        {
          std::string planJson, planKind, fallback;
          if (PlanFromEvent(ev, planJson, planKind, fallback) &&
              fallback != "none")
            holder.transitionStage = fallback;
        }
        holder.transitionMessage = ev.message;
        RecordTransitionLocked(holder, "transitionPlanned", "planned");
      } else if (IsTransitionFallback(ev.type)) {
        if (!ev.trackId.empty() && ev.trackId != holder.currentTrackId)
          holder.transitionToTrackId = ev.trackId;
        holder.transitionStage = ev.stage;
        holder.transitionMessage = ev.message;
        holder.transitionResult = "failure";
        RecordTransitionLocked(holder, "transitionFallback",
                               "fallback");
      } else if (IsAutoMixAnalysisCompleted(ev.type)) {
        holder.transitionStage = ev.stage;
        holder.transitionMessage = ev.message;
        RecordTransitionLocked(
            holder, "autoMixAnalysisCompleted",
            holder.transitionState == "idle" ? "preparing"
                                             : holder.transitionState);
      } else if (ev.type == EventType::CrossfadeStarted) {
        holder.transitionFromTrackId = holder.currentTrackId;
        holder.transitionToTrackId = holder.nextTrackId;
        holder.transitionStage = ev.stage;
        holder.suppressNextEnded = true;
        RecordTransitionLocked(holder, "transitionStarted",
                               "crossfading");
      } else if (ev.type == EventType::CrossfadeCompleted) {
        holder.skipRequested = false;
        holder.transitionFromTrackId = holder.currentTrackId;
        holder.transitionToTrackId = holder.nextTrackId;
        holder.transitionStage = ev.stage;
        holder.suppressNextEnded = true;
        holder.ended = false;
        if (!holder.nextTrackId.empty()) {
          holder.currentTrackId = holder.nextTrackId;
          if (holder.nextDurationMs > 0)
            holder.durationMs = holder.nextDurationMs;
          if (holder.nextGeneration)
            holder.generation = holder.nextGeneration;
        }
        ClearNextLocked(holder);
        RecordTransitionLocked(holder, "transitionCompleted",
                               "completed");
      } else if (ev.type == EventType::TrackStarted &&
                 !ev.trackId.empty() &&
                 ev.trackId == holder.nextTrackId &&
                 holder.skipRequested) {
        // skipToNext before the fade: synthesize completion.
        holder.skipRequested = false;
        holder.transitionFromTrackId = holder.currentTrackId;
        holder.transitionToTrackId = holder.nextTrackId;
        holder.ended = false;
        holder.currentTrackId = holder.nextTrackId;
        if (holder.nextDurationMs > 0)
          holder.durationMs = holder.nextDurationMs;
        if (holder.nextGeneration)
          holder.generation = holder.nextGeneration;
        ClearNextLocked(holder);
        RecordTransitionLocked(holder, "transitionCompleted",
                               "completed");
        holder.loadOk = true;
        holder.loadDone = true;
        holder.error.clear();
        holder.errorCode.clear();
      } else if (ev.type == EventType::TrackStarted) {
        if (ev.trackId.empty() || ev.trackId != holder.nextTrackId ||
            holder.transitionState == "completed") {
          holder.loadOk = true;
          holder.loadDone = true;
          holder.error.clear();
          holder.errorCode.clear();
        }
      } else if (ev.type == EventType::SeekCompleted) {
        // Seek clears any prepared next in the core. Record it
        // as a transition event (state idle) so the JS
        // transition listener hears the seek and drops any
        // planned fade it was holding.
        ClearNextLocked(holder);
        holder.transitionFromTrackId.clear();
        holder.transitionToTrackId.clear();
        holder.transitionPlanJson = "null";
        holder.transitionPlanKind.clear();
        RecordTransitionLocked(holder, "seekCompleted", "idle");
        holder.loadOk = true;
        holder.loadDone = true;
        holder.error.clear();
        holder.errorCode.clear();
      } else if (ev.type == EventType::TrackEnded) {
        if (holder.suppressNextEnded) {
          holder.suppressNextEnded = false; // next already playing
        } else {
          holder.ended = true;
        }
      } else if (ev.type == EventType::TrackUnloaded) {
        ClearNextLocked(holder);
        holder.transitionState = "idle";
        holder.transitionFromTrackId.clear();
        holder.transitionToTrackId.clear();
      } else if (ev.type == EventType::Error) {
        // Next-track preparation/transition failures must not
        // kill the playing track: transitionFallback instead.
        const bool nextRelated =
            ev.stage.rfind("device-", 0) != 0 &&
            ((!ev.trackId.empty() &&
              ev.trackId == holder.nextTrackId &&
              ev.trackId != holder.currentTrackId) ||
             ev.stage.find("transition") != std::string::npos ||
             ev.stage.find("automix") != std::string::npos ||
             ev.stage.find("crossfade") != std::string::npos ||
             ev.stage.find("prepare-next") != std::string::npos);
        if (nextRelated) {
          holder.transitionFromTrackId = holder.currentTrackId;
          holder.transitionToTrackId = holder.nextTrackId;
          holder.transitionStage = ev.stage;
          holder.transitionMessage = ev.message;
          holder.transitionResult = "failure";
          ClearNextLocked(holder);
          RecordTransitionLocked(holder, "transitionFallback",
                                 "fallback");
        } else {
        holder.error = "O motor de audio nao conseguiu reproduzir a faixa.";
        // Output-side payload failures (pipe protocol, f32le
        // muxer/encoder or resample filter missing from the
        // FFmpeg binary, or no CA trust store) get their own
        // codes so JS never burns the fresh-URL retry ladder
        // on a failure no URL can fix.
        holder.errorCode = ev.stage == "output-pipe-init"
            ? "AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE"
            : (ev.stage == "output-format-init" ||
               ev.stage == "output-filter-init")
                ? "AUDIO_ENGINE_OUTPUT_FORMAT_UNAVAILABLE"
                : ev.stage == "ca-bundle"
                    ? "AUDIO_ENGINE_CA_UNAVAILABLE"
                    : "AUDIO_ENGINE_LOAD_FAILED";
        holder.stage = ev.stage;
        holder.nativeCode = ev.nativeCode;
        holder.loadOk = false;
        holder.loadDone = true;
        }
      }
    }
    holder.loadCv.notify_all();
  });
  lock.unlock();
  // Newer cores take the full mode (incl. automix) here;
  // older cores already got the mapped crossfade via Config.
  ApplyTransitionToCore();
  return JNI_TRUE;
}

JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeLoad(
    JNIEnv* env, jobject /*thiz*/, jstring trackId, jstring uri,
    jstring headersJson, jdouble positionMs, jdouble durationMs,
    jdouble volume, jboolean muted, jboolean shouldPlay,
    jlong generation) {
  EngineHolder& h = Holder();
  if (!h.engine) {
    {
      std::lock_guard lock(h.mutex);
      h.error = "Motor de audio indisponivel neste build.";
      h.errorCode = "AUDIO_ENGINE_UNAVAILABLE";
      h.stage = "payload";
      h.generation = generation;
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  {
    std::lock_guard lock(h.mutex);
    h.active = true;
    h.ended = false;
    h.loadDone = false;
    h.loadOk = false;
    ++h.seekSeq; // supersede any pending seek waiter
    h.error.clear();
    h.errorCode.clear();
    h.stage.clear();
    h.nativeCode = 0;
    h.generation = generation;
    h.durationMs = durationMs;
    // Core load() clears any prepared next; settings persist.
    h.currentTrackId = ToString(env, trackId);
    if (h.currentTrackId.empty()) h.currentTrackId = "current";
    ClearNextLocked(h);
    h.transitionState = "idle";
    h.transitionEvent.clear();
    h.transitionResult.clear();
    h.transitionStage.clear();
    h.transitionMessage.clear();
    h.transitionFromTrackId.clear();
    h.transitionToTrackId.clear();
    h.suppressNextEnded = false;
    h.skipRequested = false;
    h.transitionPlanJson = "null";
    h.transitionPlanKind.clear();
  }
  h.loadCv.notify_all(); // wake a superseded seek waiter
  ApplyTransitionToCore();
  h.engine->setVolume(volume);
  h.engine->setMuted(muted == JNI_TRUE);
  loma::api::Track track;
  track.id = ToString(env, trackId);
  if (track.id.empty()) track.id = "current";
  track.input = ToString(env, uri);
  track.headers = ParseHeaders(ToString(env, headersJson));
  track.durationSeconds = durationMs / 1000.0;
  track.startSeconds = std::max(0.0, positionMs) / 1000.0;
  track.playOnLoad = shouldPlay == JNI_TRUE;
  if (h.engine->load(track) == loma::api::Result::Failure) {
    {
      std::lock_guard lock(h.mutex);
      h.active = false;
      h.error = "O motor de audio recusou a faixa.";
      h.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
      h.stage = "load";
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  {
    std::unique_lock lock(h.mutex);
    h.loadCv.wait_for(lock, std::chrono::seconds(25), [&] {
      return h.loadDone ||
             h.engine->state() == loma::api::State::Paused ||
             h.engine->state() == loma::api::State::Ready;
    });
    if (h.error.empty() &&
        (h.loadOk || h.engine->state() == loma::api::State::Paused ||
         h.engine->state() == loma::api::State::Ready ||
         h.engine->state() == loma::api::State::Playing)) {
      h.loadOk = true;
    } else {
      h.active = false;
      if (h.error.empty()) {
        h.error = "O motor de audio demorou demais para abrir a faixa.";
        h.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
        h.stage = "prebuffer-timeout";
      }
    }
  }
  if (!h.loadOk) h.engine->unload();
  return env->NewStringUTF(StatusJson(false).c_str());
}

JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativePlay(JNIEnv* env, jobject) {
  if (Holder().engine) Holder().engine->play();
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativePause(JNIEnv* env, jobject) {
  if (Holder().engine) Holder().engine->pause();
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeStop(JNIEnv* env, jobject) {
  EngineHolder& h = Holder();
  if (h.engine) {
    h.engine->pause();
    h.engine->seekTo(0); // seek clears prepared next
    {
      std::lock_guard lock(h.mutex);
      h.ended = false;
      ClearNextLocked(h);
      h.transitionState = "idle";
      h.suppressNextEnded = false;
    }
    ApplyTransitionToCore();
  }
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeUnload(JNIEnv* env, jobject) {
  EngineHolder& h = Holder();
  if (h.engine) h.engine->unload();
  {
    std::lock_guard lock(h.mutex);
    ++h.seekSeq; // supersede any pending seek waiter
    h.active = false;
    h.ended = false;
    h.error.clear();
    h.errorCode.clear();
    h.durationMs = 0;
    h.currentTrackId.clear();
    ClearNextLocked(h);
    h.transitionState = "idle";
    h.transitionFromTrackId.clear();
    h.transitionToTrackId.clear();
    h.suppressNextEnded = false;
  }
  h.loadCv.notify_all(); // wake a superseded seek waiter
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeSeekTo(
    JNIEnv* env, jobject, jdouble positionMs) {
  EngineHolder& h = Holder();
  if (!h.engine) return env->NewStringUTF(StatusJson(false).c_str());
  uint64_t mySeq = 0;
  {
    std::lock_guard lock(h.mutex);
    h.ended = false;
    h.loadDone = false;
    h.loadOk = false;
    ClearNextLocked(h); // core seek clears prepared next
    if (h.transitionState != "completed")
      h.transitionState = "idle";
    h.suppressNextEnded = false;
    mySeq = ++h.seekSeq;
  }
  h.loadCv.notify_all(); // wake a superseded seek waiter
  const auto result =
      h.engine->seekTo(std::max(0.0, positionMs) / 1000.0);
  ApplyTransitionToCore();
  if (result == loma::api::Result::Failure ||
      result == loma::api::Result::InvalidState) {
    {
      std::lock_guard lock(h.mutex);
      if (h.seekSeq == mySeq) {
        h.error = "O motor de audio recusou o seek.";
        h.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
        h.stage = "seek";
      }
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  // Wait like nativeLoad does: SeekCompleted/TrackStarted
  // (loadOk) or an Error event (loadDone, error fields set)
  // ends the wait; a newer seek/load/unload supersedes it via
  // seekSeq so this call never waits on another operation.
  // StatusJson carries the real position either way.
  std::unique_lock lock(h.mutex);
  const bool done =
      h.loadCv.wait_for(lock, std::chrono::seconds(25), [&] {
        return h.loadDone || h.seekSeq != mySeq;
      });
  const bool superseded = h.seekSeq != mySeq;
  if (!done && !superseded) {
    // Timeout: old audio keeps playing in the core (no unload,
    // unlike load); surface the failure and let a late
    // SeekCompleted clear it.
    h.error = "O motor de audio demorou demais no seek.";
    h.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
    h.stage = "seek-timeout";
  } else if (done && !superseded && !h.loadOk && h.error.empty()) {
    h.error = "O motor de audio nao conseguiu fazer o seek.";
    h.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
    h.stage = "seek";
  }
  lock.unlock();
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeSetVolume(
    JNIEnv* env, jobject, jdouble volume) {
  if (Holder().engine) Holder().engine->setVolume(volume);
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeSetMuted(
    JNIEnv* env, jobject, jboolean muted) {
  if (Holder().engine) Holder().engine->setMuted(muted == JNI_TRUE);
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeSetTransitionMode(
    JNIEnv* env, jobject, jstring mode, jdouble crossfadeMs,
    jdouble autoMixMaxMs) {
  EngineHolder& h = Holder();
  const std::string normalized =
      NormalizeTransitionMode(ToString(env, mode));
  if (normalized.empty() || !ValidTransitionMs(crossfadeMs) ||
      !ValidTransitionMs(autoMixMaxMs)) {
    {
      std::lock_guard lock(h.mutex);
    h.transitionResult = "failure";
    h.transitionStage = "transition-mode";
    h.transitionMessage = "Modo de transicao invalido.";
      RecordTransitionLocked(h, "transitionFallback",
                             h.transitionState);
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  std::string previousMode;
  double previousFadeMs = 0, previousMaxMs = 0;
  {
    std::lock_guard lock(h.mutex);
    previousMode = h.transitionMode;
    previousFadeMs = h.crossfadeMs;
    previousMaxMs = h.autoMixMaxMs;
    h.transitionMode = normalized;
    h.crossfadeMs = ClampTransitionMs(crossfadeMs);
    h.autoMixMaxMs = ClampTransitionMs(autoMixMaxMs);
  }
  // No engine yet is success: settings apply on creation/load.
  const auto result = ApplyTransitionToCore();
  const bool failed = result == loma::api::Result::Failure ||
                      result == loma::api::Result::InvalidState;
  {
    std::lock_guard lock(h.mutex);
    if (failed) {
      h.transitionMode = previousMode;
      h.crossfadeMs = previousFadeMs;
      h.autoMixMaxMs = previousMaxMs;
      h.transitionResult = ResultName(result);
      h.transitionStage = "transition-mode";
      h.transitionMessage = "O motor recusou o modo de transicao.";
      RecordTransitionLocked(h, "transitionFallback",
                             h.transitionState);
    } else {
      h.transitionResult = ResultName(result);
      h.transitionStage =
          normalized == "automix" && !kHasSetTransition
              ? "automix-fallback-crossfade"
              : "transition-mode";
      h.transitionMessage =
          normalized == "automix" && !kHasSetTransition
              ? "AutoMix sem suporte no nucleo atual; usando "
                "crossfade fixo."
              : "";
      RecordTransitionLocked(h, "transitionModeChanged",
                             h.transitionState);
    }
  }
  if (failed) ApplyTransitionToCore(); // restore previous
  RefreshPlan();
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativePrepareNext(
    JNIEnv* env, jobject, jstring trackId, jstring uri,
    jstring headersJson, jdouble durationMs, jlong generation) {
  EngineHolder& h = Holder();
  const std::string id = ToString(env, trackId);
  const std::string input = ToString(env, uri);
  bool active = false;
  {
    std::lock_guard lock(h.mutex);
    active = h.active && h.engine != nullptr;
  }
  if (!active || input.empty()) {
    {
      std::lock_guard lock(h.mutex);
    h.transitionResult = input.empty() ? "failure" : "invalid-state";
    h.transitionStage = "prepare-next";
    h.transitionMessage = input.empty()
        ? "Proxima faixa sem URI."
        : "Nenhuma faixa atual para preparar a transicao.";
    h.transitionToTrackId = id;
      RecordTransitionLocked(h, "transitionFallback", "fallback");
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  {
    std::lock_guard lock(h.mutex);
    h.nextTrackId = id.empty() ? "next" : id;
    h.nextDurationMs = durationMs;
    h.nextGeneration = generation;
    h.nextCancelledStale = false; // latest wins replaces deck
    h.transitionFromTrackId = h.currentTrackId;
    h.transitionToTrackId = h.nextTrackId;
    h.transitionStage = "prepare-next";
    h.transitionMessage.clear();
    RecordTransitionLocked(h, "nextPreparing", "preparing");
  }
  ApplyTransitionToCore();
  loma::api::Track track;
  track.id = id.empty() ? "next" : id;
  track.input = input;
  track.headers = ParseHeaders(ToString(env, headersJson));
  track.durationSeconds = durationMs / 1000.0;
  track.startSeconds = 0;
  track.playOnLoad = true;
  const auto result = h.engine->prepareNext(track);
  {
    std::lock_guard lock(h.mutex);
    h.transitionResult = ResultName(result);
    if (result == loma::api::Result::Failure ||
        result == loma::api::Result::InvalidState) {
      h.transitionStage = "prepare-next";
      h.transitionMessage =
          "O motor recusou preparar a proxima faixa.";
      ClearNextLocked(h);
      RecordTransitionLocked(h, "transitionFallback", "fallback");
    }
  }
  RefreshPlan();
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeSkipToNext(
    JNIEnv* env, jobject) {
  EngineHolder& h = Holder();
  bool canSkip = false;
  {
    std::lock_guard lock(h.mutex);
    canSkip = h.active && h.engine != nullptr &&
              !h.nextTrackId.empty();
    if (canSkip) {
      h.skipRequested = true;
      h.suppressNextEnded = true;
      h.transitionResult = "in-progress";
      h.transitionStage = "skip-to-next";
    }
  }
  if (!canSkip) {
    {
      std::lock_guard lock(h.mutex);
      h.transitionResult = "invalid-state";
      h.transitionStage = "skip-to-next";
      h.transitionMessage = "Nenhuma proxima faixa preparada.";
      RecordTransitionLocked(h, "transitionFallback",
                             h.transitionState);
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  const auto result = h.engine->skipToNext();
  {
    std::lock_guard lock(h.mutex);
    h.transitionResult = ResultName(result);
    if (result == loma::api::Result::Failure ||
        result == loma::api::Result::InvalidState) {
      h.skipRequested = false;
      h.suppressNextEnded = false;
      h.transitionMessage =
          "O motor recusou avancar para a proxima faixa.";
      RecordTransitionLocked(h, "transitionFallback",
                             h.transitionState);
    }
  }
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeCancelPrepareNext(
    JNIEnv* env, jobject) {
  EngineHolder& h = Holder();
  bool hadNext = false;
  bool wasCrossfading = false;
  {
    std::lock_guard lock(h.mutex);
    hadNext = !h.nextTrackId.empty() ||
              h.transitionState == "preparing" ||
              h.transitionState == "planned" ||
              h.transitionState == "crossfading";
    wasCrossfading = h.transitionState == "crossfading";
    h.transitionToTrackId = h.nextTrackId;
  }
  auto result = loma::api::Result::Success;
  bool coreCancelled = false;
  if (h.engine && hadNext)
    coreCancelled = CancelPrepareImpl(*h.engine, result);
  if ((wasCrossfading ||
       result == loma::api::Result::InvalidState) &&
      !coreCancelled) {
    // Fade already sounding (core InvalidState also covers the
    // race where it started before the bridge recorded
    // "crossfading"); keep state so completion advances once.
    {
      std::lock_guard lock(h.mutex);
    h.transitionResult = "invalid-state";
    h.transitionStage = "cancel-prepare-next";
    h.transitionMessage =
        "Transicao ja em andamento; cancelamento ignorado.";
      RecordTransitionLocked(h, "transitionFallback", "crossfading");
    }
    return env->NewStringUTF(StatusJson(false).c_str());
  }
  {
    std::lock_guard lock(h.mutex);
    if (hadNext && !coreCancelled) {
      // Older core keeps the deck: disable the fade until
      // prepareNext/load/seek replaces or drops it.
      h.nextCancelledStale = true;
      result = loma::api::Result::Success;
    }
    h.nextTrackId.clear();
    h.nextDurationMs = 0;
    h.nextGeneration = 0;
    h.suppressNextEnded = false;
    h.transitionPlanJson = "null";
    h.transitionPlanKind.clear();
    h.transitionResult = ResultName(result);
    h.transitionStage = "cancel-prepare-next";
    h.transitionMessage =
        hadNext && !coreCancelled && !kHasCancelPrepareNext
            ? "Cancelamento emulado: fade desativado ate a "
              "proxima preparacao."
            : "";
    RecordTransitionLocked(h, "prepareNextCancelled", "cancelled");
  }
  if (hadNext && !coreCancelled) ApplyTransitionToCore();
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeStatusJson(
    JNIEnv* env, jobject, jboolean didJustFinish) {
  return env->NewStringUTF(StatusJson(didJustFinish == JNI_TRUE).c_str());
}

} // extern "C"
