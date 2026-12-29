#pragma once
// TurboModule surface for the native Windows player.
// JS spec: src/specs/NativeLomaTunesPlayer.ts (Codegen name
// "LomaTunesPlayer"). Every method resolves with status JSON; playback
// events stream through onPlaybackStatus, SMTC next/previous through
// onMediaButton so the shared JS queue stays in charge.
#include "PlayerEngine.h"
#include "PoTokenEngine.h"

#include "JSValue.h"
#include "NativeModules.h"
#include "codegen/NativeLomaTunesPlayerSpec.g.h"

#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

namespace winrt::LomaTunesWindows {

REACT_TURBO_MODULE(LomaTunesPlayerModule, L"LomaTunesPlayer")
struct LomaTunesPlayerModule {
  using ModuleSpec = ::LomaTunesWindows::LomaTunesPlayerSpec;

  // Callback lifetime: PlayerEngine is a process singleton and
  // keeps the callbacks registered here; capturing raw `this`
  // dangled when RNW destroyed/recreated the module (instance
  // reload). Callbacks capture this shared guard instead and
  // hold its mutex while dereferencing the module, so the
  // destructor either runs first (alive=false, callbacks no-op)
  // or waits for the in-flight event call to finish.
  struct CallbackLifetime {
    std::mutex mutex;
    bool alive = true;
    LomaTunesPlayerModule* self = nullptr;
  };
  std::shared_ptr<CallbackLifetime> m_lifetime =
      std::make_shared<CallbackLifetime>();
  LomaTunesPlayerModule() { m_lifetime->self = this; }
  ~LomaTunesPlayerModule() {
    std::lock_guard lock(m_lifetime->mutex);
    m_lifetime->alive = false;
    m_lifetime->self = nullptr;
  }

  REACT_INIT(Initialize)
  void Initialize(
      winrt::Microsoft::ReactNative::ReactContext const& reactContext) noexcept {
    m_reactContext = reactContext;
    auto jsDispatcher = reactContext.JSDispatcher();
    // Generation guard: a re-Initialize replaces the engine
    // callbacks, but posts already queued on the JS dispatcher from
    // the previous registration must not fire into the new context.
    auto generationCounter = m_callbackGeneration;
    uint64_t generation = ++(*generationCounter);
    auto lifetime = m_lifetime;
    auto emit = [lifetime, jsDispatcher, generationCounter,
                 generation](std::string payload, int which) {
      jsDispatcher.Post([lifetime, generationCounter, generation,
                         payload = std::move(payload), which]() mutable {
        if (generationCounter->load() != generation) return;
        std::lock_guard lock(lifetime->mutex);
        if (!lifetime->alive || !lifetime->self) return;
        auto* self = lifetime->self;
        if (which == 0 && self->onPlaybackStatus) {
          self->onPlaybackStatus(std::move(payload));
        } else if (which == 1 && self->onMediaButton) {
          self->onMediaButton(std::move(payload));
        } else if (which == 2 && self->onTransition) {
          self->onTransition(std::move(payload));
        }
      });
    };
    lomatunes::PlayerEngine::Instance().SetCallbacks(
        [emit](std::string status) { emit(std::move(status), 0); },
        [emit](std::string button) { emit(std::move(button), 1); },
        [emit](std::string transition) {
          emit(std::move(transition), 2);
        });
  }

  REACT_EVENT(onPlaybackStatus)
  std::function<void(std::string)> onPlaybackStatus;

  REACT_EVENT(onMediaButton)
  std::function<void(std::string)> onMediaButton;

  // Transition events (JSON: the status "transition" object).
  REACT_EVENT(onTransition)
  std::function<void(std::string)> onTransition;

  REACT_METHOD(load)
  void load(std::string requestJson,
            ::React::ReactPromise<std::string>&& result) noexcept {
    auto promise = result;
    // Sequence claimed synchronously on the JS thread from the
    // PlayerEngine singleton (shared with unload, monotonic
    // across module re-Initialize): detached workers cannot
    // reorder operations.
    uint64_t const opSequence =
        lomatunes::PlayerEngine::Instance().NextOpSequence();
    // LoadAsync blocks this worker on MediaOpened; it must not block JS.
    // The worker owns its own MTA apartment (std::thread does not inherit
    // COM/WinRT initialization) and releases every WinRT object before
    // uninitializing. Exceptions resolve as player error JSON instead of
    // terminating the process from a detached thread.
    std::thread([requestJson = std::move(requestJson), promise,
                 opSequence]() mutable {
      std::string statusJson;
      try {
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        try {
          auto status =
              lomatunes::PlayerEngine::Instance()
                  .LoadAsync(requestJson, opSequence)
                  .get();
          statusJson = winrt::to_string(status);
        } catch (...) {
          statusJson =
              "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false,"
              "\"error\":\"Falha nativa ao abrir a midia.\","
              "\"errorCode\":\"PLAYER_LOAD_ERROR\"}";
        }
        winrt::uninit_apartment();
      } catch (...) {
        statusJson =
            "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false,"
            "\"error\":\"Falha ao inicializar WinRT do player.\","
            "\"errorCode\":\"PLAYER_WINRT_ERROR\"}";
      }
      promise.Resolve(statusJson);
    }).detach();
  }
  REACT_METHOD(play)
  void play(::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().Play());
  }
  REACT_METHOD(pause)
  void pause(::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().Pause());
  }
  REACT_METHOD(stop)
  void stop(::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().Stop());
  }
  REACT_METHOD(unload)
  void unload(::React::ReactPromise<std::string>&& result) noexcept {
    auto promise = result;
    uint64_t const opSequence =
        lomatunes::PlayerEngine::Instance().NextOpSequence();
    // Same worker pattern as load: Unload pauses/closes the source
    // and can block on MediaPlayer teardown; it must not run inline
    // on the JS thread. Own MTA apartment, released before uninit.
    std::thread([promise, opSequence]() mutable {
      std::string statusJson;
      try {
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        try {
          statusJson =
              lomatunes::PlayerEngine::Instance().Unload(opSequence);
        } catch (...) {
          statusJson =
              "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false,"
              "\"error\":\"Falha nativa ao descarregar a midia.\","
              "\"errorCode\":\"PLAYER_UNLOAD_ERROR\"}";
        }
        winrt::uninit_apartment();
      } catch (...) {
        statusJson =
            "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false,"
            "\"error\":\"Falha ao inicializar WinRT do player.\","
            "\"errorCode\":\"PLAYER_WINRT_ERROR\"}";
      }
      promise.Resolve(statusJson);
    }).detach();
  }
  REACT_METHOD(seekTo)
  void seekTo(double positionMs,
              ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().SeekTo(positionMs));
  }
  REACT_METHOD(setVolume)
  void setVolume(double volume,
                 ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().SetVolume(volume));
  }
  REACT_METHOD(setMuted)
  void setMuted(bool muted,
                ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().SetMuted(muted));
  }
  REACT_METHOD(setRate)
  void setRate(double rate,
               ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().SetRate(rate));
  }
  REACT_METHOD(setMetadata)
  void setMetadata(std::string metadataJson,
                   ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(
        lomatunes::PlayerEngine::Instance().SetMetadata(metadataJson));
  }
  REACT_METHOD(getStatus)
  void getStatus(::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().StatusJson());
  }
  REACT_METHOD(setTransitionMode)
  void setTransitionMode(std::string mode, double crossfadeMs,
                         std::string transitionId,
                         ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().SetTransitionMode(
        mode, crossfadeMs, transitionId));
  }
  REACT_METHOD(prepareNext)
  void prepareNext(std::string trackJson,
                   ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(
        lomatunes::PlayerEngine::Instance().PrepareNext(trackJson));
  }
  REACT_METHOD(skipToNext)
  void skipToNext(::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(lomatunes::PlayerEngine::Instance().SkipToNext());
  }
  REACT_METHOD(mintPoToken)
  void mintPoToken(std::string requestJson,
                   ::React::ReactPromise<std::string>&& result) noexcept {
    // {profileId, videoId, loggedIn}: tiny field readers, the
    // token value only ever travels in the resolved JSON.
    auto stringField = [&requestJson](const char* key) {
      std::string needle = std::string("\"") + key + "\"";
      size_t pos = requestJson.find(needle);
      if (pos == std::string::npos) return std::string{};
      pos = requestJson.find(':', pos + needle.size());
      if (pos == std::string::npos) return std::string{};
      pos = requestJson.find('"', pos);
      if (pos == std::string::npos) return std::string{};
      std::string value;
      for (size_t i = pos + 1; i < requestJson.size(); ++i) {
        if (requestJson[i] == '\\' && i + 1 < requestJson.size()) {
          value += requestJson[++i];
        } else if (requestJson[i] == '"') {
          break;
        } else {
          value += requestJson[i];
        }
      }
      return value;
    };
    const bool loggedIn =
        requestJson.find("\"loggedIn\":true") != std::string::npos ||
        requestJson.find("\"loggedIn\": true") != std::string::npos;
    auto promise = result;
    lomatunes::MintPoToken(
        stringField("profileId"), stringField("videoId"), loggedIn,
        [promise](std::string json) mutable {
          promise.Resolve(json);
        });
  }
  REACT_METHOD(forgetPoTokenProfile)
  void forgetPoTokenProfile(
      std::string profileId,
      ::React::ReactPromise<std::string>&& result) noexcept {
    auto promise = result;
    lomatunes::ForgetPoTokenProfile(
        profileId, [promise](std::string json) mutable {
          promise.Resolve(json);
        });
  }
  REACT_METHOD(cancelPrepareNext)
  void cancelPrepareNext(
      ::React::ReactPromise<std::string>&& result) noexcept {
    result.Resolve(
        lomatunes::PlayerEngine::Instance().CancelPrepareNext());
  }

 private:
  winrt::Microsoft::ReactNative::ReactContext m_reactContext{nullptr};
  std::shared_ptr<std::atomic<uint64_t>> m_callbackGeneration =
      std::make_shared<std::atomic<uint64_t>>(0);
};

}  // namespace winrt::LomaTunesWindows
