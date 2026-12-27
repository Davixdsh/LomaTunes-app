#pragma once
// TurboModule surface for the native Windows player.
// JS spec: src/specs/NativeLomaTunesPlayer.ts (Codegen name
// "LomaTunesPlayer"). Every method resolves with status JSON; playback
// events stream through onPlaybackStatus, SMTC next/previous through
// onMediaButton so the shared JS queue stays in charge.
#include "PlayerEngine.h"

#include "JSValue.h"
#include "NativeModules.h"
#include "codegen/NativeLomaTunesPlayerSpec.g.h"

#include <atomic>
#include <memory>
#include <string>
#include <thread>

namespace winrt::LomaTunesWindows {

REACT_TURBO_MODULE(LomaTunesPlayerModule, L"LomaTunesPlayer")
struct LomaTunesPlayerModule {
  using ModuleSpec = ::LomaTunesWindows::LomaTunesPlayerSpec;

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
    lomatunes::PlayerEngine::Instance().SetCallbacks(
        [this, jsDispatcher, generationCounter, generation](
            std::string status) {
          jsDispatcher.Post(
              [this, generationCounter, generation,
               status = std::move(status)]() mutable {
                if (generationCounter->load() != generation) return;
                if (onPlaybackStatus) onPlaybackStatus(std::move(status));
              });
        },
        [this, jsDispatcher, generationCounter, generation](
            std::string button) {
          jsDispatcher.Post(
              [this, generationCounter, generation,
               button = std::move(button)]() mutable {
                if (generationCounter->load() != generation) return;
                if (onMediaButton) onMediaButton(std::move(button));
              });
        },
        [this, jsDispatcher, generationCounter, generation](
            std::string transition) {
          jsDispatcher.Post(
              [this, generationCounter, generation,
               transition = std::move(transition)]() mutable {
                if (generationCounter->load() != generation) return;
                if (onTransition) onTransition(std::move(transition));
              });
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
