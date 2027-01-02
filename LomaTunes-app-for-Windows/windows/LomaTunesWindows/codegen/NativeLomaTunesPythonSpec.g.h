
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

struct LomaTunesPythonSpec : winrt::Microsoft::ReactNative::TurboModuleSpec {
  static constexpr auto methods = std::tuple{
      Method<void(std::string, std::string, Promise<std::string>) noexcept>{0, L"request"},
      Method<void(std::string, Promise<std::string>) noexcept>{1, L"romanize"},
      Method<void(Promise<std::string>) noexcept>{2, L"cancelCurrentRequest"},
      Method<void(Promise<std::string>) noexcept>{3, L"getStatus"},
      Method<void(std::string, double, Promise<std::string>) noexcept>{4, L"connectWebSession"},
      Method<void(std::string, std::string, Promise<std::string>) noexcept>{5, L"hotUpdate"},
  };

  template <class TModule>
  static constexpr void ValidateModule() noexcept {
    constexpr auto methodCheckResults = CheckMethods<TModule, LomaTunesPythonSpec>();

    REACT_SHOW_METHOD_SPEC_ERRORS(
          0,
          "request",
          "    REACT_METHOD(request) void request(std::string action, std::string payloadJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(request) static void request(std::string action, std::string payloadJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          1,
          "romanize",
          "    REACT_METHOD(romanize) void romanize(std::string payloadJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(romanize) static void romanize(std::string payloadJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          2,
          "cancelCurrentRequest",
          "    REACT_METHOD(cancelCurrentRequest) void cancelCurrentRequest(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(cancelCurrentRequest) static void cancelCurrentRequest(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          3,
          "getStatus",
          "    REACT_METHOD(getStatus) void getStatus(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(getStatus) static void getStatus(::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          4,
          "connectWebSession",
          "    REACT_METHOD(connectWebSession) void connectWebSession(std::string profileId, double consentVersion, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(connectWebSession) static void connectWebSession(std::string profileId, double consentVersion, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
    REACT_SHOW_METHOD_SPEC_ERRORS(
          5,
          "hotUpdate",
          "    REACT_METHOD(hotUpdate) void hotUpdate(std::string action, std::string payloadJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n"
          "    REACT_METHOD(hotUpdate) static void hotUpdate(std::string action, std::string payloadJson, ::React::ReactPromise<std::string> &&result) noexcept { /* implementation */ }\n");
  }
};

} // namespace LomaTunesWindows
