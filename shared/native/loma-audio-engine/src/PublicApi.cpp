// Public API implementation (Phase 2). Threading model:
// - control thread: serializes every command that touches decks,
//   mixer or device, in enqueue order. Deck/mixer swaps happen only
//   here, after ma_device_stop() quiesces the callback (see PHASE_2.md
//   for the miniaudio evidence), so the callback never sees a
//   half-swapped mixer and no deck is destroyed while in use.
// - preparation threads (max 2): spawn FFmpeg + prebuffer poll for
//   load/prepareNext; cancellable, latest-wins, bounded timeout.
// - monitor thread: polls mixer atomics (phase/done/underrun/decode
//   failure) and turns them into events/commands. Never blocks audio.
// - event thread: sole invoker of the user callback.
// - audio callback: reads atomic mixer pointer + paused flag only.
#include "LomaAudioEngineApi.hpp"

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <thread>

#include "Deck.hpp"
#include "Mixer.hpp"
#include "TransitionEngine.hpp"
#include "miniaudio.h"

namespace loma::api {
namespace {

using namespace std::chrono_literals;

loma::TransitionMode toInternal(TransitionMode mode) {
  switch (mode) {
    case TransitionMode::Crossfade: return loma::TransitionMode::Crossfade;
    case TransitionMode::Off: return loma::TransitionMode::Off;
  }
  return loma::TransitionMode::Off;
}
TransitionKind toApi(loma::TransitionKind kind) {
  switch (kind) {
    case loma::TransitionKind::Crossfade: return TransitionKind::Crossfade;
    case loma::TransitionKind::Off: return TransitionKind::Off;
  }
  return TransitionKind::Off;
}
TransitionFallback toApi(loma::FallbackReason reason) {
  switch (reason) {
    case loma::FallbackReason::DurationUnknown:
      return TransitionFallback::DurationUnknown;
    case loma::FallbackReason::None: return TransitionFallback::None;
  }
  return TransitionFallback::None;
}

// ---- instrumented audit (diagnostic only) ---------------------
// One sanitized key=value line per audit event; values are ids,
// numbers and enum/reason tokens only. Input URLs, headers,
// cookies and tokens are never formatted here.
std::string auditToken(const std::string& value) {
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
std::string auditNum(double value) {
  if (!std::isfinite(value)) return "nan";
  char buf[32];
  std::snprintf(buf, sizeof(buf), "%.3f", value);
  return buf;
}
std::string auditMs(double seconds) {
  // Guard: llround of a non-finite/huge value is undefined.
  // Audit values are track times/fades (<= 1 day by contract);
  // clamp the logged value, never the playback value.
  if (!std::isfinite(seconds)) return "nan";
  const double clamped = std::min(86400.0, std::max(-86400.0, seconds));
  return std::to_string(
      static_cast<std::int64_t>(std::llround(clamped * 1000.0)));
}
const char* auditPhase(Phase phase) {
  switch (phase) {
    case Phase::Before: return "before";
    case Phase::Crossfading: return "crossfading";
    case Phase::After: return "after";
  }
  return "unknown";
}
const char* auditState(State state) {
  switch (state) {
    case State::Idle: return "idle";
    case State::Loading: return "loading";
    case State::Ready: return "ready";
    case State::Playing: return "playing";
    case State::Paused: return "paused";
    case State::Crossfading: return "crossfading";
    case State::Ended: return "ended";
    case State::Error: return "error";
    case State::Stopped: return "stopped";
  }
  return "unknown";
}

class Engine final : public IAudioEngine {
 public:
  explicit Engine(Config cfg) : cfg_(std::move(cfg)) {
    volume_.store(clampVolume(cfg_.volume));
    muted_.store(cfg_.muted);
    // Mode precedence (see Config): explicit non-Off wins, else
    // the legacy crossfadeEnabled flag decides.
    mode_.store(cfg_.transitionMode != TransitionMode::Off
                    ? cfg_.transitionMode
                    : cfg_.crossfadeEnabled ? TransitionMode::Crossfade
                                            : TransitionMode::Off);
    crossfadeSeconds_.store(std::isfinite(cfg_.crossfadeSeconds) &&
                                    cfg_.crossfadeSeconds >= 0
                                ? cfg_.crossfadeSeconds
                                : 4.0);
    controlThread_ = std::thread([this] { controlLoop(); });
    eventThread_ = std::thread([this] { eventLoop(); });
    monitorThread_ = std::thread([this] { monitorLoop(); });
  }
  ~Engine() override {
    shutdown();
    joinThreads();
  }

  Result load(const Track& track) override {
    if (!accepting_.load() || !validTrack(track)) {
      audit("tx=" +
            auditToken(track.auditId.empty() ? pairAuditId()
                                            : track.auditId) +
            " ev=load_rejected deck=current to=" + auditToken(track.id) +
            " pairTx=" + auditToken(pairAuditId()) +
            " reason=" +
            (accepting_.load() ? "invalid-track" : "not-accepting"));
      return Result::Failure;
    }
    const auto token = ++loadToken_;
    seekPendingToken_.store(0); // a load supersedes any seek
    // tx: the pair this load clears (or the load's own audit id
    // when a caller supplies one); pairTx always names the
    // installed pair being invalidated.
    audit("tx=" +
          auditToken(track.auditId.empty() ? pairAuditId()
                                          : track.auditId) +
          " ev=load deck=current to=" + auditToken(track.id) +
          " pairTx=" + auditToken(pairAuditId()) +
          " token=" + std::to_string(token) +
          " gen=" + std::to_string(generation_.load()) +
          " durMs=" + auditMs(track.durationSeconds) +
          " startMs=" + auditMs(track.startSeconds) +
          " playOnLoad=" + (track.playOnLoad ? "1" : "0") +
          " reason=load-clears-next");
    invalidateNextPrep("load");
    auto cancel = std::make_shared<std::atomic<bool>>(false);
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(loadCancel_);
      loadCancel_ = cancel;
    }
    playDesired_.store(track.playOnLoad);
    if (!hasCurrent_.load()) state_.store(State::Loading);
    emit(EventType::TrackLoading, track.id);
    startPrep(track, token, cancel, /*isNext=*/false);
    return Result::InProgress;
  }

  Result prepareNext(const Track& track) override {
    if (!accepting_.load() || !validTrack(track)) {
      audit("tx=" + auditToken(track.auditId) +
            " ev=prepare_next_rejected deck=next to=" +
            auditToken(track.id) + " reason=" +
            (accepting_.load() ? "invalid-track" : "not-accepting"));
      return Result::Failure;
    }
    const auto token = ++nextToken_;
    // Do NOT adopt track.auditId as the pair id yet: the
    // installed pair (if any) keeps its id until this
    // preparation actually installs (applyPrepared /
    // installDeferredNext). A failed/dropped preparation
    // therefore never misattributes the installed pair's
    // lines, and no restore is needed on failure.
    audit("tx=" + auditToken(track.auditId) +
          " ev=prepare_next deck=next pairTx=" +
          auditToken(pairAuditId()) + " from=" +
          auditToken(currentTrackId()) + " to=" + auditToken(track.id) +
          " token=" + std::to_string(token) +
          " gen=" + std::to_string(generation_.load()) +
          " mode=" + toString(mode_.load()) +
          " fadeMs=" + auditMs(crossfadeSeconds_.load()) +
          " nextDurMs=" + auditMs(track.durationSeconds) +
          " posMs=" + auditMs(positionSeconds()) +
          " state=" + auditState(state_.load()) +
          " reason=" + auditToken(track.auditReason));
    auto cancel = std::make_shared<std::atomic<bool>>(false);
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(nextCancel_);
      nextCancel_ = cancel;
    }
    nextPreparing_.store(true);
    emit(EventType::TrackLoading, track.id);
    startPrep(track, token, cancel, /*isNext=*/true);
    return Result::InProgress;
  }

  Result cancelPrepareNext() override {
    if (!accepting_.load()) return Result::Failure;
    // A fade already sounding cannot be cancelled; it completes
    // and the prepared next becomes current. The rejection is
    // total: in-flight/deferred preparations are untouched, so
    // the same call never half-applies in the After window.
    auto m = mixerSnapshot();
    if (state_.load() == State::Crossfading ||
        (m && m->phase() != Phase::Before)) {
      audit("tx=" + auditToken(pairAuditId()) +
            " ev=cancel_prepare_next deck=next result=invalid-state"
            " reason=" +
            std::string(state_.load() == State::Crossfading
                            ? "crossfading"
                            : "phase-not-before") +
            " phase=" + (m ? auditPhase(m->phase()) : "none") +
            " gen=" + std::to_string(generation_.load()) +
            " token=" + std::to_string(nextToken_.load()));
      return Result::InvalidState;
    }
    const std::string cancelTx = pairAuditId();
    const std::string cancelPhase = m ? auditPhase(m->phase()) : "none";
    const auto cancelGen = generation_.load();
    const auto cancelToken = nextToken_.load();
    const bool cancelHasNext = hasNext_.load();
    const bool cancelPreparing = nextPreparing_.load();
    if (!enqueue([this] { applyCancelPrepareNext(); })) {
      audit("tx=" + auditToken(cancelTx) +
            " ev=cancel_prepare_next deck=next result=enqueue-failed"
            " phase=" + cancelPhase +
            " gen=" + std::to_string(cancelGen) +
            " token=" + std::to_string(cancelToken) +
            " hasNext=" + (cancelHasNext ? "1" : "0") +
            " preparing=" + (cancelPreparing ? "1" : "0"));
      return Result::Failure;
    }
    // "accepted" is only logged once the command is queued.
    audit("tx=" + auditToken(cancelTx) +
          " ev=cancel_prepare_next deck=next result=accepted"
          " phase=" + cancelPhase +
          " gen=" + std::to_string(cancelGen) +
          " token=" + std::to_string(cancelToken) +
          " hasNext=" + (cancelHasNext ? "1" : "0") +
          " preparing=" + (cancelPreparing ? "1" : "0"));
    return Result::Success;
  }

  Result play() override {
    if (!accepting_.load()) return Result::Failure;
    if (!hasCurrent_.load() && state_.load() != State::Loading)
      return Result::InvalidState;
    playDesired_.store(true);
    enqueue([this] { applyPlay(); });
    return state_.load() == State::Loading ? Result::InProgress
                                           : Result::Success;
  }

  Result pause() override {
    if (!accepting_.load()) return Result::Failure;
    if (!hasCurrent_.load()) return Result::InvalidState;
    enqueue([this] {
      if (!paused_.exchange(true) && hasCurrent_.load()) {
        if (state_.load() == State::Playing ||
            state_.load() == State::Crossfading)
          state_.store(State::Paused);
        emit(EventType::PlaybackPaused, currentTrack_.id);
      }
    });
    return Result::Success;
  }

  Result resume() override {
    if (!accepting_.load()) return Result::Failure;
    if (!hasCurrent_.load()) return Result::InvalidState;
    playDesired_.store(true);
    enqueue([this] { applyPlay(); });
    return Result::Success;
  }

  Result skipToNext() override {
    if (!accepting_.load()) return Result::Failure;
    if (!hasNext_.load() && !nextPreparing_.load())
      return Result::InvalidState;
    if (nextPreparing_.load() && !hasNext_.load()) {
      skipWhenReady_.store(true);
      return Result::InProgress;
    }
    enqueue([this] { applySkip(); });
    return Result::Success;
  }

  Result setCrossfade(bool enabled, double seconds) override {
    // Legacy alias for setTransitionMode (see API header).
    return setTransitionMode(
        enabled ? TransitionMode::Crossfade : TransitionMode::Off, seconds);
  }

  Result setTransitionMode(TransitionMode mode,
                           double crossfadeSeconds,
                           const std::string& auditId = {}) override {
    // A caller-supplied id (the pair about to be prepared)
    // labels this call only; it is not adopted as the
    // installed pair id (see prepareNext).
    const std::string tx = auditId.empty() ? pairAuditId() : auditId;
    if (!accepting_.load()) return Result::Failure;
    if (!std::isfinite(crossfadeSeconds) || crossfadeSeconds < 0) {
      audit("tx=" + auditToken(tx) +
            " ev=set_transition_mode result=failure"
            " pairTx=" + auditToken(pairAuditId()) +
            " reason=invalid-fade");
      return Result::Failure;
    }
    audit("tx=" + auditToken(tx) +
          " ev=set_transition_mode mode=" + toString(mode) +
          " pairTx=" + auditToken(pairAuditId()) +
          " fadeMs=" + auditMs(crossfadeSeconds) +
          " prevMode=" + toString(mode_.load()) +
          " prevFadeMs=" + auditMs(crossfadeSeconds_.load()) +
          " hasNext=" + (hasNext_.load() ? "1" : "0") +
          " state=" + auditState(state_.load()));
    enqueue([this, mode, crossfadeSeconds, tx] {
      applyTransitionMode(mode, crossfadeSeconds, tx);
    });
    return Result::Success;
  }
  TransitionMode transitionMode() const override { return mode_.load(); }
  TransitionDiagnostics transitionDiagnostics() const override {
    std::lock_guard<std::mutex> lock(diagMutex_);
    return diag_;
  }

  Result seekTo(double positionSeconds) override {
    if (!accepting_.load()) return Result::Failure;
    if (!hasCurrent_.load()) return Result::InvalidState;
    if (!std::isfinite(positionSeconds) || positionSeconds < 0 ||
        positionSeconds > 86400.0)
      return Result::Failure;
    Track track;
    {
      std::lock_guard<std::mutex> lock(idMutex_);
      track = currentTrackSnapshot_;
    }
    if (track.input.empty()) return Result::InvalidState;
    if (track.durationSeconds > 0)
      positionSeconds = std::min(positionSeconds, track.durationSeconds);
    track.startSeconds = positionSeconds;
    audit("tx=" + auditToken(pairAuditId()) +
          " ev=seek deck=current to=" + auditToken(track.id) +
          " posMs=" + auditMs(positionSeconds) +
          " gen=" + std::to_string(generation_.load()) +
          " reason=seek-clears-next");
    invalidateNextPrep("seek");
    const auto token = ++loadToken_;
    auto cancel = std::make_shared<std::atomic<bool>>(false);
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(loadCancel_);
      loadCancel_ = cancel;
    }
    // Generation-tagged: only this seek's preparation may clear
    // it (see swapCurrent), so a superseded seek never clears a
    // newer seek's pending flag or fakes its SeekCompleted.
    seekPendingToken_.store(token);
    playDesired_.store(!paused_.load());
    startPrep(track, token, cancel, /*isNext=*/false);
    return Result::InProgress;
  }

  Result setVolume(double volume) override {
    if (!accepting_.load()) return Result::Failure;
    if (!std::isfinite(volume)) return Result::Failure;
    volume_.store(clampVolume(volume));
    applyGain();
    return Result::Success;
  }
  Result setMuted(bool muted) override {
    if (!accepting_.load()) return Result::Failure;
    muted_.store(muted);
    applyGain();
    return Result::Success;
  }

  Result unload() override {
    if (!accepting_.load()) return Result::Failure;
    audit("tx=" + auditToken(pairAuditId()) +
          " ev=unload deck=both gen=" +
          std::to_string(generation_.load()) +
          " hasNext=" + (hasNext_.load() ? "1" : "0") +
          " preparing=" + (nextPreparing_.load() ? "1" : "0") +
          " reason=unload");
    ++loadToken_;
    ++nextToken_;
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(loadCancel_);
      cancelPrep(nextCancel_);
    }
    enqueue([this] { applyUnload(); });
    return Result::Success;
  }

  State state() const override { return state_.load(); }
  std::uint64_t generation() const override { return generation_.load(); }
  std::string currentTrackId() const override {
    std::lock_guard<std::mutex> lock(idMutex_);
    return currentId_;
  }
  std::uint64_t positionFrames() const override {
    auto m = mixerSnapshot();
    if (!m) return positionBase_.load();
    return positionBase_.load() + m->currentPositionFrames();
  }
  double positionSeconds() const override {
    return static_cast<double>(positionFrames()) / kSampleRate;
  }
  std::uint64_t underrunFrames() const override {
    auto m = mixerSnapshot();
    std::uint64_t total = underrunBase_.load();
    if (m) total += m->underrunCurrent() + m->underrunNext();
    return total;
  }

  double bufferedSeconds() const override {
    auto d = currentDeckSnapshot();
    return d ? static_cast<double>(d->available()) / kSampleRate : 0.0;
  }
  double durationSeconds() const override {
    std::lock_guard<std::mutex> lock(idMutex_);
    return currentTrackSnapshot_.durationSeconds;
  }
  double volume() const override { return volume_.load(); }
  bool muted() const override { return muted_.load(); }

  void setEventCallback(std::function<void(const Event&)> cb) override {
    std::lock_guard<std::mutex> lock(eventMutex_);
    callback_ = std::move(cb);
    if (!callback_) eventQueue_.clear(); // queued events dropped
  }

  Result shutdown() override {
    bool expected = true;
    if (!accepting_.compare_exchange_strong(expected, false)) {
      // Idempotent: wait for the in-flight shutdown unless we are one
      // of the engine threads (would deadlock).
      if (isEngineThread()) return Result::InProgress;
      if (!waitShutdown(10s)) return Result::InProgress;
      if (eventThread_.joinable()) eventThread_.join();
      if (controlThread_.joinable()) controlThread_.join();
      if (monitorThread_.joinable()) monitorThread_.join();
      return Result::Success;
    }
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(loadCancel_);
      cancelPrep(nextCancel_);
    }
    {
      std::lock_guard<std::mutex> lock(cmdMutex_);
      commands_.clear(); // shutdown rejects/drops pending commands
      commands_.push_back([this] { applyShutdown(); });
    }
    cmdCv_.notify_all();
    if (isEngineThread()) return Result::InProgress;
    if (!waitShutdown(10s)) return Result::InProgress;
    // Guarantee: after shutdown() returns Success, no callback is
    // invoked again (EngineStopped already delivered, event thread
    // drained and joined).
    if (eventThread_.joinable()) eventThread_.join();
    if (controlThread_.joinable()) controlThread_.join();
    if (monitorThread_.joinable()) monitorThread_.join();
    return Result::Success;
  }

 private:
  // ---- helpers ----------------------------------------------------
  static double clampVolume(double v) {
    if (!std::isfinite(v)) return 1.0;
    return std::min(1.0, std::max(0.0, v));
  }
  static bool validTrack(const Track& t) {
    return !t.input.empty() && std::isfinite(t.durationSeconds) &&
           t.durationSeconds >= 0 && t.durationSeconds <= 86400.0 &&
           std::isfinite(t.startSeconds) && t.startSeconds >= 0 &&
           t.startSeconds <= 86400.0;
  }
  // load/seek clear the prepared next: invalidate any in-flight
  // preparation at call time so it cannot install afterwards.
  void invalidateNextPrep(const char* reason = "unspecified") {
    const auto token = ++nextToken_;
    audit("tx=" + auditToken(pairAuditId()) +
          " ev=next_prep_invalidated deck=next token=" +
          std::to_string(token) +
          " gen=" + std::to_string(generation_.load()) +
          " preparing=" + (nextPreparing_.load() ? "1" : "0") +
          " deferred=" +
          (deferredNextReady_.load(std::memory_order_acquire) ? "1"
                                                               : "0") +
          " reason=" + reason);
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(nextCancel_);
    }
    nextPreparing_.store(false);
    skipWhenReady_.store(false);
    deferredNextReady_.store(false, std::memory_order_release);
  }
  void applyGain() {
    if (auto m = mixerSnapshot()) m->setMasterGain(muted_.load() ? 0.0f
                                     : static_cast<float>(volume_.load()));
  }
  bool isEngineThread() const {
    const auto id = std::this_thread::get_id();
    return id == controlThread_.get_id() || id == eventThread_.get_id() ||
           id == monitorThread_.get_id();
  }
  bool waitShutdown(std::chrono::milliseconds timeout) {
    std::unique_lock<std::mutex> lock(shutdownMutex_);
    return shutdownCv_.wait_for(lock, timeout,
                                 [this] { return shutdownDone_; });
  }
  void joinThreads() {
    for (auto* t : {&controlThread_, &eventThread_, &monitorThread_})
      if (t->joinable() && t->get_id() != std::this_thread::get_id())
        t->join();
    // Detached prep threads are bounded (cancel + prebuffer timeout)
    // and only touch atomics/enqueue after cancellation.
    for (int i = 0; i < 200 && prepAlive_.load() > 0; ++i)
      std::this_thread::sleep_for(10ms);
  }
  static void cancelPrep(std::shared_ptr<std::atomic<bool>>& c) {
    if (c) c->store(true);
  }
  bool enqueue(std::function<void()> cmd) {
    {
      std::lock_guard<std::mutex> lock(cmdMutex_);
      if (controlStop_) return false;
      commands_.push_back(std::move(cmd));
    }
    cmdCv_.notify_all();
    return true;
  }
  void emit(EventType type, const std::string& trackId,
            ErrorCode error = ErrorCode::None,
            const std::string& message = {},
            const std::string& stage = {},
            std::int64_t nativeCode = 0) {
    Event ev;
    ev.type = type;
    ev.trackId = trackId;
    ev.generation = generation_.load();
    ev.positionFrames = positionFrames();
    ev.underrunFrames = underrunFrames();
    ev.error = error;
    ev.message = message;
    ev.stage = stage;
    ev.nativeCode = nativeCode;
    {
      std::lock_guard<std::mutex> lock(diagMutex_);
      ev.transition = diag_;
    }
    enqueueEvent(std::move(ev));
  }

  void enqueueEvent(Event ev) {
    {
      std::lock_guard<std::mutex> lock(eventMutex_);
      if (eventStop_) return;
      // Bounded retention: a stalled bridge must not grow memory;
      // oldest non-error events drop first, errors/stopped stay.
      while (eventQueue_.size() >= 256) {
        auto it = std::find_if(eventQueue_.begin(), eventQueue_.end(),
                               [](const Event& e) {
                                 return e.type != EventType::Error &&
                                        e.type != EventType::EngineStopped;
                               });
        if (it == eventQueue_.end()) break;
        eventQueue_.erase(it);
      }
      eventQueue_.push_back(std::move(ev));
    }
    eventCv_.notify_all();
  }

  // Instrumented audit: diagnostic only, emitted from caller /
  // control / prep / monitor threads -- never the audio
  // callback. Bounded line, sanitized by construction above.
  void audit(const std::string& line) {
    Event ev;
    ev.type = EventType::TransitionDiagnostic;
    ev.generation = generation_.load();
    ev.positionFrames = positionFrames();
    ev.audit = line.size() > 900 ? line.substr(0, 900) : line;
    {
      std::lock_guard<std::mutex> lock(diagMutex_);
      ev.transition = diag_;
    }
    enqueueEvent(std::move(ev));
  }
  void setPairAuditId(const std::string& id) {
    std::lock_guard<std::mutex> lock(auditMutex_);
    pairAuditId_ = id;
  }
  std::string pairAuditId() const {
    std::lock_guard<std::mutex> lock(auditMutex_);
    return pairAuditId_;
  }

  // ---- preparation (async prebuffer) ------------------------------
  void startPrep(Track track, std::uint64_t token,
                 std::shared_ptr<std::atomic<bool>> cancel, bool isNext) {
    prepAlive_.fetch_add(1);
    std::thread([this, track, token, cancel, isNext] {
      auto deck = std::make_shared<Deck>();
      DecoderConfig dc;
      dc.ffmpegPath = cfg_.ffmpegPath;
      dc.input = track.input;
      dc.sampleRate = kSampleRate;
      dc.headers = track.headers;
      dc.startSeconds = track.startSeconds;
      const std::string deckName = isNext ? "next" : "current";
      const std::string tx = auditToken(track.auditId);
      const auto prepStarted = std::chrono::steady_clock::now();
      const auto elapsedMs = [&prepStarted] {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
                   std::chrono::steady_clock::now() - prepStarted)
            .count();
      };
      audit("tx=" + tx + " ev=decoder_open_start deck=" + deckName +
            " to=" + auditToken(track.id) +
            " token=" + std::to_string(token) +
            " durMs=" + auditMs(track.durationSeconds) +
            " startMs=" + auditMs(track.startSeconds) +
            " prebufferMs=" + std::to_string(cfg_.prebufferMs));
      ErrorCode failure = ErrorCode::None;
      const bool opened = deck->open(dc);
      audit("tx=" + tx + " ev=decoder_open deck=" + deckName +
            " to=" + auditToken(track.id) +
            " token=" + std::to_string(token) +
            " result=" + (opened ? "success" : "failure") +
            " durationMs=" + std::to_string(elapsedMs()) +
            " spawnError=" + std::to_string(deck->spawnError()));
      if (!opened) {
        failure = ErrorCode::SpawnFailed;
      } else {
        const std::uint64_t target =
            static_cast<std::uint64_t>(cfg_.prebufferMs) * kSampleRate / 1000;
        const auto deadline = std::chrono::steady_clock::now() +
                              std::chrono::milliseconds(cfg_.prebufferTimeoutMs);
        bool firstPcmLogged = false;
        for (;;) {
          if (!firstPcmLogged && deck->available() > 0) {
            firstPcmLogged = true;
            audit("tx=" + tx + " ev=decode_start deck=" + deckName +
                  " to=" + auditToken(track.id) +
                  " token=" + std::to_string(token) +
                  " durationMs=" + std::to_string(elapsedMs()) +
                  " bufferFrames=" +
                  std::to_string(deck->available()) +
                  " bufferMs=" +
                  std::to_string(deck->available() * 1000 / kSampleRate));
          }
          if (cancel->load() || !accepting_.load()) {
            failure = ErrorCode::Cancelled;
            break;
          }
          if (deck->available() >= target || deck->eof()) break;
          if (deck->decodeFailed()) {
            failure = ErrorCode::DecodeFailed;
            break;
          }
          if (std::chrono::steady_clock::now() >= deadline) {
            failure = ErrorCode::PrebufferTimeout;
            break;
          }
          std::this_thread::sleep_for(5ms);
        }
      }
      std::int64_t nativeCode = deck->spawnError();
      if (failure != ErrorCode::None) {
        if (auto code = deck->exitCode()) nativeCode = *code;
        deck->stop(); // no abandoned decoder
        if (nativeCode == 0)
          if (auto code = deck->exitCode()) nativeCode = *code;
      }
      const std::string failStage =
          failure == ErrorCode::SpawnFailed ? "process-spawn"
          : failure == ErrorCode::PrebufferTimeout ? "prebuffer"
          : deck->failureStage();
      const std::string failMessage =
          deck->stderrTail().empty()
              ? std::string("track preparation failed")
              : deck->stderrTail();
      audit("tx=" + tx + " ev=prebuffer_result deck=" + deckName +
            " to=" + auditToken(track.id) +
            " token=" + std::to_string(token) +
            " result=" +
            (failure == ErrorCode::None
                 ? "success"
                 : failure == ErrorCode::Cancelled ? "cancelled"
                                                    : "failure") +
            " stage=" + auditToken(failStage) +
            " nativeCode=" + std::to_string(nativeCode) +
            " durationMs=" + std::to_string(elapsedMs()) +
            " bufferFrames=" + std::to_string(deck->available()) +
            " bufferMs=" +
            std::to_string(deck->available() * 1000 / kSampleRate) +
            " eof=" + (deck->eof() ? "1" : "0") +
            " exhausted=" + (deck->exhausted() ? "1" : "0") +
            " decodeFailed=" + (deck->decodeFailed() ? "1" : "0"));
      enqueue([this, track, token, isNext, deck, failure, nativeCode,
               failStage, failMessage] {
        applyPrepared(track, token, isNext, deck, failure, nativeCode,
                      failStage, failMessage);
      });
      prepAlive_.fetch_sub(1);
    }).detach(); // bounded by cancel+timeout; shutdown waits prepAlive_
  }

  // ---- control thread ---------------------------------------------
  void controlLoop() {
    for (;;) {
      std::function<void()> cmd;
      {
        std::unique_lock<std::mutex> lock(cmdMutex_);
        cmdCv_.wait(lock, [this] { return controlStop_ || !commands_.empty(); });
        if (commands_.empty()) {
          if (controlStop_) return;
          continue;
        }
        cmd = std::move(commands_.front());
        commands_.pop_front();
      }
      cmd();
    }
  }

  void applyPrepared(const Track& track, std::uint64_t token, bool isNext,
                     std::shared_ptr<Deck> deck, ErrorCode failure,
                     std::int64_t nativeCode = 0,
                     const std::string& failStage = "pcm-decode",
                     const std::string& failMessage =
                         "track preparation failed") {
    const bool stale =
        isNext ? token != nextToken_.load() : token != loadToken_.load();
    if (stale || !accepting_.load()) {
      audit("tx=" + auditToken(track.auditId) +
            " ev=prepared_dropped deck=" + (isNext ? "next" : "current") +
            " to=" + auditToken(track.id) +
            " token=" + std::to_string(token) +
            " currentToken=" +
            std::to_string(isNext ? nextToken_.load() : loadToken_.load()) +
            " gen=" + std::to_string(generation_.load()) +
            " bufferFrames=" +
            std::to_string(deck ? deck->available() : 0) +
            " pairTx=" + auditToken(pairAuditId()) +
            " reason=" + (stale ? "stale-token" : "not-accepting"));
      if (deck) deck->stop();
      return; // superseded: silently dropped, no stale event
    }
    if (isNext) nextPreparing_.store(false);
    if (failure != ErrorCode::None) {
      if (!isNext) {
        if (deferredNextDeck_) deferredNextDeck_->stop();
        deferredNextDeck_.reset();
        deferredNextReady_.store(false, std::memory_order_release);
        // A failed seek must not leave its pending flag behind
        // for a later load to misread as a completed seek.
        std::uint64_t expected = token;
        seekPendingToken_.compare_exchange_strong(expected, 0);
        if (!hasCurrent_.load()) state_.store(State::Error);
      }
      if (isNext) {
        skipWhenReady_.store(false);
        if (deferredNextDeck_) {
          deferredNextDeck_->stop();
          deferredNextDeck_.reset();
          deferredNextReady_.store(false, std::memory_order_release);
        }
      }
      audit("tx=" + auditToken(track.auditId) +
            " ev=prepared_failed deck=" + (isNext ? "next" : "current") +
            " to=" + auditToken(track.id) +
            " token=" + std::to_string(token) +
            " gen=" + std::to_string(generation_.load()) +
            " stage=" + auditToken(failStage) +
            " nativeCode=" + std::to_string(nativeCode) +
            " pairTx=" + auditToken(pairAuditId()) +
            " bufferFrames=" +
            std::to_string(deck ? deck->available() : 0));
      emit(EventType::Error, track.id, failure, failMessage,
           failStage, nativeCode);
      return;
    }
    if (!isNext) {
      swapCurrent(track, std::move(deck), /*clearNext=*/true, token);
    } else if (mixer_ && mixer_->phase() != Phase::Before) {
      audit("tx=" + auditToken(track.auditId) +
            " ev=next_deferred deck=next to=" + auditToken(track.id) +
            " token=" + std::to_string(token) +
            " phase=" + auditPhase(mixer_->phase()) +
            " gen=" + std::to_string(generation_.load()) +
            " bufferFrames=" + std::to_string(deck->available()) +
            " bufferMs=" +
            std::to_string(deck->available() * 1000 / kSampleRate) +
            " pairTx=" + auditToken(pairAuditId()) +
            " reason=phase-not-before");
      // Never abort a sounding fade (or the After window before
      // promotion) to swap the next deck: hold the preparation
      // and apply it at promotion, or from the monitor if the
      // fading next deck dies and the phase falls back.
      if (deferredNextDeck_) deferredNextDeck_->stop();
      deferredNextTrack_ = track;
      deferredNextDeck_ = std::move(deck);
      deferredNextReady_.store(true, std::memory_order_release);
    } else {
      const std::uint64_t bufferFrames = deck->available();
      const bool exhausted = deck->exhausted();
      const std::uint64_t minNext = kSampleRate / 2;
      nextTrack_ = track;
      nextDeck_ = std::move(deck);
      publishNextDeck(nextDeck_);
      hasNext_.store(true);
      // Adopt only now, on install: from here the pair's
      // lines (planning/mixer/cancel/skip/promote) carry
      // this id; prevTx names the pair it replaced.
      const std::string prevTx = pairAuditId();
      setPairAuditId(track.auditId);
      audit("tx=" + auditToken(track.auditId) +
            " ev=next_installed deck=next prevTx=" +
            auditToken(prevTx) + " from=" +
            auditToken(currentTrack_.id) + " to=" +
            auditToken(track.id) +
            " token=" + std::to_string(token) +
            " gen=" + std::to_string(generation_.load()) +
            " bufferFrames=" + std::to_string(bufferFrames) +
            " bufferMs=" +
            std::to_string(bufferFrames * 1000 / kSampleRate) +
            " nextReady=" +
            ((bufferFrames >= minNext || exhausted) ? "1" : "0") +
            " nextReadyReason=" +
            (bufferFrames >= minNext ? "enough-pcm"
             : exhausted             ? "exhausted"
                                     : "below-min-pcm") +
            " minNextFrames=" + std::to_string(minNext) +
            " exhausted=" + (exhausted ? "1" : "0"));
      rebuildMixer("next-installed", track.auditId);
      emit(EventType::TransitionPlanned, track.id);
      if (skipWhenReady_.exchange(false)) applySkip();
    }
  }

  // Stop device (quiesces callback), swap decks/mixer, restart if
  // playing. Same ma_device object is reused across tracks.
  //
  // Backend is pinned, never a silent fallback chain: WASAPI on
  // Windows (shared mode, explicit below; exclusive is never
  // requested), platform defaults elsewhere (AAudio first on
  // Android). A miniaudio log callback keeps the last backend
  // error line so device failures carry the backend's own words
  // alongside the ma_result; the Windows facade adds the WASAPI
  // HRESULT probe on top (miniaudio does not expose it).
  static void deviceLogCallback(void* userData, ma_uint32 level,
                                const char* message) {
    if (level > MA_LOG_LEVEL_WARNING || !message) return;
    auto* self = static_cast<Engine*>(userData);
    std::string line;
    for (const char* p = message; *p && line.size() < 160; ++p) {
      const unsigned char c = static_cast<unsigned char>(*p);
      if (c == '\n' || c == '\r') break;
      line += (c >= 0x20 && c < 0x7f) ? static_cast<char>(c) : '?';
    }
    if (line.empty()) return;
    std::lock_guard<std::mutex> lock(self->deviceLogMutex_);
    self->lastDeviceLog_ = std::move(line);
  }
  std::string lastDeviceLog() {
    std::lock_guard<std::mutex> lock(deviceLogMutex_);
    return lastDeviceLog_;
  }
  bool ensureLog() {
    if (log_) return true;
    log_ = std::make_unique<ma_log>();
    if (ma_log_init(nullptr, log_.get()) != MA_SUCCESS) {
      log_.reset();
      return false;
    }
    ma_log_register_callback(
        log_.get(),
        ma_log_callback_init(&Engine::deviceLogCallback, this));
    return true;
  }
  bool ensureDevice() {
    if (device_) return true;
    lastDeviceStage_ = "device-init";
    if (!ensureLog()) return false;
    ma_device_config dc = ma_device_config_init(ma_device_type_playback);
    dc.playback.format = ma_format_f32;
    dc.playback.channels = kChannels;
    dc.playback.shareMode = ma_share_mode_shared; // never exclusive
    dc.sampleRate = kSampleRate;
    dc.dataCallback = &Engine::dataCallback;
    dc.pUserData = this;
    device_ = std::make_unique<ma_device>();
    ma_result result;
#if defined(_WIN32)
    // Pinned WASAPI context: no DirectSound/WinMM/null fallback
    // silently standing in for WASAPI on Windows.
    if (!context_) {
      ma_context_config cc = ma_context_config_init();
      cc.pLog = log_.get();
      context_ = std::make_unique<ma_context>();
      const ma_backend backends[] = {ma_backend_wasapi};
      result = ma_context_init(backends, 1, &cc, context_.get());
      lastDeviceResult_.store(static_cast<std::int64_t>(result));
      if (result != MA_SUCCESS) {
        context_.reset();
        device_.reset();
        return false;
      }
    }
    result = ma_device_init(context_.get(), &dc, device_.get());
    if (result == MA_SUCCESS && context_->backend != ma_backend_wasapi)
      result = MA_INVALID_OPERATION; // not WASAPI: refuse, no fallback
#else
    // Platform backend order with per-backend retry (AAudio ->
    // OpenSL on Android, null last in tests), as before; only
    // the log capture is new.
    ma_context_config cc = ma_context_config_init();
    cc.pLog = log_.get();
    result = ma_device_init_ex(nullptr, 0, &cc, &dc, device_.get());
#endif
    if (result == MA_SUCCESS &&
        device_->playback.shareMode != ma_share_mode_shared)
      result = MA_INVALID_OPERATION; // backend ignored shared mode
    lastDeviceResult_.store(static_cast<std::int64_t>(result));
    if (result != MA_SUCCESS) {
      if (device_->pContext) ma_device_uninit(device_.get());
      device_.reset();
      return false;
    }
    return true;
  }
  void stopDevice() {
    if (device_ && deviceStarted_) ma_device_stop(device_.get());
    deviceStarted_ = false;
  }
  bool startDevice() {
    if (!ensureDevice()) return false;
    if (deviceStarted_) return true;
    lastDeviceStage_ = "device-start";
    ma_result result = ma_device_start(device_.get());
    lastDeviceResult_.store(static_cast<std::int64_t>(result));
    if (result != MA_SUCCESS) return false;
    deviceStarted_ = true;
    return true;
  }
  void emitDeviceError(const std::string& trackId) {
    std::string message = "audio device failed";
    const std::string backend = lastDeviceLog();
    if (!backend.empty()) message += ": " + backend;
    emit(EventType::Error, trackId, ErrorCode::DeviceFailed, message,
         lastDeviceStage_, lastDeviceResult_.load());
  }

  // ---- transition planning (control thread) -----------------------
  // Plan for current -> prepared next. positionSeconds is the
  // planning origin (absolute current-track position); the
  // returned startFrame is relative to it. Off / no-next /
  // unknown-duration plans never enter Crossfading on schedule;
  // real EOF switches decks.
  TransitionPlan computePlan(double positionSeconds) {
    TransitionRequest req;
    req.mode = toInternal(mode_.load());
    req.hasNext = hasNext_.load() && nextDeck_ != nullptr;
    req.currentPositionSeconds = positionSeconds;
    req.currentDurationSeconds = currentTrack_.durationSeconds;
    req.nextStartSeconds = nextTrack_.startSeconds;
    req.crossfadeSeconds = crossfadeSeconds_.load();
    return planTransition(req);
  }

  void storeDiagnostics(const TransitionPlan& plan,
                        double positionSeconds) {
    TransitionDiagnostics diag;
    diag.hasPlan = hasNext_.load();
    // Executable scheduled fade? DurationUnknown plans are
    // still stored/emitted (TransitionPlanned) so bridges can
    // show the fallback, but they are not valid timed fades.
    const double startAbsolute = positionSeconds + plan.startInSeconds;
    diag.validPlan =
        diag.hasPlan && plan.fadeSeconds > 0.0 &&
        plan.kind != loma::TransitionKind::Off &&
        plan.fallbackReason != loma::FallbackReason::DurationUnknown &&
        std::isfinite(positionSeconds) &&
        std::isfinite(plan.startInSeconds) &&
        std::isfinite(plan.exitSeconds) &&
        plan.exitSeconds > startAbsolute;
    diag.requestedMode = mode_.load();
    diag.kind = toApi(plan.kind);
    diag.fallbackReason = toApi(plan.fallbackReason);
    diag.currentTrackId = currentTrack_.id;
    diag.nextTrackId = hasNext_.load() ? nextTrack_.id : std::string{};
    diag.fadeSeconds = plan.fadeSeconds;
    diag.startInSeconds = plan.startInSeconds;
    diag.exitSeconds = plan.exitSeconds;
    diag.entrySeconds = plan.entrySeconds;
    diag.planRevision = ++diagRevision_;
    std::lock_guard<std::mutex> lock(diagMutex_);
    diag_ = std::move(diag);
  }

  void clearDiagnostics() {
    std::lock_guard<std::mutex> lock(diagMutex_);
    diag_ = TransitionDiagnostics{};
    diag_.requestedMode = mode_.load();
  }

  void applyTransitionMode(TransitionMode mode,
                           double crossfadeSeconds,
                           const std::string& auditId = {}) {
    const std::string tx = auditId.empty() ? pairAuditId() : auditId;
    const bool changed = mode_.load() != mode ||
                         crossfadeSeconds_.load() != crossfadeSeconds;
    const bool willRebuild = hasCurrent_.load() && hasNext_.load() &&
                             mixer_ &&
                             mixer_->phase() == Phase::Before;
    audit("tx=" + auditToken(tx) +
          " ev=apply_transition_mode mode=" + toString(mode) +
          " pairTx=" + auditToken(pairAuditId()) +
          " fadeMs=" + auditMs(crossfadeSeconds) +
          " changed=" + (changed ? "1" : "0") +
          " hasCurrent=" + (hasCurrent_.load() ? "1" : "0") +
          " hasNext=" + (hasNext_.load() ? "1" : "0") +
          " phase=" +
          (mixer_ ? auditPhase(mixer_->phase()) : "none") +
          " updatePlanCalled=0 why=" +
          (willRebuild ? "mixer-rebuild"
           : !hasNext_.load() ? "no-next-prepared"
           : !mixer_          ? "no-mixer"
                              : "phase-not-before"));
    mode_.store(mode);
    crossfadeSeconds_.store(crossfadeSeconds);
    cfg_.transitionMode = mode;
    cfg_.crossfadeEnabled = mode == TransitionMode::Crossfade;
    cfg_.crossfadeSeconds = crossfadeSeconds;
    // Rebuild the pending plan if next is ready. A fade already
    // running is never restarted by a mode change; the new mode
    // applies to the following transition.
    if (hasCurrent_.load() && hasNext_.load() && mixer_ &&
        mixer_->phase() == Phase::Before) {
      rebuildMixer("mode-change", tx);
      emit(EventType::TransitionPlanned, nextTrack_.id);
    }
  }

  // Rebuild mixer over current/next decks, preserving position base.
  // auditContext: tx for the planning_skipped line when no
  // next is installed (the pair just cleared/consumed, or
  // the pair a mode change was requested for). Empty falls
  // back to the installed pair id.
  void rebuildMixer(const char* reason = "unspecified",
                    const std::string& auditContext = {}) {
    const bool wasStarted = deviceStarted_;
    stopDevice();
    if (mixer_) {
      underrunBase_.fetch_add(mixer_->underrunCurrent() +
                              mixer_->underrunNext());
      positionBase_.fetch_add(mixer_->currentPositionFrames());
    }
    publishMixer(nullptr);
    mixer_.reset();
    if (!currentDeck_) return;
    if (!nextDeck_) nextDeck_ = Deck::empty();
    const double position =
        static_cast<double>(positionBase_.load()) / kSampleRate;
    TransitionPlan plan = computePlan(position);
    if (hasNext_.load()) storeDiagnostics(plan, position);
    mixer_ = std::make_shared<Mixer>(*currentDeck_, *nextDeck_, plan);
    if (hasNext_.load()) {
      const auto diag = transitionDiagnostics();
      audit("tx=" + auditToken(nextTrack_.auditId) +
            " ev=planning deck=both from=" +
            auditToken(currentTrack_.id) + " to=" +
            auditToken(nextTrack_.id) +
            " gen=" + std::to_string(generation_.load()) +
            " mode=" + toString(mode_.load()) +
            " fadeReqMs=" + auditMs(crossfadeSeconds_.load()) +
            " posMs=" + auditMs(position) +
            " curDurMs=" + auditMs(currentTrack_.durationSeconds) +
            " nextDurMs=" + auditMs(nextTrack_.durationSeconds) +
            " kind=" + loma::toString(plan.kind) +
            " fallback=" + loma::toString(plan.fallbackReason) +
            " validPlan=" + (diag.validPlan ? "1" : "0") +
            " fadeMs=" + auditMs(plan.fadeSeconds) +
            " startInMs=" + auditMs(plan.startInSeconds) +
            " exitMs=" + auditMs(plan.exitSeconds) +
            " entryMs=" + auditMs(plan.entrySeconds) +
            " startFrame=" +
            std::to_string(plan.crossfade.startFrame) +
            " fadeFrames=" +
            std::to_string(plan.crossfade.fadeFrames) +
            " planRevision=" + std::to_string(diag.planRevision) +
            " bufferNextFrames=" +
            std::to_string(nextDeck_ ? nextDeck_->available() : 0) +
            " updatePlanCalled=0 why=mixer-rebuild-" + reason);
    } else {
      audit("tx=" +
            auditToken(auditContext.empty() ? pairAuditId()
                                           : auditContext) +
            " ev=planning_skipped deck=both pairTx=" +
            auditToken(pairAuditId()) + " from=" +
            auditToken(currentTrack_.id) +
            " gen=" + std::to_string(generation_.load()) +
            " mode=" + toString(mode_.load()) +
            " posMs=" + auditMs(position) +
            " curDurMs=" + auditMs(currentTrack_.durationSeconds) +
            " updatePlanCalled=0 why=no-next-" + reason);
    }
    publishMixer(mixer_);
    applyGain();
    if (wasStarted || playDesired_.load()) {
      if (startDevice()) {
        if (!paused_.load()) state_.store(State::Playing);
      } else if (wasStarted && !paused_.load()) {
        // Device was running and failed to restart: surface it
        // instead of reporting Playing over silence. swapCurrent
        // stops the device first (wasStarted=false) and emits its
        // own device error, so this cannot double-report a load.
        state_.store(State::Error);
        emitDeviceError(currentTrack_.id);
      }
    }
  }

  // prepToken identifies the load/seek preparation causing the
  // swap (0 for skip/promote); a seek only completes here when
  // its own token is still the pending one.
  void swapCurrent(const Track& track, std::shared_ptr<Deck> deck,
                   bool clearNext, std::uint64_t prepToken = 0) {
    // Pair this swap clears (load/seek) or consumes
    // (skip/promote): labels swap_current + planning_skipped
    // even though the installed pair id is cleared below.
    const std::string swapTx =
        pairAuditId().empty() ? track.auditId : pairAuditId();
    stopDevice();
    if (mixer_) {
      underrunBase_.fetch_add(mixer_->underrunCurrent() +
                              mixer_->underrunNext());
      publishMixer(nullptr);
      mixer_.reset();
    }
    if (currentDeck_) currentDeck_->stop();
    if (clearNext) {
      if (nextDeck_) nextDeck_->stop();
      nextDeck_ = Deck::empty();
      hasNext_.store(false);
      nextTrack_ = Track{};
      if (deferredNextDeck_) deferredNextDeck_->stop();
      deferredNextDeck_.reset();
      deferredNextReady_.store(false, std::memory_order_release);
      skipWhenReady_.store(false);
    }
    currentTrack_ = track;
    {
      std::lock_guard<std::mutex> lock(idMutex_);
      currentId_ = track.id;
      currentTrackSnapshot_ = track;
    }
    currentDeck_ = std::move(deck);
    publishCurrentDeck(currentDeck_);
    publishNextDeck(nextDeck_);
    hasCurrent_.store(true);
    clearDiagnostics();
    positionBase_.store(static_cast<std::uint64_t>(
        track.startSeconds * static_cast<double>(kSampleRate) + 0.5));
    generation_.fetch_add(1);
    startedEmitted_.store(false);
    endedEmitted_.store(false);
    decodeErrorEmitted_.store(false);
    // Only the current seek clears its own pending token; a
    // newer seek stored after this preparation started keeps
    // its flag (its token differs, so the CAS fails).
    std::uint64_t expectedSeek = prepToken;
    const bool wasSeek =
        prepToken != 0 &&
        seekPendingToken_.compare_exchange_strong(expectedSeek, 0);
    if (!wasSeek) paused_.store(false);
    audit("tx=" + auditToken(swapTx) +
          " ev=swap_current deck=current pairTx=" +
          auditToken(pairAuditId()) +
          " to=" + auditToken(track.id) +
          " gen=" + std::to_string(generation_.load()) +
          " clearNext=" + (clearNext ? "1" : "0") +
          " wasSeek=" + (wasSeek ? "1" : "0") +
          " startMs=" + auditMs(track.startSeconds) +
          " durMs=" + auditMs(track.durationSeconds) +
          " bufferFrames=" +
          std::to_string(currentDeck_ ? currentDeck_->available() : 0));
    rebuildMixer(clearNext ? "swap-current-clear-next" : "swap-current",
                 swapTx);
    // The pair is gone either way (cleared or consumed by
    // skip/promote): later lines must not inherit its id.
    // A deferred next adopts its own id on install.
    setPairAuditId("");
    if (wasSeek) emit(EventType::SeekCompleted, track.id);
    if (playDesired_.load() && !paused_.load()) {
      if (startDevice()) {
        // Device Start() is not playback: TrackStarted is emitted
        // by the monitor once frames are actually consumed.
        state_.store(State::Playing);
      } else {
        state_.store(State::Error);
        emitDeviceError(track.id);
      }
    } else {
      state_.store(paused_.load() ? State::Paused : State::Ready);
    }
  }

  void applyPlay() {
    if (!hasCurrent_.load()) return;
    const bool wasPaused = paused_.exchange(false);
    if (!startDevice()) {
      state_.store(State::Error);
      emitDeviceError(currentTrack_.id);
      return;
    }
    state_.store(State::Playing);
    if (wasPaused)
      emit(EventType::PlaybackResumed, currentTrack_.id);
  }

  // Control thread: drop the prepared next deck + plan and
  // rebuild the mixer over the current deck alone. The fade
  // may have started after cancelPrepareNext() checked; never
  // cut a sounding fade here.
  void applyCancelPrepareNext() {
    const std::string cancelTx = pairAuditId();
    if (mixer_ && mixer_->phase() != Phase::Before) {
      audit("tx=" + auditToken(cancelTx) +
            " ev=cancel_applied deck=next result=refused"
            " phase=" + auditPhase(mixer_->phase()) +
            " gen=" + std::to_string(generation_.load()) +
            " token=" + std::to_string(nextToken_.load()) +
            " reason=phase-not-before");
      return;
    }
    audit("tx=" + auditToken(cancelTx) +
          " ev=cancel_applied deck=next result=success"
          " from=" + auditToken(currentTrack_.id) +
          " to=" + auditToken(nextTrack_.id) +
          " gen=" + std::to_string(generation_.load()) +
          " token=" + std::to_string(nextToken_.load()) +
          " hasNext=" + (hasNext_.load() ? "1" : "0") +
          " preparing=" + (nextPreparing_.load() ? "1" : "0") +
          " deferred=" + (deferredNextDeck_ ? "1" : "0") +
          " bufferNextFrames=" +
          std::to_string(nextDeck_ ? nextDeck_->available() : 0));
    // Invalidate + cancel any in-flight preparation so a late
    // applyPrepared is dropped as stale.
    const auto token = ++nextToken_;
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(nextCancel_);
    }
    if (nextToken_.load() == token) nextPreparing_.store(false);
    skipWhenReady_.store(false);
    if (deferredNextDeck_) deferredNextDeck_->stop();
    deferredNextDeck_.reset();
    deferredNextReady_.store(false, std::memory_order_release);
    if (nextDeck_) nextDeck_->stop();
    nextDeck_ = Deck::empty();
    publishNextDeck(nextDeck_);
    hasNext_.store(false);
    nextTrack_ = Track{};
    clearDiagnostics();
    setPairAuditId("");
    if (hasCurrent_.load() && currentDeck_)
      rebuildMixer("cancel-prepare-next", cancelTx);
  }

  void applySkip() {
    if (!hasNext_.load() || !nextDeck_) {
      audit("tx=" + auditToken(pairAuditId()) +
            " ev=skip deck=next result=no-next gen=" +
            std::to_string(generation_.load()));
      return;
    }
    auto m = mixerSnapshot();
    audit("tx=" + auditToken(pairAuditId()) +
          " ev=skip deck=both from=" + auditToken(currentTrack_.id) +
          " to=" + auditToken(nextTrack_.id) +
          " phase=" + (m ? auditPhase(m->phase()) : "none") +
          " gen=" + std::to_string(generation_.load()) +
          " fadePosFrames=" +
          std::to_string(m ? m->fadePositionFrames() : 0) +
          " gainCurrent=" + auditNum(m ? m->gainCurrent() : 1.0) +
          " gainNext=" + auditNum(m ? m->gainNext() : 0.0));
    if (m && m->phase() == Phase::Crossfading) {
      m->requestSkipToNext(); // monitor promotes on completion
      return;
    }
    if (m && m->phase() == Phase::After) {
      applyPromote(); // already sounding: same as promotion
      return;
    }
    const std::string oldId = currentTrack_.id;
    auto deck = nextDeck_;
    nextDeck_ = Deck::empty();
    hasNext_.store(false);
    const Track track = nextTrack_;
    nextTrack_ = Track{};
    emit(EventType::TrackEnded, oldId);
    playDesired_.store(true);
    skipWhenReady_.store(false);
    swapCurrent(track, std::move(deck), /*clearNext=*/false);
  }

  // Crossfade finished: incoming deck becomes current.
  void applyPromote() {
    if (!hasNext_.load() || !nextDeck_) {
      audit("tx=" + auditToken(pairAuditId()) +
            " ev=promote deck=next result=no-next gen=" +
            std::to_string(generation_.load()));
      return;
    }
    audit("tx=" + auditToken(pairAuditId()) +
          " ev=promote deck=both from=" + auditToken(currentTrack_.id) +
          " to=" + auditToken(nextTrack_.id) +
          " gen=" + std::to_string(generation_.load()) +
          " incomingPosFrames=" +
          std::to_string(mixer_ ? mixer_->nextPositionFrames() : 0) +
          " fadePosFrames=" +
          std::to_string(mixer_ ? mixer_->fadePositionFrames() : 0) +
          " gainCurrent=" +
          auditNum(mixer_ ? mixer_->gainCurrent() : 0.0) +
          " gainNext=" + auditNum(mixer_ ? mixer_->gainNext() : 1.0) +
          " deferred=" + (deferredNextDeck_ ? "1" : "0"));
    const std::uint64_t incomingPos =
        mixer_ ? mixer_->nextPositionFrames() : 0;
    const std::string oldId = currentTrack_.id;
    auto deck = nextDeck_;
    nextDeck_ = Deck::empty();
    hasNext_.store(false);
    const Track track = nextTrack_;
    nextTrack_ = Track{};
    emit(EventType::TrackEnded, oldId);
    swapCurrent(track, std::move(deck), /*clearNext=*/false);
    // Heard position: deck start offset + frames consumed in
    // the fade.
    positionBase_.store(
        incomingPos +
        static_cast<std::uint64_t>(track.startSeconds *
                                       static_cast<double>(kSampleRate) +
                                   0.5));
    installDeferredNext();
  }

  void installDeferredNext() {
    if (!deferredNextDeck_) return;
    if (!deferredNextReady_.load(std::memory_order_acquire)) {
      audit("tx=" + auditToken(deferredNextTrack_.auditId) +
            " ev=deferred_dropped deck=next to=" +
            auditToken(deferredNextTrack_.id) +
            " gen=" + std::to_string(generation_.load()) +
            " pairTx=" + auditToken(pairAuditId()) +
            " reason=invalidated");
      // Invalidated by a load/seek still in flight: drop it.
      deferredNextDeck_->stop();
      deferredNextDeck_.reset();
      return;
    }
    const std::string prevTx = pairAuditId();
    setPairAuditId(deferredNextTrack_.auditId);
    audit("tx=" + auditToken(deferredNextTrack_.auditId) +
          " ev=deferred_installed deck=next prevTx=" +
          auditToken(prevTx) + " from=" +
          auditToken(currentTrack_.id) + " to=" +
          auditToken(deferredNextTrack_.id) +
          " gen=" + std::to_string(generation_.load()) +
          " bufferFrames=" +
          std::to_string(deferredNextDeck_->available()));
    if (nextDeck_) nextDeck_->stop();
    nextTrack_ = deferredNextTrack_;
    nextDeck_ = std::move(deferredNextDeck_);
    deferredNextDeck_.reset();
    deferredNextReady_.store(false, std::memory_order_release);
    publishNextDeck(nextDeck_);
    hasNext_.store(true);
    rebuildMixer("deferred-installed", deferredNextTrack_.auditId);
    emit(EventType::TransitionPlanned, nextTrack_.id);
    if (skipWhenReady_.exchange(false)) applySkip();
  }

  // Monitor-enqueued: fading next died, phase fell back to
  // Before; install the deferred preparation as the new next.
  void applyDeferredNext() {
    if (!deferredNextDeck_) return;
    if (mixer_ && mixer_->phase() != Phase::Before) return;
    installDeferredNext();
  }

  void applyUnload() {
    stopDevice();
    publishMixer(nullptr);
    if (currentDeck_) currentDeck_->stop();
    if (nextDeck_) nextDeck_->stop();
    if (deferredNextDeck_) deferredNextDeck_->stop();
    deferredNextDeck_.reset();
    deferredNextReady_.store(false, std::memory_order_release);
    mixer_.reset();
    publishCurrentDeck(nullptr);
    publishNextDeck(nullptr);
    currentDeck_.reset();
    nextDeck_ = Deck::empty();
    hasCurrent_.store(false);
    hasNext_.store(false);
    nextPreparing_.store(false);
    skipWhenReady_.store(false);
    seekPendingToken_.store(0);
    playDesired_.store(false);
    paused_.store(false);
    positionBase_.store(0);
    clearDiagnostics();
    setPairAuditId("");
    currentTrack_ = Track{};
    nextTrack_ = Track{};
    {
      std::lock_guard<std::mutex> lock(idMutex_);
      currentId_.clear();
      currentTrackSnapshot_ = Track{};
    }
    generation_.fetch_add(1);
    state_.store(State::Idle);
    emit(EventType::TrackUnloaded, "");
  }

  void applyShutdown() {
    stopDevice();
    publishMixer(nullptr);
    if (currentDeck_) currentDeck_->stop();
    if (nextDeck_) nextDeck_->stop();
    if (deferredNextDeck_) deferredNextDeck_->stop();
    deferredNextDeck_.reset();
    deferredNextReady_.store(false, std::memory_order_release);
    mixer_.reset();
    publishCurrentDeck(nullptr);
    publishNextDeck(nullptr);
    currentDeck_.reset();
    nextDeck_.reset();
    if (device_) {
      ma_device_uninit(device_.get());
      device_.reset();
    }
    if (context_) {
      ma_context_uninit(context_.get());
      context_.reset();
    }
    if (log_) {
      ma_log_uninit(log_.get());
      log_.reset();
    }
    state_.store(State::Stopped);
    emit(EventType::EngineStopped, currentTrack_.id);
    {
      std::lock_guard<std::mutex> lock(cmdMutex_);
      controlStop_ = true;
    }
    monitorStop_.store(true);
    {
      std::lock_guard<std::mutex> lock(eventMutex_);
      eventStop_ = true; // event thread drains queue, then exits
    }
    eventCv_.notify_all();
    {
      std::lock_guard<std::mutex> lock(shutdownMutex_);
      shutdownDone_ = true;
    }
    shutdownCv_.notify_all();
  }

  // ---- monitor thread ---------------------------------------------
  // Shared audit snapshot of the mixer/decks (monitor thread).
  std::string mixerAudit(const char* event,
                         const std::shared_ptr<Mixer>& m) {
    auto cur = currentDeckSnapshot();
    auto nxt = nextDeckSnapshot();
    const auto diag = transitionDiagnostics();
    const std::uint64_t fadeFrames = m->activeFadeFrames() > 0
        ? m->activeFadeFrames() : m->plannedFadeFrames();
    const double progress = fadeFrames > 0
        ? std::min(1.0, static_cast<double>(m->fadePositionFrames()) /
                            static_cast<double>(fadeFrames))
        : 0.0;
    return "tx=" + auditToken(pairAuditId()) + " ev=" + event +
           " deck=both from=" + auditToken(diag.currentTrackId) +
           " to=" + auditToken(diag.nextTrackId) +
           " gen=" + std::to_string(generation_.load()) +
           " phase=" + auditPhase(m->phase()) +
           " posMs=" + auditMs(positionSeconds()) +
           " curPosFrames=" + std::to_string(m->currentPositionFrames()) +
           " nextPosFrames=" + std::to_string(m->nextPositionFrames()) +
           " outputFrames=" + std::to_string(m->outputFrames()) +
           " plannedStartFrame=" +
           std::to_string(m->plannedStartFrame()) +
           " fadePosFrames=" +
           std::to_string(m->fadePositionFrames()) +
           " fadeFrames=" + std::to_string(fadeFrames) +
           " progress=" + auditNum(progress) +
           " gainCurrent=" + auditNum(m->gainCurrent()) +
           " gainNext=" + auditNum(m->gainNext()) +
           " bufferCurFrames=" +
           std::to_string(cur ? cur->available() : 0) +
           " bufferNextFrames=" +
           std::to_string(nxt ? nxt->available() : 0) +
           " bufferNextMs=" +
           std::to_string((nxt ? nxt->available() : 0) * 1000 /
                          kSampleRate) +
           " nextExhausted=" +
           ((nxt && nxt->exhausted()) ? "1" : "0") +
           " nextReady=" + (m->lastNextReady() ? "1" : "0") +
           " nextReadyEvals=" +
           std::to_string(m->nextReadyEvaluations()) +
           " fadeArmed=" + (m->fadeArmed() ? "1" : "0") +
           " underrunCur=" + std::to_string(m->underrunCurrent()) +
           " underrunNext=" + std::to_string(m->underrunNext()) +
           " planRevision=" + std::to_string(diag.planRevision) +
           " updatePlanCalls=" + std::to_string(m->updatePlanCalls());
  }

  void monitorLoop() {
    std::uint64_t seenGen = 0, seenStarted = 0, seenCompleted = 0;
    std::uint64_t seenUnderrun = 0;
    std::uint64_t seenUpdatePlanCalls = 0;
    Phase seenPhase = Phase::Before;
    bool phaseKnown = false;
    // Weak identity: a rebuilt mixer may reuse the freed
    // mixer's address, a raw pointer would miss the reset.
    std::weak_ptr<Mixer> seenMixer;
    auto lastUnderrunEvent = std::chrono::steady_clock::now() - 2s;
    auto lastProgressAudit = std::chrono::steady_clock::now() - 2s;
    auto lastWaitingAudit = std::chrono::steady_clock::now() - 2s;
    // transition_waiting flood guard: dedupe an unchanged
    // blocker (reminder at most every 10 s) and cap the
    // lines per pair/plan, however long the wait lasts.
    constexpr int kWaitingAuditCap = 10;
    std::string waitingKey;
    std::string waitingSignature;
    int waitingCount = 0;
    auto resetWaiting = [&] {
      waitingKey.clear();
      waitingSignature.clear();
      waitingCount = 0;
      lastWaitingAudit = std::chrono::steady_clock::now() - 2s;
    };
    while (!monitorStop_.load()) {
      std::this_thread::sleep_for(10ms);
      auto m = mixerSnapshot();
      if (!m || !accepting_.load()) {
        // No mixer (unload/shutdown gap): forget observations
        // so the next mixer starts from a clean baseline.
        seenMixer.reset();
        phaseKnown = false;
        resetWaiting();
        continue;
      }
      const std::uint64_t gen = generation_.load();
      if (gen != seenGen || seenMixer.lock() != m) {
        // New track and/or a rebuilt mixer (install/cancel/
        // mode-change/deferred): reset every observation,
        // including the audit timers and waiting cap, so a
        // previous pair's throttle never suppresses this
        // pair's first lines. A fresh mixer's counters start
        // at 0, so baseline them at 0: a fade that started
        // (or completed) before this first poll is still
        // reported exactly once below.
        const bool newMixer = seenMixer.lock() != m;
        seenGen = gen;
        seenMixer = m;
        seenStarted = newMixer ? 0 : m->crossfadeStartedCount();
        seenCompleted = newMixer ? 0 : m->crossfadeCompletedCount();
        seenUnderrun = underrunFrames();
        seenUpdatePlanCalls = newMixer ? 0 : m->updatePlanCalls();
        seenPhase = m->phase();
        phaseKnown = true;
        lastUnderrunEvent = std::chrono::steady_clock::now() - 2s;
        lastProgressAudit = std::chrono::steady_clock::now() - 2s;
        resetWaiting();
      }
      if (m->updatePlanCalls() != seenUpdatePlanCalls) {
        seenUpdatePlanCalls = m->updatePlanCalls();
        audit("tx=" + auditToken(pairAuditId()) +
              " ev=update_plan deck=both gen=" + std::to_string(gen) +
              " calls=" + std::to_string(m->updatePlanCalls()) +
              " accepted=" + std::to_string(m->updatePlanAccepted()) +
              " rejected=" + std::to_string(m->updatePlanRejected()) +
              " startFrame=" +
              std::to_string(m->lastUpdatePlanStartFrame()) +
              " fadeFrames=" +
              std::to_string(m->lastUpdatePlanFadeFrames()) +
              " phase=" + auditPhase(m->phase()) +
              " why=direct-mixer-call");
      }
      if (phaseKnown && m->phase() != seenPhase) {
        audit(mixerAudit("phase_change", m) +
              " fromPhase=" + auditPhase(seenPhase));
        seenPhase = m->phase();
      }
      if (m->crossfadeStartedCount() > seenStarted) {
        seenStarted = m->crossfadeStartedCount();
        if (!paused_.load()) state_.store(State::Crossfading);
        audit(mixerAudit("transition_start", m));
        lastProgressAudit = std::chrono::steady_clock::now();
        emit(EventType::CrossfadeStarted, currentTrackId());
      }
      // Progress/gains while sounding, ~2 lines/s: enough to see
      // the fade advance (or hold) without flooding diagnostics.
      if (m->phase() == Phase::Crossfading && !paused_.load() &&
          std::chrono::steady_clock::now() - lastProgressAudit >=
              500ms) {
        lastProgressAudit = std::chrono::steady_clock::now();
        audit(mixerAudit("transition_progress", m));
      }
      // Planned start reached but the fade has not started:
      // name the blocker (nextReady/buffer/armed/plan).
      // Deduped by blocker signature (10 s reminder) and
      // capped per pair/plan: a stalled next deck must not
      // flood diagnostics at 1 line/s for a whole track.
      if (m->phase() != Phase::Before || !hasNext_.load() ||
          m->crossfadeStartedCount() != 0) {
        resetWaiting();
      } else if (!paused_.load() && playDesired_.load()) {
        const auto diag = transitionDiagnostics();
        const double startAbsolute =
            diag.exitSeconds - diag.fadeSeconds;
        const bool startPassed =
            (diag.validPlan && positionSeconds() >= startAbsolute) ||
            m->outputFrames() >= m->plannedStartFrame();
        if (!startPassed) {
          resetWaiting();
        } else {
          auto nxt = nextDeckSnapshot();
          const std::uint64_t available = nxt ? nxt->available() : 0;
          const bool exhausted = nxt && nxt->exhausted();
          const bool ready =
              available >= m->minNextFrames() || exhausted;
          const char* readyReason =
              available >= m->minNextFrames() ? "enough-pcm"
              : exhausted                     ? "exhausted"
                                              : "below-min-pcm";
          const std::string key =
              pairAuditId() + "|" + std::to_string(gen) + "|" +
              std::to_string(diag.planRevision) + "|" +
              diag.nextTrackId;
          if (key != waitingKey) {
            waitingKey = key;
            waitingSignature.clear();
            waitingCount = 0;
            lastWaitingAudit =
                std::chrono::steady_clock::now() - 2s;
          }
          const std::string signature =
              std::string(ready ? "1" : "0") + "|" + readyReason +
              "|" + (diag.validPlan ? "1" : "0") + "|" +
              toString(diag.fallbackReason) + "|" +
              (m->fadeArmed() ? "1" : "0") + "|" +
              (m->lastNextReady() ? "1" : "0");
          const auto now = std::chrono::steady_clock::now();
          const bool due = now - lastWaitingAudit >= 1s &&
              (signature != waitingSignature ||
               now - lastWaitingAudit >= 10s);
          if (due && waitingCount < kWaitingAuditCap) {
            lastWaitingAudit = now;
            waitingSignature = signature;
            ++waitingCount;
            audit(mixerAudit("transition_waiting", m) +
                  " nextReadyNow=" + (ready ? "1" : "0") +
                  " nextReadyReason=" + readyReason +
                  " minNextFrames=" +
                  std::to_string(m->minNextFrames()) +
                  " validPlan=" + (diag.validPlan ? "1" : "0") +
                  " fallback=" + toString(diag.fallbackReason) +
                  " startAbsMs=" + auditMs(startAbsolute) +
                  " exitMs=" + auditMs(diag.exitSeconds) +
                  " waitingCount=" + std::to_string(waitingCount) +
                  " waitingCap=" +
                  std::to_string(kWaitingAuditCap) +
                  " capped=" +
                  (waitingCount >= kWaitingAuditCap ? "1" : "0"));
          }
        }
      }
      if (skipWhenReady_.load() && hasNext_.load() &&
          m->phase() == Phase::Before) {
        auto nxt = nextDeckSnapshot();
        if (nxt && (nxt->exhausted() ||
                    nxt->available() >=
                        static_cast<std::uint64_t>(kSampleRate / 2)))
          enqueue([this] {
            if (skipWhenReady_.exchange(false)) applySkip();
          });
      }
      if (deferredNextReady_.load(std::memory_order_acquire) &&
          m->phase() == Phase::Before &&
          !deferredInstallQueued_.exchange(true)) {
        enqueue([this] {
          deferredInstallQueued_.store(false);
          applyDeferredNext();
        });
      }
      if (m->crossfadeCompletedCount() > seenCompleted) {
        seenCompleted = m->crossfadeCompletedCount();
        audit(mixerAudit("transition_complete", m));
        emit(EventType::CrossfadeCompleted, currentTrackId());
        enqueue([this] { applyPromote(); });
        continue;
      }
      const std::uint64_t under = underrunFrames();
      if (under > seenUnderrun) {
        seenUnderrun = under;
        const auto now = std::chrono::steady_clock::now();
        if (now - lastUnderrunEvent >= 1s) {
          lastUnderrunEvent = now;
          emit(EventType::Underrun, currentTrackId(), ErrorCode::None,
             "render underrun", "render-underrun",
             static_cast<std::int64_t>(under));
        }
      }
      if (hasCurrent_.load() && playDesired_.load() && !paused_.load() &&
          m->currentPositionFrames() > 0 &&
          !startedEmitted_.exchange(true)) {
        emit(EventType::TrackStarted, currentTrackId());
      }
      if (auto d = currentDeckSnapshot();
          d && d->decodeFailed() && d->exhausted() && hasCurrent_.load() &&
          !decodeErrorEmitted_.exchange(true)) {
        std::int64_t nativeCode = 0;
        if (auto code = d->exitCode()) nativeCode = *code;
        state_.store(State::Error);
        const std::string tail = d->stderrTail();
        emit(EventType::Error, currentTrackId(),
             ErrorCode::DecodeFailed,
             tail.empty() ? "decode failed during playback" : tail,
             d->failureStage(), nativeCode);
      }
      if (m->done() && hasCurrent_.load() &&
          !endedEmitted_.exchange(true)) {
        state_.store(State::Ended);
        emit(EventType::TrackEnded, currentTrackId());
      }
    }
  }

  // ---- event thread ------------------------------------------------
  void eventLoop() {
    for (;;) {
      Event ev;
      std::function<void(const Event&)> cb;
      {
        std::unique_lock<std::mutex> lock(eventMutex_);
        eventCv_.wait(lock,
                      [this] { return eventStop_ || !eventQueue_.empty(); });
        if (eventQueue_.empty()) {
          if (eventStop_) return;
          continue;
        }
        ev = std::move(eventQueue_.front());
        eventQueue_.pop_front();
        cb = callback_;
      }
      if (!cb) continue;
      // Suppress stale events from before a track replace.
      // Audit lines are exempt: they carry their transition id
      // and are evidence precisely when a pair was superseded.
      if (ev.type != EventType::EngineStopped &&
          ev.type != EventType::TransitionDiagnostic &&
          ev.generation < generation_.load())
        continue;
      cb(ev); // user code: event thread only, no locks held
    }
  }

  static void dataCallback(ma_device* device, void* output,
                           const void* /*input*/,
                           std::uint32_t frameCount) {
    auto* self = static_cast<Engine*>(device->pUserData);
    Mixer* m = self->mixerPtr_.load(std::memory_order_acquire);
    if (!m || self->paused_.load(std::memory_order_acquire)) {
      std::memset(output, 0,
                  static_cast<std::size_t>(frameCount) * kChannels *
                      sizeof(float));
      return;
    }
    m->render(static_cast<float*>(output), frameCount);
  }

  Config cfg_;
  std::atomic<State> state_{State::Idle};
  std::atomic<std::uint64_t> generation_{0};
  std::atomic<std::uint64_t> positionBase_{0};
  std::atomic<std::uint64_t> underrunBase_{0};
  std::atomic<bool> accepting_{true};
  std::atomic<bool> playDesired_{false};
  std::atomic<bool> paused_{false};
  std::atomic<bool> hasCurrent_{false};
  std::atomic<bool> hasNext_{false};
  std::atomic<bool> nextPreparing_{false};
  // Skip requested while the next track was still preparing;
  // applied as soon as it is installed/ready.
  std::atomic<bool> skipWhenReady_{false};
  std::atomic<bool> startedEmitted_{false};
  std::atomic<bool> endedEmitted_{false};
  std::atomic<bool> decodeErrorEmitted_{false};
  // Load-token of the in-flight seek preparation, 0 = none.
  std::atomic<std::uint64_t> seekPendingToken_{0};
  std::atomic<double> volume_{1.0};
  std::atomic<std::int64_t> lastDeviceResult_{0};
  std::atomic<bool> muted_{false};
  std::atomic<bool> monitorStop_{false};
  std::atomic<std::uint64_t> loadToken_{0};
  std::atomic<std::uint64_t> nextToken_{0};
  std::shared_ptr<std::atomic<bool>> loadCancel_;
  std::shared_ptr<std::atomic<bool>> nextCancel_;
  std::mutex prepMutex_;
  std::atomic<int> prepAlive_{0};

  std::mutex cmdMutex_;
  std::condition_variable cmdCv_;
  std::deque<std::function<void()>> commands_;
  bool controlStop_ = false;

  std::mutex eventMutex_;
  std::condition_variable eventCv_;
  std::deque<Event> eventQueue_;
  std::function<void(const Event&)> callback_;
  bool eventStop_ = false;

  std::mutex shutdownMutex_;
  std::condition_variable shutdownCv_;
  bool shutdownDone_ = false;

  mutable std::mutex idMutex_;
  std::string currentId_;
  Track currentTrackSnapshot_; // guarded by idMutex_

  std::atomic<TransitionMode> mode_{TransitionMode::Off};
  std::atomic<double> crossfadeSeconds_{4.0};
  mutable std::mutex diagMutex_;
  mutable std::mutex auditMutex_;
  std::string pairAuditId_; // guarded by auditMutex_
  Track deferredNextTrack_;
  std::shared_ptr<Deck> deferredNextDeck_;
  std::atomic<bool> deferredNextReady_{false};
  std::atomic<bool> deferredInstallQueued_{false};
  TransitionDiagnostics diag_; // guarded by diagMutex_

  // Control-thread-owned playback state.
  Track currentTrack_, nextTrack_;
  std::uint64_t diagRevision_ = 0;
  std::shared_ptr<Deck> currentDeck_, nextDeck_;
  std::shared_ptr<Mixer> mixer_;
  // Raw atomic for the audio callback (quiesced by stopDevice
  // before any mixer replacement); shared snapshots for every
  // other reader so pointee lifetime is protected.
  std::atomic<Mixer*> mixerPtr_{nullptr};
  mutable std::mutex snapshotMutex_;
  std::shared_ptr<Mixer> mixerSnapshot_;
  std::shared_ptr<Deck> currentDeckSnapshot_, nextDeckSnapshot_;
  void publishMixer(std::shared_ptr<Mixer> m) {
    {
      std::lock_guard<std::mutex> lock(snapshotMutex_);
      mixerSnapshot_ = m;
    }
    mixerPtr_.store(m.get(), std::memory_order_release);
  }
  void publishCurrentDeck(std::shared_ptr<Deck> d) {
    std::lock_guard<std::mutex> lock(snapshotMutex_);
    currentDeckSnapshot_ = std::move(d);
  }
  void publishNextDeck(std::shared_ptr<Deck> d) {
    std::lock_guard<std::mutex> lock(snapshotMutex_);
    nextDeckSnapshot_ = std::move(d);
  }
  std::shared_ptr<Mixer> mixerSnapshot() const {
    std::lock_guard<std::mutex> lock(snapshotMutex_);
    return mixerSnapshot_;
  }
  std::shared_ptr<Deck> currentDeckSnapshot() const {
    std::lock_guard<std::mutex> lock(snapshotMutex_);
    return currentDeckSnapshot_;
  }
  std::shared_ptr<Deck> nextDeckSnapshot() const {
    std::lock_guard<std::mutex> lock(snapshotMutex_);
    return nextDeckSnapshot_;
  }
  std::unique_ptr<ma_device> device_;
  std::unique_ptr<ma_context> context_;
  std::unique_ptr<ma_log> log_;
  std::string lastDeviceStage_ = "device-init"; // control thread
  std::mutex deviceLogMutex_;
  std::string lastDeviceLog_; // guarded by deviceLogMutex_
  bool deviceStarted_ = false;

  std::thread controlThread_, eventThread_, monitorThread_;
};

} // namespace

std::unique_ptr<IAudioEngine> createAudioEngine(const Config& config) {
  return std::make_unique<Engine>(config);
}

const char* toString(TransitionMode mode) {
  return loma::toString(toInternal(mode));
}
const char* toString(TransitionKind kind) {
  switch (kind) {
    case TransitionKind::Off: return "off";
    case TransitionKind::Crossfade: return "crossfade";
  }
  return "unknown";
}
const char* toString(TransitionFallback reason) {
  switch (reason) {
    case TransitionFallback::None: return "none";
    case TransitionFallback::DurationUnknown: return "duration-unknown";
  }
  return "unknown";
}

} // namespace loma::api
