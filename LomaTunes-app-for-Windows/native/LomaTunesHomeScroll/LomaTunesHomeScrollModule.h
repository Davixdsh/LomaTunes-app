#pragma once
// TurboModule surface for native Home wheel forwarding.
// JS spec: src/specs/NativeLomaTunesHomeScroll.ts (Codegen name
// "LomaTunesHomeScroll"). Ticks cross as JSON strings:
// {delta, horizontal, shift, ctrl, x, y} in client DIP.
#include "HomeScrollBridge.h"

#include "JSValue.h"
#include "NativeModules.h"
#include "codegen/NativeLomaTunesHomeScrollSpec.g.h"

#include <string>

namespace winrt::LomaTunesWindows {

REACT_TURBO_MODULE(LomaTunesHomeScrollModule, L"LomaTunesHomeScroll")
struct LomaTunesHomeScrollModule {
  using ModuleSpec = ::LomaTunesWindows::LomaTunesHomeScrollSpec;

  REACT_INIT(Initialize)
  void Initialize(
      winrt::Microsoft::ReactNative::ReactContext const &reactContext) noexcept {
    auto jsDispatcher = reactContext.JSDispatcher();
    lomatunes::home_scroll::SetCallback(
        [this, jsDispatcher](std::string payload) {
          jsDispatcher.Post([this, payload = std::move(payload)]() mutable {
            if (onHomeWheel) onHomeWheel(std::move(payload));
          });
        });
  }

  REACT_EVENT(onHomeWheel)
  std::function<void(std::string)> onHomeWheel;

  REACT_METHOD(setHomeActive)
  void setHomeActive(bool active,
                     ::React::ReactPromise<std::string> &&result) noexcept {
    lomatunes::home_scroll::SetActive(active);
    result.Resolve(active ? "active" : "inactive");
  }
};

} // namespace winrt::LomaTunesWindows
