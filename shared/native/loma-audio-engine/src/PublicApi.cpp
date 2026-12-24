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
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <thread>

#include "Deck.hpp"
#include "Mixer.hpp"
#include "miniaudio.h"

namespace loma::api {
namespace {

using namespace std::chrono_literals;

class Engine final : public IAudioEngine {
 public:
  explicit Engine(Config cfg) : cfg_(std::move(cfg)) {
    volume_.store(clampVolume(cfg_.volume));
    muted_.store(cfg_.muted);
    controlThread_ = std::thread([this] { controlLoop(); });
    eventThread_ = std::thread([this] { eventLoop(); });
    monitorThread_ = std::thread([this] { monitorLoop(); });
  }
  ~Engine() override {
    shutdown();
    joinThreads();
  }

  Result load(const Track& track) override {
    if (!accepting_.load()) return Result::Failure;
    if (!validTrack(track)) return Result::Failure;
    const auto token = ++loadToken_;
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
    if (!accepting_.load()) return Result::Failure;
    if (!validTrack(track)) return Result::Failure;
    const auto token = ++nextToken_;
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
    if (!accepting_.load()) return Result::Failure;
    if (!std::isfinite(seconds) || seconds < 0) return Result::Failure;
    enqueue([this, enabled, seconds] {
      cfg_.crossfadeEnabled = enabled;
      cfg_.crossfadeSeconds = seconds;
      // Rebuild plan for the pending transition if next is ready.
      if (hasCurrent_.load() && hasNext_.load()) rebuildMixer();
    });
    return Result::Success;
  }

  Result seekTo(double positionSeconds) override {
    if (!accepting_.load()) return Result::Failure;
    if (!hasCurrent_.load()) return Result::InvalidState;
    if (!std::isfinite(positionSeconds) || positionSeconds < 0)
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
    const auto token = ++loadToken_;
    auto cancel = std::make_shared<std::atomic<bool>>(false);
    {
      std::lock_guard<std::mutex> lock(prepMutex_);
      cancelPrep(loadCancel_);
      loadCancel_ = cancel;
    }
    seekPending_.store(true);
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
    Mixer* m = mixerPtr_.load(std::memory_order_acquire);
    if (!m) return positionBase_.load();
    return positionBase_.load() + m->currentPositionFrames();
  }
  double positionSeconds() const override {
    return static_cast<double>(positionFrames()) / kSampleRate;
  }
  std::uint64_t underrunFrames() const override {
    Mixer* m = mixerPtr_.load(std::memory_order_acquire);
    std::uint64_t total = underrunBase_.load();
    if (m) total += m->underrunCurrent() + m->underrunNext();
    return total;
  }

  double bufferedSeconds() const override {
    Deck* d = currentDeckPtr_.load(std::memory_order_acquire);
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
           t.durationSeconds >= 0 && std::isfinite(t.startSeconds) &&
           t.startSeconds >= 0;
  }
  void applyGain() {
    if (Mixer* m = mixerPtr_.load(std::memory_order_acquire))
      m->setMasterGain(muted_.load() ? 0.0f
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
      ErrorCode failure = ErrorCode::None;
      if (!deck->open(dc)) {
        failure = ErrorCode::SpawnFailed;
      } else {
        const std::uint64_t target =
            static_cast<std::uint64_t>(cfg_.prebufferMs) * kSampleRate / 1000;
        const auto deadline = std::chrono::steady_clock::now() +
                              std::chrono::milliseconds(cfg_.prebufferTimeoutMs);
        for (;;) {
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
      if (deck) deck->stop();
      return; // superseded: silently dropped, no stale event
    }
    if (isNext) nextPreparing_.store(false);
    if (failure != ErrorCode::None) {
      if (!isNext && !hasCurrent_.load()) state_.store(State::Error);
      emit(EventType::Error, track.id, failure, failMessage,
           failStage, nativeCode);
      return;
    }
    if (!isNext) {
      swapCurrent(track, std::move(deck), /*clearNext=*/true);
    } else {
      nextTrack_ = track;
      nextDeck_ = std::move(deck);
      nextDeckPtr_.store(nextDeck_.get());
      hasNext_.store(true);
      rebuildMixer();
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

  CrossfadePlan makePlan(double remainingSeconds) const {
    if (!cfg_.crossfadeEnabled || remainingSeconds <= 0) {
      // No crossfade (the integrated default) or unknown duration:
      // never enter Crossfading on a plan; real EOF switches decks.
      CrossfadePlan plan;
      plan.startFrame = UINT64_MAX / 4;
      plan.fadeFrames = 0;
      plan.durationFrames = plan.startFrame;
      return plan;
    }
    auto plan = planCrossfade(remainingSeconds, cfg_.crossfadeSeconds,
                              kSampleRate);
    return plan.value_or(CrossfadePlan{});
  }

  // Rebuild mixer over current/next decks, preserving position base.
  void rebuildMixer() {
    const bool wasStarted = deviceStarted_;
    stopDevice();
    if (mixer_) {
      underrunBase_.fetch_add(mixer_->underrunCurrent() +
                              mixer_->underrunNext());
      positionBase_.fetch_add(mixer_->currentPositionFrames());
    }
    mixerPtr_.store(nullptr, std::memory_order_release);
    mixer_.reset();
    if (!currentDeck_) return;
    if (!nextDeck_) nextDeck_ = Deck::empty();
    const double consumed =
        static_cast<double>(positionBase_.load()) / kSampleRate;
    mixer_ = std::make_unique<Mixer>(
        *currentDeck_, *nextDeck_,
        makePlan(currentTrack_.durationSeconds - consumed));
    mixerPtr_.store(mixer_.get(), std::memory_order_release);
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

  void swapCurrent(const Track& track, std::shared_ptr<Deck> deck,
                   bool clearNext) {
    stopDevice();
    if (mixer_) {
      underrunBase_.fetch_add(mixer_->underrunCurrent() +
                              mixer_->underrunNext());
      mixerPtr_.store(nullptr, std::memory_order_release);
      mixer_.reset();
    }
    if (currentDeck_) currentDeck_->stop();
    if (clearNext) {
      if (nextDeck_) nextDeck_->stop();
      nextDeck_ = Deck::empty();
      hasNext_.store(false);
      nextTrack_ = Track{};
    }
    currentTrack_ = track;
    {
      std::lock_guard<std::mutex> lock(idMutex_);
      currentId_ = track.id;
      currentTrackSnapshot_ = track;
    }
    currentDeck_ = std::move(deck);
    currentDeckPtr_.store(currentDeck_.get());
    nextDeckPtr_.store(nextDeck_ ? nextDeck_.get() : nullptr);
    hasCurrent_.store(true);
    positionBase_.store(static_cast<std::uint64_t>(
        track.startSeconds * static_cast<double>(kSampleRate) + 0.5));
    generation_.fetch_add(1);
    startedEmitted_.store(false);
    endedEmitted_.store(false);
    decodeErrorEmitted_.store(false);
    const bool wasSeek = seekPending_.exchange(false);
    if (!wasSeek) paused_.store(false);
    rebuildMixer();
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

  void applySkip() {
    if (!hasNext_.load() || !nextDeck_) return;
    Mixer* m = mixerPtr_.load();
    if (m && m->phase() == Phase::Crossfading) {
      m->requestSkipToNext(); // monitor promotes on completion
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
    swapCurrent(track, std::move(deck), /*clearNext=*/false);
  }

  // Crossfade finished: incoming deck becomes current.
  void applyPromote() {
    if (!hasNext_.load() || !nextDeck_) return;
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
    positionBase_.store(incomingPos); // fade frames already consumed
  }

  void applyUnload() {
    stopDevice();
    mixerPtr_.store(nullptr, std::memory_order_release);
    if (currentDeck_) currentDeck_->stop();
    if (nextDeck_) nextDeck_->stop();
    mixer_.reset();
    currentDeckPtr_.store(nullptr);
    nextDeckPtr_.store(nullptr);
    currentDeck_.reset();
    nextDeck_ = Deck::empty();
    hasCurrent_.store(false);
    hasNext_.store(false);
    nextPreparing_.store(false);
    skipWhenReady_.store(false);
    seekPending_.store(false);
    playDesired_.store(false);
    paused_.store(false);
    positionBase_.store(0);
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
    mixerPtr_.store(nullptr, std::memory_order_release);
    if (currentDeck_) currentDeck_->stop();
    if (nextDeck_) nextDeck_->stop();
    mixer_.reset();
    currentDeckPtr_.store(nullptr);
    nextDeckPtr_.store(nullptr);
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
  void monitorLoop() {
    std::uint64_t seenGen = 0, seenStarted = 0, seenCompleted = 0;
    std::uint64_t seenUnderrun = 0;
    auto lastUnderrunEvent = std::chrono::steady_clock::now() - 2s;
    while (!monitorStop_.load()) {
      std::this_thread::sleep_for(10ms);
      Mixer* m = mixerPtr_.load(std::memory_order_acquire);
      if (!m || !accepting_.load()) continue;
      const std::uint64_t gen = generation_.load();
      if (gen != seenGen) { // new track: reset observations
        seenGen = gen;
        seenStarted = m->crossfadeStartedCount();
        seenCompleted = m->crossfadeCompletedCount();
        seenUnderrun = underrunFrames();
        continue;
      }
      if (m->crossfadeStartedCount() > seenStarted) {
        seenStarted = m->crossfadeStartedCount();
        if (!paused_.load()) state_.store(State::Crossfading);
        emit(EventType::CrossfadeStarted, currentTrackId());
      }
      if (m->crossfadeCompletedCount() > seenCompleted) {
        seenCompleted = m->crossfadeCompletedCount();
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
      if (Deck* d = currentDeckPtr_.load();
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
      if (ev.type != EventType::EngineStopped &&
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
  std::atomic<bool> skipWhenReady_{false};
  std::atomic<bool> startedEmitted_{false};
  std::atomic<bool> endedEmitted_{false};
  std::atomic<bool> decodeErrorEmitted_{false};
  std::atomic<bool> seekPending_{false};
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

  // Control-thread-owned playback state.
  Track currentTrack_, nextTrack_;
  std::shared_ptr<Deck> currentDeck_, nextDeck_;
  std::unique_ptr<Mixer> mixer_;
  std::atomic<Mixer*> mixerPtr_{nullptr};
  std::atomic<Deck*> currentDeckPtr_{nullptr};
  std::atomic<Deck*> nextDeckPtr_{nullptr};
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

} // namespace loma::api
