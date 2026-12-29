
/*
 * This file is auto-generated from a NativeModule spec file in js.
 *
 * This is a C++ Spec class that should be used with MakeTurboModuleProvider to register native modules
 * in a way that also verifies at compile time that the native module matches the interface required
 * by the TurboModule JS spec.
 */
#pragma once
// clang-format off


#include <NativeModules.h>
#include <tuple>

namespace LomaTunesWindows {

struct LomaTunesPlayerSpec : winrt::Microsoft::ReactNative::TurboModuleSpec {
  static constexpr auto methods = std::tuple{
      Method<void(std::string, Promise<std::string>) noexcept>{0, L"load"},
      Method<void(Promise<std::string>) noexcept>{1, L"play"},
      Method<void(Promise<std::string>) noexcept>{2, L"pause"},
      Method<void(Promise<std::string>) noexcept>{3, L"stop"},
      Method<void(Promise<std::string>) noexcept>{4, L"unload"},
      Method<void(double, Promise<std::string>) noexcept>{5, L"seekTo"},
      Method<void(double, Promise<std::string>) noexcept>{6, L"setVolume"},
      Method<void(bool, Promise<std::string>) noexcept>{7, L"setMuted"},
      Method<void(double, Promise<std::string>) noexcept>{8, L"setRate"},
      Method<void(std::string, Promise<std::string>) noexcept>{9, L"setMetadata"},
      Method<void(Promise<std::string>) noexcept>{10, L"getStatus"},
      Method<void(std::string, double, std::string, Promise<std::string>) noexcept>{11, L"setTransitionMode"},
      Method<void(std::string, Promise<std::string>) noexcept>{12, L"prepareNext"},
      Method<void(Promise<std::string>) noexcept>{13, L"cancelPrepareNext"},
      Method<void(Promise<std::string>) noexcept>{14, L"skipToNext"},
      Method<void(std::string, Promise<std::string>) noexcept>{15, L"mintPoToken"},
      Method<void(std::string, Promise<std::string>) noexcept>{16, L"forgetPoTokenProfile"},
      EventEmitter<void(std::string)>{17, L"onPlaybackStatus"},
      EventEmitter<void(std::string)>{18, L"onMediaButton"},
      EventEmitter<void(std::string)>{19, L"onTransition"},
  };

  template <class TModule>
  static constexpr void ValidateModule() noexcept {
    constexpr auto methodCheckResults = CheckMethods<TModule, LomaTunesPlayerSpec>();

    REACT_SHOW_METHOD_SPEC_ERRORS(
          0,
          "load",
          "    REACT_METHOD(load) void load(std::string requestJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(load) static void load(std::string requestJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          1,
          "play",
          "    REACT_METHOD(play) void play(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(play) static void play(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          2,
          "pause",
          "    REACT_METHOD(pause) void pause(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(pause) static void pause(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          3,
          "stop",
          "    REACT_METHOD(stop) void stop(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(stop) static void stop(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          4,
          "unload",
          "    REACT_METHOD(unload) void unload(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(unload) static void unload(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          5,
          "seekTo",
          "    REACT_METHOD(seekTo) void seekTo(double positionMs, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(seekTo) static void seekTo(double positionMs, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          6,
          "setVolume",
          "    REACT_METHOD(setVolume) void setVolume(double volume, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(setVolume) static void setVolume(double volume, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          7,
          "setMuted",
          "    REACT_METHOD(setMuted) void setMuted(bool muted, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(setMuted) static void setMuted(bool muted, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          8,
          "setRate",
          "    REACT_METHOD(setRate) void setRate(double rate, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(setRate) static void setRate(double rate, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          9,
          "setMetadata",
          "    REACT_METHOD(setMetadata) void setMetadata(std::string metadataJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(setMetadata) static void setMetadata(std::string metadataJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          10,
          "getStatus",
          "    REACT_METHOD(getStatus) void getStatus(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(getStatus) static void getStatus(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          11,
          "setTransitionMode",
          "    REACT_METHOD(setTransitionMode) void setTransitionMode(std::string mode, double crossfadeMs, std::string transitionId, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(setTransitionMode) static void setTransitionMode(std::string mode, double crossfadeMs, std::string transitionId, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          12,
          "prepareNext",
          "    REACT_METHOD(prepareNext) void prepareNext(std::string trackJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(prepareNext) static void prepareNext(std::string trackJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          13,
          "cancelPrepareNext",
          "    REACT_METHOD(cancelPrepareNext) void cancelPrepareNext(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(cancelPrepareNext) static void cancelPrepareNext(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          14,
          "skipToNext",
          "    REACT_METHOD(skipToNext) void skipToNext(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(skipToNext) static void skipToNext(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          15,
          "mintPoToken",
          "    REACT_METHOD(mintPoToken) void mintPoToken(std::string requestJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(mintPoToken) static void mintPoToken(std::string requestJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          16,
          "forgetPoTokenProfile",
          "    REACT_METHOD(forgetPoTokenProfile) void forgetPoTokenProfile(std::string profileId, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(forgetPoTokenProfile) static void forgetPoTokenProfile(std::string profileId, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_EVENTEMITTER_SPEC_ERRORS(
          17,
          "onPlaybackStatus",
          "    REACT_EVENT(onPlaybackStatus) std::function<void(std::string)> onPlaybackStatus;\n");
    REACT_SHOW_EVENTEMITTER_SPEC_ERRORS(
          18,
          "onMediaButton",
          "    REACT_EVENT(onMediaButton) std::function<void(std::string)> onMediaButton;\n");
    REACT_SHOW_EVENTEMITTER_SPEC_ERRORS(
          19,
          "onTransition",
          "    REACT_EVENT(onTransition) std::function<void(std::string)> onTransition;\n");
  }
};

} // namespace LomaTunesWindows
