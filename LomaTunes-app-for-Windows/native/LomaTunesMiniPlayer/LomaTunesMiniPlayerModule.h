#pragma once
// TurboModule surface for the native floating miniplayer.
// JS spec: src/specs/NativeLomaTunesMiniPlayer.ts (Codegen name
// "LomaTunesMiniPlayer"). State crosses as JSON; actions stream back
// through onMiniPlayerAction so the shared JS queue stays in charge.
#include "MiniPlayerWindow.h"

#include "JSValue.h"
#include "NativeModules.h"
#include "codegen/NativeLomaTunesMiniPlayerSpec.g.h"

#include <string>

namespace winrt::LomaTunesWindows {

REACT_TURBO_MODULE(LomaTunesMiniPlayerModule, L"LomaTunesMiniPlayer")
struct LomaTunesMiniPlayerModule {
  using ModuleSpec = ::LomaTunesWindows::LomaTunesMiniPlayerSpec;

  REACT_INIT(Initialize)
  void Initialize(
      winrt::Microsoft::ReactNative::ReactContext const &reactContext) noexcept {
    auto jsDispatcher = reactContext.JSDispatcher();
    lomatunes::MiniPlayerWindow::Instance().SetActionCallback(
        [this, jsDispatcher](std::string action) {
          jsDispatcher.Post([this, action = std::move(action)]() mutable {
            if (onMiniPlayerAction) onMiniPlayerAction(std::move(action));
          });
        });
  }

  REACT_EVENT(onMiniPlayerAction)
  std::function<void(std::string)> onMiniPlayerAction;

  REACT_METHOD(show)
  void show(std::string stateJson,
            ::React::ReactPromise<std::string> &&result) noexcept {
    result.Resolve(lomatunes::MiniPlayerWindow::Instance().Show(stateJson));
  }
  REACT_METHOD(update)
  void update(std::string stateJson,
              ::React::ReactPromise<std::string> &&result) noexcept {
    result.Resolve(lomatunes::MiniPlayerWindow::Instance().Update(stateJson));
  }
  REACT_METHOD(updatePosition)
  void updatePosition(double positionMs, double durationMs, bool isPlaying,
                      ::React::ReactPromise<std::string> &&result) noexcept {
    result.Resolve(lomatunes::MiniPlayerWindow::Instance().UpdatePosition(
        positionMs, durationMs, isPlaying));
  }
  REACT_METHOD(hide)
  void hide(::React::ReactPromise<std::string> &&result) noexcept {
    result.Resolve(lomatunes::MiniPlayerWindow::Instance().Hide());
  }
  REACT_METHOD(isVisible)
  void isVisible(::React::ReactPromise<std::string> &&result) noexcept {
    result.Resolve(lomatunes::MiniPlayerWindow::Instance().IsVisible());
  }
};

} // namespace winrt::LomaTunesWindows
