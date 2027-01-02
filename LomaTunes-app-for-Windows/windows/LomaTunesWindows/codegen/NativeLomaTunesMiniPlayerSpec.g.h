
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

struct LomaTunesMiniPlayerSpec : winrt::Microsoft::ReactNative::TurboModuleSpec {
  static constexpr auto methods = std::tuple{
      Method<void(std::string, Promise<std::string>) noexcept>{0, L"show"},
      Method<void(std::string, Promise<std::string>) noexcept>{1, L"update"},
      Method<void(double, double, bool, Promise<std::string>) noexcept>{2, L"updatePosition"},
      Method<void(Promise<std::string>) noexcept>{3, L"hide"},
      Method<void(Promise<std::string>) noexcept>{4, L"isVisible"},
      EventEmitter<void(std::string)>{5, L"onMiniPlayerAction"},
  };

  template <class TModule>
  static constexpr void ValidateModule() noexcept {
    constexpr auto methodCheckResults = CheckMethods<TModule, LomaTunesMiniPlayerSpec>();

    REACT_SHOW_METHOD_SPEC_ERRORS(
          0,
          "show",
          "    REACT_METHOD(show) void show(std::string stateJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(show) static void show(std::string stateJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          1,
          "update",
          "    REACT_METHOD(update) void update(std::string stateJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(update) static void update(std::string stateJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          2,
          "updatePosition",
          "    REACT_METHOD(updatePosition) void updatePosition(double positionMs, double durationMs, bool isPlaying, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(updatePosition) static void updatePosition(double positionMs, double durationMs, bool isPlaying, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          3,
          "hide",
          "    REACT_METHOD(hide) void hide(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(hide) static void hide(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          4,
          "isVisible",
          "    REACT_METHOD(isVisible) void isVisible(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(isVisible) static void isVisible(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_EVENTEMITTER_SPEC_ERRORS(
          5,
          "onMiniPlayerAction",
          "    REACT_EVENT(onMiniPlayerAction) std::function<void(std::string)> onMiniPlayerAction;\n");
  }
};

} // namespace LomaTunesWindows
