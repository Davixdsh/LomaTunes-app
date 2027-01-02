#include "pch.h"
#include "AudioEngineFacade.h"
#include "PlayerLog.h"

#include "LomaAudioEngineApi.hpp"

#include <audioclient.h>
#include <mmdeviceapi.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace lomatunes {
namespace {

std::string NarrowPath(std::wstring const& value) {
  if (value.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1, nullptr, 0,
                                 nullptr, nullptr);
  if (size <= 1) return {};
  std::string out(static_cast<size_t>(size - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1, out.data(), size,
                      nullptr, nullptr);
  return out;
}

// Inverse of NarrowPath: paths travel as UTF-8 std::string and
// must widen through CP_UTF8. Byte-wise widening corrupts any
// non-ASCII install path (accented user name) into a path that
// does not exist, so validation silently probed nothing.
std::wstring WidenPath(std::string const& value) {
  if (value.empty()) return {};
  int size = MultiByteToWideChar(CP_UTF8, 0, value.c_str(), -1, nullptr, 0);
  if (size <= 1) return {};
  std::wstring out(static_cast<size_t>(size - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, value.c_str(), -1, out.data(), size);
  return out;
}

// Bundled FFmpeg: <app>\ffmpeg\ffmpeg.exe (installer payload, same
// binary the videoclip remux spawns). LOMATUNES_FFMPEG overrides,
// mirroring the license notice shipped in that folder.
bool g_ffmpegFromEnv = false;
std::string BundledFfmpegPath() {
  wchar_t env[MAX_PATH]{};
  DWORD envLen = GetEnvironmentVariableW(L"LOMATUNES_FFMPEG_PATH", env, MAX_PATH);
  if (envLen > 0 && envLen < MAX_PATH) {
    g_ffmpegFromEnv = true;
    return NarrowPath(env);
  }
  g_ffmpegFromEnv = false;
  wchar_t exe[MAX_PATH]{};
  if (!GetModuleFileNameW(nullptr, exe, MAX_PATH)) return {};
  std::wstring path(exe);
  auto slash = path.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return {};
  path = path.substr(0, slash) + L"\\ffmpeg\\ffmpeg.exe";
  if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) return {};
  return NarrowPath(path);
}

// Run ffmpeg -version/-protocols capturing output (bounded),
// for the runtime validation log of the ACTUAL selected binary.
std::string CaptureFfmpegOutput(std::string const& exe,
                                std::wstring const& args) {
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
  HANDLE readPipe = nullptr, writePipe = nullptr;
  if (!CreatePipe(&readPipe, &writePipe, &sa, 0)) return {};
  SetHandleInformation(readPipe, HANDLE_FLAG_INHERIT, 0);
  std::wstring cmdline = L"\"" + WidenPath(exe) + L"\" " + args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdOutput = writePipe;
  si.hStdError = writePipe;
  si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  PROCESS_INFORMATION pi{};
  const BOOL ok = CreateProcessW(nullptr, cmdline.data(), nullptr, nullptr,
                                 TRUE, CREATE_NO_WINDOW, nullptr, nullptr,
                                 &si, &pi);
  CloseHandle(writePipe);
  if (!ok) { CloseHandle(readPipe); return {}; }
  std::string out;
  char buf[4096];
  DWORD got = 0;
  while (out.size() < 16384 &&
         ReadFile(readPipe, buf, sizeof(buf), &got, nullptr) && got > 0)
    out.append(buf, got);
  CloseHandle(readPipe);
  WaitForSingleObject(pi.hProcess, 5000);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  for (char& c : out)
    if (c == '\n' || c == '\r' || c == '\t') c = ' ';
  return out;
}

std::string HrHex(int64_t hr) {
  char buf[16]{};
  std::snprintf(buf, sizeof(buf), "0x%08X",
                static_cast<unsigned>(static_cast<uint32_t>(hr)));
  return buf;
}

// ---- Transition bridge ----------------------------------------
// JS-facing contract: setTransitionMode(mode, crossfadeMs, transitionId),
// mode off|crossfade; the core runs exactly that.
std::string NormalizeTransitionMode(std::string mode) {
  std::string out;
  for (char c : mode) {
    if (c == '-' || c == '_' || c == ' ') continue;
    out += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
  }
  if (out == "off" || out == "none" || out == "disabled") return "off";
  if (out == "crossfade") return "crossfade";
  return {};
}

// Audit token: ids/reasons only, never URLs/headers/tokens.
std::string AuditToken(std::string const& value) {
  std::string out;
  for (char c : value) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '.' || c == '_' ||
                    c == '-' || c == ':' || c == '+';
    out += ok ? c : '_';
    if (out.size() >= 64) break;
  }
  return out.empty() ? std::string("none") : out;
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
double ClampTransitionMs(double value) {
  return std::min(value, 60000.0);
}

// Transition plan diagnostics: plan JSON rides inside the
// transition object as "plan" (null until a plan exists).
std::string TransitionPlanJson(
    loma::api::TransitionDiagnostics const& d) {
  if (!d.hasPlan) return "null";
  auto num = [](double v) { return std::to_string(v); };
  std::string out = "{\"hasPlan\":true,\"valid\":";
  out += d.validPlan ? "true" : "false";
  out += ",\"validPlan\":";
  out += d.validPlan ? "true" : "false";
  out += ",\"kind\":\"";
  out += loma::api::toString(d.kind);
  out += "\",\"fallbackReason\":\"";
  out += loma::api::toString(d.fallbackReason);
  out += "\",\"fadeSeconds\":" + num(d.fadeSeconds);
  out += ",\"startInSeconds\":" + num(d.startInSeconds);
  out += ",\"exitSeconds\":" + num(d.exitSeconds);
  out += ",\"entrySeconds\":" + num(d.entrySeconds);
  out += ",\"planRevision\":" + std::to_string(d.planRevision);
  out += "}";
  return out;
}
bool PlanFromEvent(loma::api::Event const& ev, std::string& planJson,
                   std::string& planKind, std::string& fallback) {
  if (!ev.transition.hasPlan) return false;
  planJson = TransitionPlanJson(ev.transition);
  planKind = loma::api::toString(ev.transition.kind);
  fallback = loma::api::toString(ev.transition.fallbackReason);
  return true;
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
          std::snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

}  // namespace

WasapiProbeResult AudioEngineFacade::ProbeWasapiShared() {
  WasapiProbeResult out;
  out.step = "co-initialize";
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  const bool coOwned = SUCCEEDED(hr); // S_FALSE: already init, still ours to balance
  if (FAILED(hr) && hr != RPC_E_CHANGED_MODE) {
    out.hr = static_cast<uint32_t>(hr);
    return out;
  }
  IMMDeviceEnumerator* enumerator = nullptr;
  IMMDevice* device = nullptr;
  IAudioClient* client = nullptr;
  WAVEFORMATEX* mixFormat = nullptr;
  out.step = "create-enumerator";
  hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr,
                        CLSCTX_ALL, __uuidof(IMMDeviceEnumerator),
                        reinterpret_cast<void**>(&enumerator));
  if (SUCCEEDED(hr)) {
    out.step = "default-endpoint";
    hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
  }
  if (SUCCEEDED(hr)) {
    out.step = "activate-audio-client";
    hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                          reinterpret_cast<void**>(&client));
  }
  if (SUCCEEDED(hr)) {
    out.step = "get-mix-format";
    hr = client->GetMixFormat(&mixFormat);
  }
  if (SUCCEEDED(hr)) {
    out.step = "initialize-shared";
    // Shared mode only, 1 s buffer, engine mix format: the same
    // shape miniaudio's WASAPI backend requests. Renders nothing.
    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
            AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        10000000, 0, mixFormat, nullptr);
  }
  if (SUCCEEDED(hr)) {
    out.step = "start";
    hr = client->Start();
    if (SUCCEEDED(hr)) client->Stop();
  }
  if (SUCCEEDED(hr)) {
    out.ok = true;
    out.step = "ok";
    out.hr = 0;
  } else {
    out.hr = static_cast<uint32_t>(hr); // step already names it
  }
  if (mixFormat) CoTaskMemFree(mixFormat);
  if (client) client->Release();
  if (device) device->Release();
  if (enumerator) enumerator->Release();
  if (coOwned) CoUninitialize();
  return out;
}

struct AudioEngineFacade::Impl {
  std::unique_ptr<loma::api::IAudioEngine> engine;
  std::mutex mutex;
  std::condition_variable loadCv;
  bool loadDone = false;
  bool loadOk = false;
  // Seek waiter generation: a newer seek/load/unload bumps it
  // so a superseded SeekTo stops waiting instead of timing out
  // on (or claiming) the newer operation's completion.
  uint64_t seekSeq = 0;
  bool active = false;
  bool ended = false;
  std::string error;
  std::string errorCode;
  std::string stage;
  int64_t nativeCode = 0;
  int64_t nativeHr = 0;
  std::string message;
  uint64_t generation = 0;
  double durationMs = 0;
  // Transition bridge state (see AudioEngineStatus). Settings
  // survive load/unload; per-track fields reset on load.
  std::string transitionMode = "off";
  double crossfadeMs = 0;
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
  uint64_t nextGeneration = 0;
  // Crossfade audit correlation for the prepared pair.
  std::string nextTransitionId;
  std::string nextAuditReason;
  // While this is set the core fade stays disabled so a
  // cancelled track can never sound. Cleared by prepareNext
  // (latest wins replaces the deck) and by load/seek/unload
  // (the core drops the prepared next itself).
  bool nextCancelledStale = false;
  // The outgoing TrackEnded that follows a completed
  // transition must not report didJustFinish: the next track
  // is already playing and JS advances on transitionCompleted.
  bool suppressNextEnded = false;
  bool skipRequested = false;
  std::string transitionPlanJson = "null";
  std::string transitionPlanKind;
  std::function<void(bool)> callback;
  std::function<void(std::string)> transitionCallback;
  std::atomic<bool> tickerStop{false};
  std::thread ticker;

  ~Impl() {
    tickerStop = true;
    if (ticker.joinable()) ticker.join();
    if (engine) engine->shutdown();
  }

  // What the core actually runs for the requested mode.
  std::string CoreModeLocked() const {
    if (transitionMode == "off" || nextCancelledStale) return "off";
    return "crossfade";
  }

  std::string TransitionJsonLocked() const {
    std::string out = "{\"mode\":\"" + JsonEscape(transitionMode) +
        "\",\"coreMode\":\"" + JsonEscape(CoreModeLocked()) +
        "\",\"crossfadeMs\":" + std::to_string(
            static_cast<int64_t>(crossfadeMs)) +
        ",\"state\":\"" + JsonEscape(transitionState) +
        "\",\"event\":\"" + JsonEscape(transitionEvent) +
        "\",\"eventSeq\":" + std::to_string(transitionEventSeq) +
        ",\"result\":\"" + JsonEscape(transitionResult) +
        "\",\"stage\":\"" + JsonEscape(transitionStage) +
        "\",\"message\":\"" + JsonEscape(transitionMessage) +
        "\",\"currentTrackId\":\"" + JsonEscape(currentTrackId) +
        "\",\"nextTrackId\":\"" + JsonEscape(nextTrackId) +
        "\",\"fromTrackId\":\"" + JsonEscape(transitionFromTrackId) +
        "\",\"toTrackId\":\"" + JsonEscape(transitionToTrackId) +
        "\",\"generation\":" + std::to_string(generation) +
        ",\"nextGeneration\":" + std::to_string(nextGeneration) +
        ",\"plan\":" + transitionPlanJson + "}";
    return out;
  }

  // Caller holds mutex. Every recorded event bumps eventSeq so
  // JS can dedupe the status-embedded copy against the
  // dedicated onTransition event.
  void RecordTransitionLocked(std::string const& event,
                              std::string const& state) {
    transitionEvent = event;
    transitionState = state;
    ++transitionEventSeq;
  }

  void EmitTransition() {
    std::function<void(std::string)> cb;
    std::string json;
    {
      std::lock_guard lock(mutex);
      cb = transitionCallback;
      json = TransitionJsonLocked();
    }
    if (cb) cb(std::move(json));
  }

  void ClearNextLocked() {
    nextTrackId.clear();
    nextDurationMs = 0;
    nextGeneration = 0;
    nextTransitionId.clear();
    nextAuditReason.clear();
    nextCancelledStale = false;
  }

  // Push the stored settings into the core. Caller must NOT
  // hold mutex (engine commands serialize on its control
  // thread; the event callback takes mutex). No-op success
  // before the engine exists: settings apply on creation.
  // auditId labels the core set-mode audit lines; empty
  // falls back to the latest requested pair id.
  loma::api::Result ApplyTransitionToCore(
      std::string const& auditId = {}) {
    if (!engine) return loma::api::Result::Success;
    std::string mode;
    double fadeMs = 0;
    bool stale = false;
    std::string tx = auditId;
    {
      std::lock_guard lock(mutex);
      mode = transitionMode;
      fadeMs = crossfadeMs;
      stale = nextCancelledStale;
      if (tx.empty()) tx = nextTransitionId;
    }
    // A stale cancelled deck must not fade.
    const auto coreMode = (mode == "off" || stale)
                              ? loma::api::TransitionMode::Off
                              : loma::api::TransitionMode::Crossfade;
    return engine->setTransitionMode(coreMode, fadeMs / 1000.0, tx);
  }

  // Pull the latest plan snapshot from the core (commands);
  // events also carry it. Caller must NOT hold mutex.
  void RefreshPlan() {
    if (!engine) return;
    const auto diag = engine->transitionDiagnostics();
    if (!diag.hasPlan) return;
    std::lock_guard lock(mutex);
    transitionPlanJson = TransitionPlanJson(diag);
    transitionPlanKind = loma::api::toString(diag.kind);
  }

  bool EnsureEngine() {
    if (engine) return true;
    std::string ffmpeg = BundledFfmpegPath();
    if (ffmpeg.empty()) return false;
    {
      // Validate the binary actually selected (env override vs
      // bundled): version + protocols; https (input) and pipe
      // (stdout PCM output) presence is the PROTOCOL_NOT_FOUND
      // root-cause check.
      WIN32_FILE_ATTRIBUTE_DATA attrs{};
      const std::wstring wide = WidenPath(ffmpeg);
      uint64_t size = 0;
      if (GetFileAttributesExW(wide.c_str(), GetFileExInfoStandard,
                               &attrs))
        size = (static_cast<uint64_t>(attrs.nFileSizeHigh) << 32) |
               attrs.nFileSizeLow;
      const std::string version =
          CaptureFfmpegOutput(ffmpeg, L"-hide_banner -version");
      const std::string protocols =
          CaptureFfmpegOutput(ffmpeg, L"-hide_banner -protocols");
      const std::string formats =
          CaptureFfmpegOutput(ffmpeg, L"-hide_banner -formats");
      // CaptureFfmpegOutput flattens newlines to spaces, so a
      // protocol is a space-delimited token. https is the input
      // side, pipe the stdout-PCM output side; both missing
      // shapes previously hid behind one PROTOCOL_NOT_FOUND.
      auto hasProtocol = [&protocols](const char* name) {
        return protocols.find(" " + std::string(name) + " ") !=
               std::string::npos;
      };
      player_log::Write(
          "audio_engine event=ffmpeg_validate origin=" +
          std::string(g_ffmpegFromEnv ? "env" : "bundled") +
          " path=" + ffmpeg + " size=" + std::to_string(size) +
          " https=" + (hasProtocol("https") ? "true" : "false") +
          " pipe=" + (hasProtocol("pipe") ? "true" : "false") +
          " f32le=" +
          (formats.find(" f32le ") != std::string::npos ? "true"
                                                         : "false") +
          " version=" + version.substr(0, 160));
    }
    loma::api::Config config;
    config.ffmpegPath = ffmpeg;
    {
      // Transition settings chosen before the first load apply
      // from creation; default mode is off (unchanged playback).
      std::lock_guard lock(mutex);
      config.crossfadeEnabled =
          transitionMode != "off" && !nextCancelledStale;
      config.crossfadeSeconds = crossfadeMs / 1000.0;
    }
    config.prebufferMs = 500;
    config.prebufferTimeoutMs = 20000;
    engine = loma::api::createAudioEngine(config);
    engine->setEventCallback([this](loma::api::Event const& ev) {
      OnEvent(ev);
    });
    ApplyTransitionToCore();
    return true;
  }

  void OnEvent(loma::api::Event const& ev) {
    using loma::api::EventType;
    // Crossfade audit: diagnostic only. Land it in startup.log
    // (player_log) AND forward it to JS diagnostics as an
    // audit-only transition payload. It must never touch
    // transition state/eventSeq or the load waiter.
    if (ev.type == EventType::TransitionDiagnostic) {
      player_log::Write("crossfade_audit " + ev.audit);
      std::function<void(std::string)> cb;
      {
        std::lock_guard lock(mutex);
        cb = transitionCallback;
      }
      if (cb) {
        cb("{\"event\":\"transitionDiagnostic\",\"audit\":\"" +
           JsonEscape(ev.audit) + "\"}");
      }
      return;
    }
    // Device failure: name the real WASAPI HRESULT before the
    // load waiter wakes, or its status snapshot races the probe
    // and reports nativeHr=0 (CI run 51661740554). Probe runs on
    // the event thread (never the audio callback), renders
    // nothing, shared mode only.
    WasapiProbeResult probe;
    const bool probed = ev.type == EventType::Error &&
                        ev.stage.rfind("device-", 0) == 0;
    if (probed) probe = AudioEngineFacade::ProbeWasapiShared();
    bool notify = false;
    bool endedNow = false;
    bool transitionNotify = false;
    {
      std::lock_guard lock(mutex);
      {
        std::string planJson, planKind, fallback;
        if (PlanFromEvent(ev, planJson, planKind, fallback)) {
          transitionPlanJson = planJson;
          transitionPlanKind = planKind;
          if (fallback != "none" && transitionStage.empty())
            transitionStage = fallback;
        }
      }
      if (ev.type == EventType::TransitionPlanned) {
        if (!ev.trackId.empty() && ev.trackId != currentTrackId)
          transitionToTrackId = ev.trackId;
        transitionStage = ev.stage;
        {
          std::string planJson, planKind, fallback;
          if (PlanFromEvent(ev, planJson, planKind, fallback) &&
              fallback != "none")
            transitionStage = fallback;
        }
        transitionMessage = ev.message;
        RecordTransitionLocked("transitionPlanned", "planned");
        notify = transitionNotify = true;
      } else switch (ev.type) {
        case EventType::TrackStarted:
          if (!ev.trackId.empty() && ev.trackId == nextTrackId &&
              skipRequested) {
            // skipToNext before the fade: no CrossfadeCompleted
            // is emitted, so completion is synthesized here.
            skipRequested = false;
            transitionFromTrackId = currentTrackId;
            transitionToTrackId = nextTrackId;
            ended = false;
            currentTrackId = nextTrackId;
            if (nextDurationMs > 0) durationMs = nextDurationMs;
            if (nextGeneration) generation = nextGeneration;
            ClearNextLocked();
            RecordTransitionLocked("transitionCompleted",
                                   "completed");
            notify = transitionNotify = true;
            loadOk = true;
            loadDone = true;
            error.clear();
            errorCode.clear();
            break;
          }
          // A prepared-next id starting before completion is not
          // the current track's start; after completion the ids
          // were already swapped, so this only guards ordering.
          if (!ev.trackId.empty() && ev.trackId == nextTrackId &&
              transitionState != "completed")
            break;
          loadOk = true;
          loadDone = true;
          error.clear();
          errorCode.clear();
          notify = true;
          break;
        case EventType::SeekCompleted:
          // Seek clears any prepared next in the core. Record
          // it as a transition event (state idle) so the JS
          // transition listener hears the seek and drops any
          // planned fade it was holding.
          ClearNextLocked();
          transitionFromTrackId.clear();
          transitionToTrackId.clear();
          transitionPlanJson = "null";
          transitionPlanKind.clear();
          RecordTransitionLocked("seekCompleted", "idle");
          loadOk = true;
          loadDone = true;
          error.clear();
          errorCode.clear();
          notify = transitionNotify = true;
          break;
        case EventType::CrossfadeStarted:
          transitionFromTrackId = currentTrackId;
          transitionToTrackId = nextTrackId;
          transitionStage = ev.stage;
          suppressNextEnded = true;
          RecordTransitionLocked("transitionStarted", "crossfading");
          notify = transitionNotify = true;
          break;
        case EventType::CrossfadeCompleted:
          skipRequested = false;
          transitionFromTrackId = currentTrackId;
          transitionToTrackId = nextTrackId;
          transitionStage = ev.stage;
          suppressNextEnded = true;
          ended = false;
          if (!nextTrackId.empty()) {
            currentTrackId = nextTrackId;
            if (nextDurationMs > 0) durationMs = nextDurationMs;
            if (nextGeneration) generation = nextGeneration;
          }
          ClearNextLocked();
          RecordTransitionLocked("transitionCompleted", "completed");
          notify = transitionNotify = true;
          break;
        case EventType::TrackEnded:
          if (suppressNextEnded) {
            // Outgoing track of a completed transition: the
            // next track is already playing, no didJustFinish.
            suppressNextEnded = false;
            notify = true;
          } else if (active && !ended) {
            ended = true;
            endedNow = true;
            notify = true;
          }
          break;
        case EventType::TrackUnloaded:
          ClearNextLocked();
          transitionState = "idle";
          transitionFromTrackId.clear();
          transitionToTrackId.clear();
          break;
        case EventType::Error: {
          // A failure preparing/transitioning to the next track
          // must not kill the track that is still playing: it
          // becomes transitionFallback and JS loads the next
          // track normally at the end. Device failures are the
          // exception -- they affect current playback too.
          const bool nextRelated =
              ev.stage.rfind("device-", 0) != 0 &&
              ((!ev.trackId.empty() && ev.trackId == nextTrackId &&
                ev.trackId != currentTrackId) ||
               ev.stage.find("transition") != std::string::npos ||
               ev.stage.find("crossfade") != std::string::npos ||
               ev.stage.find("prepare-next") != std::string::npos);
          if (nextRelated) {
            transitionFromTrackId = currentTrackId;
            transitionToTrackId = nextTrackId;
            transitionStage = ev.stage;
            transitionMessage = ev.message;
            transitionResult = "failure";
            ClearNextLocked();
            RecordTransitionLocked("transitionFallback", "fallback");
            notify = transitionNotify = true;
            break;
          }
          // Surfaced as-is: Testing has no fallback player.
          // Output-side payload failures (pipe protocol, f32le
          // muxer/encoder or resample filter missing from the
          // FFmpeg binary, or no CA trust store) get their own
          // codes so JS never burns the fresh-URL retry ladder
          // on a failure no URL can fix.
          error = "O motor de audio nao conseguiu reproduzir a faixa.";
          errorCode = ev.stage == "output-pipe-init"
              ? "AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE"
              : (ev.stage == "output-format-init" ||
                 ev.stage == "output-filter-init")
                  ? "AUDIO_ENGINE_OUTPUT_FORMAT_UNAVAILABLE"
                  : ev.stage == "ca-bundle"
                      ? "AUDIO_ENGINE_CA_UNAVAILABLE"
                      : "AUDIO_ENGINE_LOAD_FAILED";
          stage = ev.stage;
          nativeCode = ev.nativeCode;
          if (probed) nativeHr = probe.hr;
          message = ev.message;
          loadOk = false;
          loadDone = true;
          notify = true;
          break;
        }
        case EventType::PlaybackPaused:
        case EventType::PlaybackResumed:
        case EventType::Underrun:
          notify = true;
          break;
        default:
          break;
      }
    }
    loadCv.notify_all();
    if (probed) {
      uint64_t gen = 0;
      {
        std::lock_guard lock(mutex);
        gen = generation;
      }
      player_log::Write("audio_engine event=wasapi_probe ok=" +
                        std::string(probe.ok ? "true" : "false") +
                        " step=" + probe.step +
                        " hr=" + HrHex(probe.hr) +
                        " generation=" + std::to_string(gen));
    }
    if (transitionNotify) {
      std::string event, state, mode, stageName, planKind, planJson;
      uint64_t seq = 0, gen = 0;
      {
        std::lock_guard lock(mutex);
        event = transitionEvent;
        state = transitionState;
        mode = transitionMode;
        stageName = transitionStage;
        planKind = transitionPlanKind;
        planJson = transitionPlanJson;
        seq = transitionEventSeq;
        gen = generation;
      }
      // Plan kind/fade in the log, so a transition that sounded
      // like Off is diagnosable from the log alone.
      player_log::Write(
          "audio_engine event=transition transitionEvent=" + event +
          " state=" + state + " mode=" + mode +
          " stage=" + (stageName.empty() ? "none" : stageName) +
          " planKind=" + (planKind.empty() ? "none" : planKind) +
          " plan=" + planJson +
          " eventSeq=" + std::to_string(seq) +
          " generation=" + std::to_string(gen));
      EmitTransition();
    }
    if ((ev.type == loma::api::EventType::Error && !transitionNotify) ||
        ev.type == loma::api::EventType::Underrun) {
      // Structured diagnostic, bounded ring (80) in player_log.
      // Fields only: no URL, headers or tokens. Event/monitor
      // thread -- never the realtime audio callback.
      std::string code;
      int64_t hr = 0;
      uint64_t gen = 0;
      {
        std::lock_guard lock(mutex);
        code = errorCode;
        hr = nativeHr;
        gen = generation;
      }
      player_log::Write(
          "audio_engine event=" +
          std::string(ev.type == loma::api::EventType::Error ? "error"
                                                             : "underrun") +
          " stage=" + (ev.stage.empty() ? "unknown" : ev.stage) +
          " code=" + (code.empty() ? "none" : code) +
          " nativeCode=" + std::to_string(ev.nativeCode) +
          " nativeHr=" + HrHex(hr) +
          " generation=" + std::to_string(gen) +
          " engineGeneration=" + std::to_string(ev.generation) +
          " positionMs=" +
          std::to_string(ev.positionFrames * 1000 / 48000) +
          " message=\"" + ev.message.substr(0, 512) + "\"");
    }
    if (notify) Emit(endedNow);
  }

  void Emit(bool endedNow) {
    std::function<void(bool)> cb;
    {
      std::lock_guard lock(mutex);
      cb = callback;
    }
    if (cb) cb(endedNow);
  }

  // Position ticker: the engine has no periodic event, and JS
  // lyrics/HUD need ~4 updates/s like MediaPlayer PositionChanged.
  void StartTicker() {
    if (ticker.joinable()) return;
    tickerStop = false;
    ticker = std::thread([this] {
      while (!tickerStop.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
        bool isActive = false;
        bool isPlaying = false;
        {
          std::lock_guard lock(mutex);
          isActive = active;
        }
        if (isActive && engine) {
          const auto state = engine->state();
          isPlaying = state == loma::api::State::Playing ||
                      state == loma::api::State::Crossfading;
        }
        if (isActive && isPlaying) Emit(false);
      }
    });
  }

  AudioEngineStatus Snapshot() {
    AudioEngineStatus status;
    std::lock_guard lock(mutex);
    status.loaded = active && error.empty();
    status.ended = ended;
    status.durationMs = durationMs;
    status.error = error;
    status.errorCode = errorCode;
    status.stage = stage;
    status.nativeCode = nativeCode;
    status.nativeHr = nativeHr;
    status.message = message;
    status.generation = generation;
    status.transitionMode = transitionMode;
    status.transitionCoreMode = CoreModeLocked();
    status.crossfadeMs = crossfadeMs;
    status.transitionState = transitionState;
    status.transitionEvent = transitionEvent;
    status.transitionEventSeq = transitionEventSeq;
    status.transitionResult = transitionResult;
    status.transitionStage = transitionStage;
    status.transitionMessage = transitionMessage;
    status.currentTrackId = currentTrackId;
    status.nextTrackId = nextTrackId;
    status.transitionFromTrackId = transitionFromTrackId;
    status.transitionToTrackId = transitionToTrackId;
    status.transitionJson = TransitionJsonLocked();
    if (engine && active) {
      auto state = engine->state();
      status.playing = state == loma::api::State::Playing ||
                       state == loma::api::State::Crossfading;
      status.buffering = state == loma::api::State::Loading;
      status.positionMs = engine->positionSeconds() * 1000.0;
      double playable =
          status.positionMs + engine->bufferedSeconds() * 1000.0;
      status.playableMs =
          durationMs > 0 ? std::min(playable, durationMs) : playable;
      status.volume = engine->volume();
      status.muted = engine->muted();
      if (state == loma::api::State::Ended) status.ended = true;
    }
    return status;
  }
};

AudioEngineFacade::AudioEngineFacade() : m_impl(std::make_unique<Impl>()) {}
AudioEngineFacade::~AudioEngineFacade() = default;

AudioEngineFacade& AudioEngineFacade::Instance() {
  static AudioEngineFacade facade;
  return facade;
}

void AudioEngineFacade::SetStatusCallback(
    std::function<void(bool ended)> callback) {
  std::lock_guard lock(m_impl->mutex);
  m_impl->callback = std::move(callback);
}

void AudioEngineFacade::SetTransitionCallback(
    std::function<void(std::string transitionJson)> callback) {
  std::lock_guard lock(m_impl->mutex);
  m_impl->transitionCallback = std::move(callback);
}

bool AudioEngineFacade::Available() {
  return !BundledFfmpegPath().empty();
}

bool AudioEngineFacade::Active() {
  std::lock_guard lock(m_impl->mutex);
  return m_impl->active;
}

AudioEngineStatus AudioEngineFacade::Load(
    AudioEngineLoadRequest const& request) {
  Impl& impl = *m_impl;
  if (!impl.EnsureEngine()) {
    AudioEngineStatus status;
    status.error = "FFmpeg do motor de audio nao encontrado.";
    status.errorCode = "AUDIO_ENGINE_UNAVAILABLE";
    status.stage = "payload";
    status.generation = request.generation;
    player_log::Write(
        "audio_engine event=error stage=payload "
        "code=AUDIO_ENGINE_UNAVAILABLE nativeCode=0 generation=" +
        std::to_string(request.generation));
    return status;
  }
  impl.StartTicker();
  std::string loadTx;
  {
    std::lock_guard lock(impl.mutex);
    loadTx = impl.nextTransitionId; // pair this load clears
    impl.active = true;
    impl.ended = false;
    impl.loadDone = false;
    impl.loadOk = false;
    ++impl.seekSeq; // supersede any pending seek waiter
    impl.error.clear();
    impl.errorCode.clear();
    impl.stage.clear();
    impl.nativeCode = 0;
    impl.nativeHr = 0;
    impl.message.clear();
    impl.generation = request.generation;
    impl.durationMs = request.durationMs;
    // Core load() clears any prepared next; settings persist.
    impl.currentTrackId =
        request.trackId.empty() ? "current" : request.trackId;
    impl.ClearNextLocked();
    impl.transitionState = "idle";
    impl.transitionEvent.clear();
    impl.transitionResult.clear();
    impl.transitionStage.clear();
    impl.transitionMessage.clear();
    impl.transitionFromTrackId.clear();
    impl.transitionToTrackId.clear();
    impl.suppressNextEnded = false;
    impl.skipRequested = false;
    impl.transitionPlanJson = "null";
    impl.transitionPlanKind.clear();
  }
  impl.loadCv.notify_all(); // wake a superseded seek waiter
  player_log::Write(
      "crossfade_audit tx=" + AuditToken(loadTx) +
      " ev=facade_load deck=current to=" +
      AuditToken(request.trackId.empty() ? std::string("current")
                               : request.trackId) +
      " generation=" + std::to_string(request.generation) +
      " durationMs=" +
      std::to_string(static_cast<int64_t>(request.durationMs)) +
      " reason=load-clears-next");
  impl.ApplyTransitionToCore(loadTx);
  impl.engine->setVolume(request.volume);
  impl.engine->setMuted(request.muted);
  loma::api::Track track;
  track.id = request.trackId.empty() ? "current" : request.trackId;
  track.input = request.uri;
  track.headers = request.headers;
  track.durationSeconds = request.durationMs / 1000.0;
  track.startSeconds = std::max(0.0, request.positionMs) / 1000.0;
  track.playOnLoad = request.shouldPlay;
  if (impl.engine->load(track) == loma::api::Result::Failure) {
    {
      std::lock_guard lock(impl.mutex);
      impl.active = false;
      impl.error = "O motor de audio recusou a faixa.";
      impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
      impl.stage = "load";
    }
    return impl.Snapshot();
  }
  if (!request.shouldPlay) {
    // Ready (paused) is success too; TrackStarted only fires on play.
    std::unique_lock lock(impl.mutex);
    bool done = impl.loadCv.wait_for(lock, std::chrono::seconds(25), [&] {
      return impl.loadDone ||
             impl.engine->state() == loma::api::State::Paused ||
             impl.engine->state() == loma::api::State::Ready;
    });
    if (done && impl.error.empty()) {
      impl.loadOk = true;
      impl.loadDone = true;
    }
  } else {
    std::unique_lock lock(impl.mutex);
    impl.loadCv.wait_for(lock, std::chrono::seconds(25),
                         [&] { return impl.loadDone; });
  }
  AudioEngineStatus status = impl.Snapshot();
  bool ok = false;
  {
    std::lock_guard lock(impl.mutex);
    ok = impl.loadOk && impl.error.empty();
    if (!ok) {
      impl.active = false;
      if (impl.error.empty()) {
        impl.error = "O motor de audio demorou demais para abrir a faixa.";
        impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
        impl.stage = "prebuffer-timeout";
      }
    }
  }
  if (!ok) {
    impl.engine->unload();
    status = impl.Snapshot();
    player_log::Write(
        "audio_engine event=load_failed stage=" +
        (status.stage.empty() ? std::string("unknown") : status.stage) +
        " code=" + status.errorCode +
        " nativeCode=" + std::to_string(status.nativeCode) +
        " nativeHr=" + HrHex(status.nativeHr) +
        " generation=" + std::to_string(status.generation));
    return status;
  }
  player_log::Write("audio_engine event=load_ok stage=ready generation=" +
                    std::to_string(request.generation));
  return status;
}

AudioEngineStatus AudioEngineFacade::Play() {
  if (m_impl->engine) m_impl->engine->play();
  return Status();
}
AudioEngineStatus AudioEngineFacade::Pause() {
  if (m_impl->engine) m_impl->engine->pause();
  return Status();
}
AudioEngineStatus AudioEngineFacade::Stop() {
  if (m_impl->engine) {
    std::string tx;
    {
      std::lock_guard lock(m_impl->mutex);
      tx = m_impl->nextTransitionId;
    }
    player_log::Write("crossfade_audit tx=" + AuditToken(tx) +
                      " ev=facade_stop deck=both"
                      " reason=stop-clears-next");
    m_impl->engine->pause();
    m_impl->engine->seekTo(0); // seek clears prepared next
    {
      std::lock_guard lock(m_impl->mutex);
      m_impl->ended = false;
      m_impl->ClearNextLocked();
      m_impl->transitionState = "idle";
      m_impl->suppressNextEnded = false;
    }
    m_impl->ApplyTransitionToCore(tx);
  }
  return Status();
}
AudioEngineStatus AudioEngineFacade::Unload() {
  std::string tx;
  {
    std::lock_guard lock(m_impl->mutex);
    tx = m_impl->nextTransitionId;
  }
  player_log::Write("crossfade_audit tx=" + AuditToken(tx) +
                    " ev=facade_unload deck=both");
  if (m_impl->engine) m_impl->engine->unload();
  {
    std::lock_guard lock(m_impl->mutex);
    ++m_impl->seekSeq; // supersede any pending seek waiter
    m_impl->active = false;
    m_impl->ended = false;
    m_impl->error.clear();
    m_impl->errorCode.clear();
    m_impl->durationMs = 0;
    m_impl->currentTrackId.clear();
    m_impl->ClearNextLocked();
    m_impl->transitionState = "idle";
    m_impl->transitionFromTrackId.clear();
    m_impl->transitionToTrackId.clear();
    m_impl->suppressNextEnded = false;
  }
  m_impl->loadCv.notify_all(); // wake a superseded seek waiter
  return Status();
}
AudioEngineStatus AudioEngineFacade::SeekTo(double positionMs) {
  Impl& impl = *m_impl;
  if (!impl.engine) return Status();
  uint64_t mySeq = 0;
  std::string seekTx;
  {
    std::lock_guard lock(impl.mutex);
    seekTx = impl.nextTransitionId; // pair this seek clears
    impl.ended = false;
    impl.loadDone = false;
    impl.loadOk = false;
    // Core seek clears any prepared next.
    impl.ClearNextLocked();
    if (impl.transitionState != "completed")
      impl.transitionState = "idle";
    impl.suppressNextEnded = false;
    mySeq = ++impl.seekSeq;
  }
  impl.loadCv.notify_all(); // wake a superseded seek waiter
  player_log::Write(
      "crossfade_audit tx=" + AuditToken(seekTx) +
      " ev=facade_seek deck=current positionMs=" +
      std::to_string(static_cast<int64_t>(positionMs)) +
      " reason=seek-clears-next");
  const auto result =
      impl.engine->seekTo(std::max(0.0, positionMs) / 1000.0);
  impl.ApplyTransitionToCore(seekTx);
  if (result == loma::api::Result::Failure ||
      result == loma::api::Result::InvalidState) {
    {
      std::lock_guard lock(impl.mutex);
      if (impl.seekSeq == mySeq) {
        impl.error = "O motor de audio recusou o seek.";
        impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
        impl.stage = "seek";
        impl.message.clear();
      }
    }
    return Status(); // snapshot carries the real position
  }
  // Wait like Load does: SeekCompleted/TrackStarted (loadOk)
  // or an Error event (loadDone, error fields set) ends the
  // wait; a newer seek/load/unload supersedes it via seekSeq
  // so this call never waits on another operation.
  bool done = false;
  bool superseded = false;
  {
    std::unique_lock lock(impl.mutex);
    done = impl.loadCv.wait_for(lock, std::chrono::seconds(25), [&] {
      return impl.loadDone || impl.seekSeq != mySeq;
    });
    superseded = impl.seekSeq != mySeq;
    if (!done && !superseded) {
      // Timeout: old audio keeps playing in the core (no
      // unload, unlike Load); surface the failure and let a
      // late SeekCompleted clear it.
      impl.error = "O motor de audio demorou demais no seek.";
      impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
      impl.stage = "seek-timeout";
      impl.message.clear();
    } else if (done && !superseded && !impl.loadOk &&
               impl.error.empty()) {
      impl.error = "O motor de audio nao conseguiu fazer o seek.";
      impl.errorCode = "AUDIO_ENGINE_LOAD_FAILED";
      impl.stage = "seek";
    }
  }
  if (!done && !superseded) {
    player_log::Write(
        "audio_engine event=seek_failed stage=seek-timeout "
        "code=AUDIO_ENGINE_LOAD_FAILED generation=" +
        std::to_string(Status().generation));
  }
  return Status(); // snapshot carries the real position
}
AudioEngineStatus AudioEngineFacade::SetVolume(double volume) {
  if (m_impl->engine) m_impl->engine->setVolume(volume);
  return Status();
}
AudioEngineStatus AudioEngineFacade::SetMuted(bool muted) {
  if (m_impl->engine) m_impl->engine->setMuted(muted);
  return Status();
}
AudioEngineStatus AudioEngineFacade::SetTransitionMode(
    std::string const& mode, double crossfadeMs,
    std::string const& transitionId) {
  Impl& impl = *m_impl;
  const std::string normalized = NormalizeTransitionMode(mode);
  if (normalized.empty() || !ValidTransitionMs(crossfadeMs)) {
    {
      std::lock_guard lock(impl.mutex);
      impl.transitionResult = "failure";
      impl.transitionStage = "transition-mode";
      impl.transitionMessage = "Modo de transicao invalido.";
      impl.RecordTransitionLocked("transitionFallback",
                                  impl.transitionState);
    }
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(transitionId) +
        " ev=facade_set_transition_mode result=failure"
        " reason=invalid-mode-or-fade");
    impl.EmitTransition();
    return Status();
  }
  std::string previousMode;
  double previousFadeMs = 0;
  {
    std::lock_guard lock(impl.mutex);
    previousMode = impl.transitionMode;
    previousFadeMs = impl.crossfadeMs;
    impl.transitionMode = normalized;
    impl.crossfadeMs = ClampTransitionMs(crossfadeMs);
  }
  // No engine yet is success: settings apply on creation/load.
  const auto result = impl.ApplyTransitionToCore(transitionId);
  {
    std::lock_guard lock(impl.mutex);
    if (result == loma::api::Result::Failure ||
        result == loma::api::Result::InvalidState) {
      impl.transitionMode = previousMode;
      impl.crossfadeMs = previousFadeMs;
      impl.transitionResult = ResultName(result);
      impl.transitionStage = "transition-mode";
      impl.transitionMessage =
          "O motor recusou o modo de transicao.";
      impl.RecordTransitionLocked("transitionFallback",
                                  impl.transitionState);
    } else {
      impl.transitionResult = ResultName(result);
      impl.transitionStage = "transition-mode";
      impl.transitionMessage = "";
      impl.RecordTransitionLocked("transitionModeChanged",
                                  impl.transitionState);
    }
  }
  if (result == loma::api::Result::Failure ||
      result == loma::api::Result::InvalidState)
    impl.ApplyTransitionToCore(transitionId); // restore previous
  {
    std::string state, nextId, tx;
    {
      std::lock_guard lock(impl.mutex);
      state = impl.transitionState;
      nextId = impl.nextTrackId;
      tx = transitionId.empty() ? impl.nextTransitionId
                                : transitionId;
    }
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(tx) +
        " ev=facade_set_transition_mode mode=" + normalized +
        " crossfadeMs=" +
        std::to_string(static_cast<int64_t>(crossfadeMs)) +
        " result=" + ResultName(result) + " state=" + AuditToken(state) +
        " nextTrackId=" + AuditToken(nextId) +
        " updatePlanCalled=0 why=core-apply-transition-mode");
  }
  impl.RefreshPlan();
  impl.EmitTransition();
  return Status();
}

AudioEngineStatus AudioEngineFacade::PrepareNext(
    AudioEngineLoadRequest const& request) {
  Impl& impl = *m_impl;
  bool active = false;
  {
    std::lock_guard lock(impl.mutex);
    active = impl.active && impl.engine != nullptr;
  }
  if (!active || request.uri.empty()) {
    {
      std::lock_guard lock(impl.mutex);
      impl.transitionResult =
          request.uri.empty() ? "failure" : "invalid-state";
      impl.transitionStage = "prepare-next";
      impl.transitionMessage = request.uri.empty()
          ? "Proxima faixa sem URI."
          : "Nenhuma faixa atual para preparar a transicao.";
      impl.transitionToTrackId = request.trackId;
      impl.RecordTransitionLocked("transitionFallback", "fallback");
    }
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(request.transitionId) +
        " ev=facade_prepare_next deck=next result=" +
        std::string(request.uri.empty() ? "failure"
                                        : "invalid-state") +
        " reason=" +
        AuditToken(request.auditReason.empty()
                       ? std::string("unspecified")
                       : request.auditReason));
    impl.EmitTransition();
    return Status();
  }
  std::string prevTx;
  {
    std::lock_guard lock(impl.mutex);
    prevTx = impl.nextTransitionId;
    // Latest wins in the core; a fresh prepare also replaces
    // any stale cancelled deck, so the fade can re-enable.
    impl.nextTrackId =
        request.trackId.empty() ? "next" : request.trackId;
    impl.nextDurationMs = request.durationMs;
    impl.nextGeneration = request.generation;
    impl.nextTransitionId = request.transitionId;
    impl.nextAuditReason = request.auditReason;
    impl.nextCancelledStale = false;
    impl.transitionFromTrackId = impl.currentTrackId;
    impl.transitionToTrackId = impl.nextTrackId;
    impl.transitionStage = "prepare-next";
    impl.transitionMessage.clear();
    impl.RecordTransitionLocked("nextPreparing", "preparing");
  }
  impl.ApplyTransitionToCore(request.transitionId);
  loma::api::Track track;
  track.id = request.trackId.empty() ? "next" : request.trackId;
  track.input = request.uri;
  track.headers = request.headers;
  track.durationSeconds = request.durationMs / 1000.0;
  track.startSeconds = 0;
  track.playOnLoad = true;
  track.auditId = request.transitionId;
  track.auditReason = request.auditReason;
  const auto result = impl.engine->prepareNext(track);
  {
    std::lock_guard lock(impl.mutex);
    impl.transitionResult = ResultName(result);
    if (result == loma::api::Result::Failure ||
        result == loma::api::Result::InvalidState) {
      impl.transitionStage = "prepare-next";
      impl.transitionMessage =
          "O motor recusou preparar a proxima faixa.";
      impl.ClearNextLocked();
      impl.RecordTransitionLocked("transitionFallback", "fallback");
    }
  }
  {
    std::string fromId, mode;
    double fadeMs = 0;
    {
      std::lock_guard lock(impl.mutex);
      fromId = impl.currentTrackId;
      mode = impl.transitionMode;
      fadeMs = impl.crossfadeMs;
    }
    player_log::Write(
        "crossfade_audit tx=" +
        AuditToken(request.transitionId) +
        " ev=facade_prepare_next deck=next prevTx=" +
        AuditToken(prevTx) + " from=" +
        AuditToken(fromId) +
        " to=" +
        AuditToken(request.trackId.empty() ? std::string("next")
                                 : request.trackId) +
        " result=" + ResultName(result) + " mode=" + AuditToken(mode) +
        " crossfadeMs=" + std::to_string(static_cast<int64_t>(fadeMs)) +
        " nextDurationMs=" +
        std::to_string(static_cast<int64_t>(request.durationMs)) +
        " generation=" + std::to_string(request.generation) +
        " reason=" +
        AuditToken(request.auditReason.empty() ? std::string("unspecified")
                                     : request.auditReason));
  }
  impl.RefreshPlan();
  impl.EmitTransition();
  return Status();
}

AudioEngineStatus AudioEngineFacade::CancelPrepareNext() {
  Impl& impl = *m_impl;
  bool hadNext = false;
  bool wasCrossfading = false;
  std::string cancelTx;
  {
    std::lock_guard lock(impl.mutex);
    cancelTx = impl.nextTransitionId;
    hadNext = !impl.nextTrackId.empty() ||
              impl.transitionState == "preparing" ||
              impl.transitionState == "planned" ||
              impl.transitionState == "crossfading";
    wasCrossfading = impl.transitionState == "crossfading";
    impl.transitionToTrackId = impl.nextTrackId;
  }
  auto result = loma::api::Result::Success;
  bool coreCancelled = false;
  if (impl.engine && hadNext) {
    result = impl.engine->cancelPrepareNext();
    coreCancelled = result == loma::api::Result::Success ||
                    result == loma::api::Result::InProgress;
  }
  if ((wasCrossfading ||
       result == loma::api::Result::InvalidState) &&
      !coreCancelled) {
    // Too late to cancel a fade already sounding. The core's
    // InvalidState covers the race where the fade started
    // before the bridge recorded "crossfading". Keep
    // state/suppression so the completion still advances JS
    // exactly once.
    {
      std::lock_guard lock(impl.mutex);
      impl.transitionResult = "invalid-state";
      impl.transitionStage = "cancel-prepare-next";
      impl.transitionMessage =
          "Transicao ja em andamento; cancelamento ignorado.";
      impl.RecordTransitionLocked("transitionFallback",
                                  "crossfading");
    }
    // Refused cancel is audit evidence too: the fade kept
    // sounding and this pair still owns completion.
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(cancelTx) +
        " ev=facade_cancel_prepare_next deck=next"
        " result=invalid-state refused=1"
        " hadNext=" + (hadNext ? "1" : "0") +
        " wasCrossfading=" + (wasCrossfading ? "1" : "0") +
        " coreCancelled=0 reason=fade-already-sounding");
    impl.EmitTransition();
    return Status();
  }
  {
    std::lock_guard lock(impl.mutex);
    if (hadNext && !coreCancelled) {
      // No engine to cancel on: disable the core fade until
      // prepareNext/load/seek replaces or drops the deck, so
      // the cancelled track can never sound.
      impl.nextCancelledStale = true;
      result = loma::api::Result::Success;
    }
    impl.nextTrackId.clear();
    impl.nextDurationMs = 0;
    impl.nextGeneration = 0;
    impl.suppressNextEnded = false;
    impl.transitionPlanJson = "null";
    impl.transitionPlanKind.clear();
    impl.transitionResult = ResultName(result);
    impl.transitionStage = "cancel-prepare-next";
    impl.transitionMessage =
        hadNext && !coreCancelled
            ? "Cancelamento emulado: fade desativado ate a "
              "proxima preparacao."
            : "";
    impl.RecordTransitionLocked("prepareNextCancelled", "cancelled");
  }
  if (hadNext && !coreCancelled)
    impl.ApplyTransitionToCore(cancelTx);
  {
    std::string tx;
    {
      std::lock_guard lock(impl.mutex);
      tx = impl.nextTransitionId;
      impl.nextTransitionId.clear();
      impl.nextAuditReason.clear();
    }
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(tx) +
        " ev=facade_cancel_prepare_next deck=next result=" +
        ResultName(result) +
        " hadNext=" + (hadNext ? "1" : "0") +
        " wasCrossfading=" + (wasCrossfading ? "1" : "0") +
        " coreCancelled=" + (coreCancelled ? "1" : "0"));
  }
  impl.EmitTransition();
  return Status();
}

AudioEngineStatus AudioEngineFacade::SkipToNext() {
  Impl& impl = *m_impl;
  bool canSkip = false;
  {
    std::lock_guard lock(impl.mutex);
    canSkip = impl.active && impl.engine != nullptr &&
              !impl.nextTrackId.empty();
    if (canSkip) {
      impl.skipRequested = true;
      impl.suppressNextEnded = true;
      impl.transitionResult = "in-progress";
      impl.transitionStage = "skip-to-next";
    }
  }
  if (!canSkip) {
    {
      std::lock_guard lock(impl.mutex);
      impl.transitionResult = "invalid-state";
      impl.transitionStage = "skip-to-next";
      impl.transitionMessage = "Nenhuma proxima faixa preparada.";
      impl.RecordTransitionLocked("transitionFallback",
                                  impl.transitionState);
    }
    std::string tx;
    {
      std::lock_guard lock(impl.mutex);
      tx = impl.nextTransitionId;
    }
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(tx) +
        " ev=facade_skip_to_next deck=both"
        " result=invalid-state refused=1 reason=no-next-prepared");
    impl.EmitTransition();
    return Status();
  }
  const auto result = impl.engine->skipToNext();
  {
    std::lock_guard lock(impl.mutex);
    impl.transitionResult = ResultName(result);
    if (result == loma::api::Result::Failure ||
        result == loma::api::Result::InvalidState) {
      impl.skipRequested = false;
      impl.suppressNextEnded = false;
      impl.transitionMessage =
          "O motor recusou avancar para a proxima faixa.";
      impl.RecordTransitionLocked("transitionFallback",
                                  impl.transitionState);
    }
  }
  {
    std::string tx, fromId, toId;
    {
      std::lock_guard lock(impl.mutex);
      tx = impl.nextTransitionId;
      fromId = impl.currentTrackId;
      toId = impl.nextTrackId;
    }
    player_log::Write(
        "crossfade_audit tx=" + AuditToken(tx) +
        " ev=facade_skip_to_next deck=both from=" +
        AuditToken(fromId) +
        " to=" + AuditToken(toId) +
        " result=" + ResultName(result));
  }
  impl.EmitTransition();
  return Status();
}

AudioEngineStatus AudioEngineFacade::Status() {
  return m_impl->Snapshot();
}

}  // namespace lomatunes
