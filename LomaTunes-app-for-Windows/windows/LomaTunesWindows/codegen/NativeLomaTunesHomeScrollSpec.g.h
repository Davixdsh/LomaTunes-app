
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

struct LomaTunesHomeScrollSpec : winrt::Microsoft::ReactNative::TurboModuleSpec {
  static constexpr auto methods = std::tuple{
      Method<void(bool, Promise<std::string>) noexcept>{0, L"setHomeActive"},
      EventEmitter<void(std::string)>{1, L"onHomeWheel"},
  };

  template <class TModule>
  static constexpr void ValidateModule() noexcept {
    constexpr auto methodCheckResults = CheckMethods<TModule, LomaTunesHomeScrollSpec>();

    REACT_SHOW_METHOD_SPEC_ERRORS(
          0,
          "setHomeActive",
          "    REACT_METHOD(setHomeActive) void setHomeActive(bool active, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(setHomeActive) static void setHomeActive(bool active, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_EVENTEMITTER_SPEC_ERRORS(
          1,
          "onHomeWheel",
          "    REACT_EVENT(onHomeWheel) std::function<void(std::string)> onHomeWheel;\n");
  }
};

} // namespace LomaTunesWindows
