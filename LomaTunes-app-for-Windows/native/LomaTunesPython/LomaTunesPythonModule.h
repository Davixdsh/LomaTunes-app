#pragma once
// React Native Windows TurboModule surface for the embedded CPython core.
// JS spec: src/specs/NativeLomaTunesPython.ts (Codegen, name "LomaTunesPython").
// Methods return Promises resolved from the Python worker thread, so JS/UI
// never block on yt-dlp/ytmusicapi work.
#include "EmbeddedPython.h"
#include "JSValue.h"
#include "NativeModules.h"

#include <windows.h>

#include <filesystem>
#include <string>
#include <vector>

using namespace winrt::Microsoft::ReactNative;

namespace winrt::LomaTunesWindows {

REACT_MODULE(LomaTunesPythonModule, L"LomaTunesPython")
struct LomaTunesPythonModule {
  REACT_INIT(Initialize)
  void Initialize(ReactContext const& reactContext) noexcept {
    m_reactContext = reactContext;
    // Runtime layout inside the app package (prepared at build time by
    // scripts/prepare-python-runtime.ps1):
    //   python/            embeddable CPython 3.12 x64 (python312.dll, ...)
    //   python/Lib/site-packages/   yt-dlp, ytmusicapi, romanization deps
    //   python-app/        copy of LomaTunes-app-for-Android/python (ytdlp/)
    // Beside the executable, NOT the current directory: the installed
    // layout puts python\ and python-app\ next to LomaTunes.exe, and
    // the process working directory is not guaranteed to be that folder.
    std::vector<wchar_t> exePath(MAX_PATH);
    DWORD exePathLen = 0;
    for (;;) {
      exePathLen = GetModuleFileNameW(
          nullptr, exePath.data(), static_cast<DWORD>(exePath.size()));
      if (exePathLen == 0 ||
          exePathLen < static_cast<DWORD>(exePath.size())) {
        break;
      }
      // Truncated (long install path): grow instead of silently
      // falling back to the working directory.
      exePath.resize(exePath.size() * 2);
    }
    auto exeDir = exePathLen > 0
        ? std::filesystem::path(exePath.data()).parent_path()
        : std::filesystem::current_path();
    lomatunes::EmbeddedPythonConfig config;
    config.pythonHome = (exeDir / L"python").wstring();
    config.moduleSearchPaths = {
        (exeDir / L"python-app").wstring(),
        (exeDir / L"python" / L"Lib" / L"site-packages").wstring(),
    };
    std::string error;
    lomatunes::EmbeddedPython::instance().initialize(config, error);
    // Failure is surfaced per-call as the Android-shaped error JSON;
    // the app window must still open without the Python runtime.
  }

  REACT_METHOD(request)
  void request(std::string action, std::string payloadJson,
               ReactPromise<std::string> promise) noexcept {
    auto future = lomatunes::EmbeddedPython::instance().request(
        std::move(action), std::move(payloadJson));
    std::thread([future = std::move(future), promise]() mutable {
      promise.Resolve(future.get());
    }).detach();
  }

  REACT_METHOD(romanize)
  void romanize(std::string payloadJson,
                ReactPromise<std::string> promise) noexcept {
    auto future =
        lomatunes::EmbeddedPython::instance().romanize(std::move(payloadJson));
    std::thread([future = std::move(future), promise]() mutable {
      promise.Resolve(future.get());
    }).detach();
  }

  REACT_METHOD(cancelCurrentRequest)
  void cancelCurrentRequest(ReactPromise<std::string> promise) noexcept {
    lomatunes::EmbeddedPython::instance().cancelCurrent();
    promise.Resolve("{\"success\":true}");
  }

  REACT_METHOD(getStatus)
  void getStatus(ReactPromise<std::string> promise) noexcept {
    request("status", "{}", promise);
  }

 private:
  ReactContext m_reactContext{nullptr};
};

}  // namespace winrt::LomaTunesWindows
