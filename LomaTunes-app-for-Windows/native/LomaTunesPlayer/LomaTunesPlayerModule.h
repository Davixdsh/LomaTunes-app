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
    lomatunes::PlayerEngine::Instance().SetCallbacks(
        [this, jsDispatcher](std::string status) {
          jsDispatcher.Post([this, status = std::move(status)]() mutable {
            if (onPlaybackStatus) onPlaybackStatus(std::move(status));
          });
        },
        [this, jsDispatcher](std::string button) {
          jsDispatcher.Post([this, button = std::move(button)]() mutable {
            if (onMediaButton) onMediaButton(std::move(button));
          });
        });
  }

  REACT_EVENT(onPlaybackStatus)
  std::function<void(std::string)> onPlaybackStatus;

  REACT_EVENT(onMediaButton)
  std::function<void(std::string)> onMediaButton;

  REACT_METHOD(load)
  void load(std::string requestJson,
            ::React::ReactPromise<std::string>&& result) noexcept {
    auto promise = result;
    // LoadAsync blocks this worker on MediaOpened; it must not block JS.
    // The worker owns its own MTA apartment (std::thread does not inherit
    // COM/WinRT initialization) and releases every WinRT object before
    // uninitializing. Exceptions resolve as player error JSON instead of
    // terminating the process from a detached thread.
    std::thread([requestJson = std::move(requestJson), promise]() mutable {
      std::string statusJson;
      try {
        winrt::init_apartment(winrt::apartment_type::multi_threaded);
        try {
          auto status =
              lomatunes::PlayerEngine::Instance().LoadAsync(requestJson).get();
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
    result.Resolve(lomatunes::PlayerEngine::Instance().Unload());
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

 private:
  winrt::Microsoft::ReactNative::ReactContext m_reactContext{nullptr};
};

}  // namespace winrt::LomaTunesWindows
