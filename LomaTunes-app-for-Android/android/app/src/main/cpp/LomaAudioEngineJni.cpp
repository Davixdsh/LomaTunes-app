// JNI bridge for the shared LomaAudioEngine core (Android).
// Testing opt-in only; Kotlin module owns audio focus, the
// foreground service and JS events. No Java callback is invoked
// from engine threads: Kotlin polls nativeStatusJson() on its
// ticker and detects track end from the state field.
//
// Decoder payload: the engine spawns FFmpeg from
// nativeLibraryDir/libffmpeg.so (the only exec-allowed location
// for bundled binaries). No such payload ships yet: in Testing
// the engine is the ONLY audio mechanism, so loads surface
// AUDIO_ENGINE_UNAVAILABLE (stage=payload) instead of falling
// back to ExoPlayer, until Davi stages an LGPL FFmpeg build per
// ABI. W^X policy on targetSdk 34 may still block exec;
// real-device proof required.
#include <jni.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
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
  bool active = false;
  bool ended = false;
  std::string error;
  std::string errorCode;
  std::string stage;
  int64_t nativeCode = 0;
  int64_t generation = 0;
  double durationMs = 0;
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

std::string StatusJson(bool didJustFinish) {
  EngineHolder& h = Holder();
  std::lock_guard lock(h.mutex);
  bool loaded = false, playing = false, buffering = false, ended = h.ended;
  double positionMs = 0, playableMs = 0, volume = 1.0;
  bool muted = false;
  if (h.engine && h.active) {
    auto state = h.engine->state();
    loaded = h.error.empty() && state != loma::api::State::Idle &&
             state != loma::api::State::Error;
    playing = state == loma::api::State::Playing;
    buffering = state == loma::api::State::Loading;
    if (state == loma::api::State::Ended) ended = true;
    positionMs = h.engine->positionSeconds() * 1000.0;
    playableMs = positionMs + h.engine->bufferedSeconds() * 1000.0;
    if (h.durationMs > 0) playableMs = std::min(playableMs, h.durationMs);
    volume = h.engine->volume();
    muted = h.engine->muted();
  }
  std::ostringstream out;
  out << "{\"isLoaded\":" << (loaded ? "true" : "false")
      << ",\"isPlaying\":" << (playing ? "true" : "false")
      << ",\"isBuffering\":" << (buffering ? "true" : "false")
      << ",\"isLoading\":" << (buffering && !loaded ? "true" : "false")
      << ",\"positionMillis\":" << static_cast<int64_t>(positionMs)
      << ",\"durationMillis\":" << static_cast<int64_t>(h.durationMs)
      << ",\"playableDurationMillis\":" << static_cast<int64_t>(playableMs)
      << ",\"rate\":1,\"volume\":" << volume
      << ",\"isMuted\":" << (muted ? "true" : "false")
      << ",\"didJustFinish\":" << (didJustFinish ? "true" : "false")
      << ",\"ended\":" << (ended ? "true" : "false")
      << ",\"mediaType\":\"audio\",\"audioEngine\":true"
      << ",\"diagnostic\":{\"engine\":\"loma-audio-engine\""
      << ",\"stage\":\"" << JsonEscape(h.stage) << "\""
      << ",\"code\":\"" << JsonEscape(h.errorCode) << "\""
      << ",\"nativeCode\":" << h.nativeCode
      << ",\"generation\":" << h.generation << "}";
  if (!h.error.empty()) {
    out << ",\"error\":\"" << JsonEscape(h.error) << "\""
        << ",\"errorCode\":\"" << JsonEscape(h.errorCode) << "\"";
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
    JNIEnv* env, jobject /*thiz*/, jstring ffmpegPath) {
  EngineHolder& h = Holder();
  std::lock_guard lock(h.mutex);
  if (h.engine) return JNI_TRUE;
  std::string path = ToString(env, ffmpegPath);
  if (path.empty()) return JNI_FALSE;
  loma::api::Config config;
  config.ffmpegPath = path;
  config.crossfadeEnabled = false; // LomaMix stays visual-only
  config.prebufferMs = 500;
  config.prebufferTimeoutMs = 20000;
  h.engine = loma::api::createAudioEngine(config);
  h.engine->setEventCallback([](loma::api::Event const& ev) {
    EngineHolder& holder = Holder();
    {
      std::lock_guard lock(holder.mutex);
      using loma::api::EventType;
      if (ev.type == EventType::TrackStarted ||
          ev.type == EventType::SeekCompleted) {
        holder.loadOk = true;
        holder.loadDone = true;
        holder.error.clear();
        holder.errorCode.clear();
      } else if (ev.type == EventType::TrackEnded) {
        holder.ended = true;
      } else if (ev.type == EventType::Error) {
        holder.error = "O motor de audio nao conseguiu reproduzir a faixa.";
        holder.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
        holder.stage = ev.stage;
        holder.nativeCode = ev.nativeCode;
        holder.loadOk = false;
        holder.loadDone = true;
      }
    }
    holder.loadCv.notify_all();
  });
  return JNI_TRUE;
}

JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeLoad(
    JNIEnv* env, jobject /*thiz*/, jstring uri, jstring headersJson,
    jdouble positionMs, jdouble durationMs, jdouble volume,
    jboolean muted, jboolean shouldPlay, jlong generation) {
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
    h.error.clear();
    h.errorCode.clear();
    h.stage.clear();
    h.nativeCode = 0;
    h.generation = generation;
    h.durationMs = durationMs;
  }
  h.engine->setVolume(volume);
  h.engine->setMuted(muted == JNI_TRUE);
  loma::api::Track track;
  track.id = "current";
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
    h.engine->seekTo(0);
    std::lock_guard lock(h.mutex);
    h.ended = false;
  }
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeUnload(JNIEnv* env, jobject) {
  EngineHolder& h = Holder();
  if (h.engine) h.engine->unload();
  {
    std::lock_guard lock(h.mutex);
    h.active = false;
    h.ended = false;
    h.error.clear();
    h.errorCode.clear();
    h.durationMs = 0;
  }
  return env->NewStringUTF(StatusJson(false).c_str());
}
JNIEXPORT jstring JNICALL
Java_com_lomatunes_app_LomaAudioEngineModule_nativeSeekTo(
    JNIEnv* env, jobject, jdouble positionMs) {
  EngineHolder& h = Holder();
  if (h.engine) {
    {
      std::lock_guard lock(h.mutex);
      h.ended = false;
    }
    h.engine->seekTo(std::max(0.0, positionMs) / 1000.0);
  }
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
Java_com_lomatunes_app_LomaAudioEngineModule_nativeStatusJson(
    JNIEnv* env, jobject, jboolean didJustFinish) {
  return env->NewStringUTF(StatusJson(didJustFinish == JNI_TRUE).c_str());
}

} // extern "C"
