#pragma once
// React Native Windows TurboModule surface for the embedded CPython core.
// JS spec: src/specs/NativeLomaTunesPython.ts (Codegen, name "LomaTunesPython").
// Methods return Promises resolved from the Python worker thread, so JS/UI
// never block on yt-dlp/ytmusicapi work.
#include "EmbeddedPython.h"
#include "../LomaTunesPlayer/HotUpdate.h"
#include "WebSessionWindow.h"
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
    //   python/Lib/site-packages/   empty (standard library only)
    //   python-app/        copy of shared/python (ytdlp/), made by
    //                      scripts/prepare-python-runtime.ps1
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
    config.moduleSearchPaths = {};
    // Hot update (Testing only): applied Python wins over the shipped
    // copy. Empty for the main app, which never sees the override.
    if (auto overrideDir = lomatunes_hotupdate::PythonAppOverride();
        !overrideDir.empty()) {
      config.moduleSearchPaths.push_back(overrideDir);
    }
    config.moduleSearchPaths.insert(config.moduleSearchPaths.end(), {
        (exeDir / L"python-app").wstring(),
        (exeDir / L"python" / L"Lib" / L"site-packages").wstring(),
    });
    std::string error;
    // Result is kept in the singleton (stage + real CPython error) and
    // surfaced through getStatus()/per-call errors; the app window must
    // still open without the Python runtime.
    m_pythonReady =
        lomatunes::EmbeddedPython::instance().initialize(config, error);
    m_pythonInitError = error;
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
    // Native detailed status (initialized/imports/versions/stage/error),
    // NOT ytdlp.main "status": that import is itself part of the check.
    auto future = lomatunes::EmbeddedPython::instance().status();
    std::thread([future = std::move(future), promise]() mutable {
      promise.Resolve(future.get());
    }).detach();
  }

  // Hot update file operations (Testing only; native gate inside
  // HandleAction). JS downloads + hash-verifies, native only writes
  // whitelisted paths under the Testing data folder and swaps copies.
  REACT_METHOD(hotUpdate)
  void hotUpdate(std::string action, std::string payloadJson,
                 ReactPromise<std::string> promise) noexcept {
    if (action == "restart") {
      if (!lomatunes_identity::IsTesting()) {
        promise.Resolve("{\"success\":false}");
        return;
      }
      // Spawn the replacement BEFORE exiting, and only exit when the
      // spawn actually succeeded (Davi 0.1.7Testing: app closed and
      // never reopened). Quoted command line + exe folder as working
      // directory, same as launching from the shortcut.
      wchar_t exe[MAX_PATH]{};
      if (!GetModuleFileNameW(nullptr, exe, MAX_PATH)) {
        promise.Resolve(
            "{\"success\":false,\"error\":\"restart: exe path unknown\"}");
        return;
      }
      std::wstring exePath(exe);
      std::wstring commandLine = L"\"" + exePath + L"\"";
      std::wstring workDir =
          std::filesystem::path(exePath).parent_path().wstring();
      STARTUPINFOW si{sizeof(si)};
      PROCESS_INFORMATION pi{};
      if (!CreateProcessW(exe, commandLine.data(), nullptr, nullptr,
                          FALSE, CREATE_NEW_PROCESS_GROUP, nullptr,
                          workDir.c_str(), &si, &pi)) {
        promise.Resolve(
            "{\"success\":false,\"error\":\"restart: CreateProcess "
            "failed\"}");
        return;
      }
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      promise.Resolve("{\"success\":true}");
      std::thread([] {
        Sleep(400);
        ExitProcess(0);
      }).detach();
      return;
    }
    if (action == "launchNativeUpdate") {
      // Native update via the shipped PowerShell updater: it
      // downloads the native payload from GitHub, verifies hashes,
      // closes this app, swaps binaries with rollback and restarts.
      // Testing only, script path fixed next to the exe (never JS).
      if (!lomatunes_identity::IsTesting()) {
        promise.Resolve("{\"success\":false}");
        return;
      }
      wchar_t exe[MAX_PATH]{};
      if (!GetModuleFileNameW(nullptr, exe, MAX_PATH)) {
        promise.Resolve(
            "{\"success\":false,\"error\":\"native update: exe path unknown\"}");
        return;
      }
      std::filesystem::path exeDir =
          std::filesystem::path(exe).parent_path();
      std::filesystem::path script =
          exeDir / L"LomaTunes-NativeUpdate.ps1";
      std::error_code ec;
      if (!std::filesystem::exists(script, ec)) {
        promise.Resolve(
            "{\"success\":false,\"error\":\"native update script missing\"}");
        return;
      }
      std::wstring commandLine =
          L"powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"" +
          script.wstring() + L"\" -AppDir \"" + exeDir.wstring() + L"\"";
      STARTUPINFOW si{sizeof(si)};
      PROCESS_INFORMATION pi{};
      if (!CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr,
                          FALSE, CREATE_NEW_CONSOLE | CREATE_NEW_PROCESS_GROUP,
                          nullptr, exeDir.wstring().c_str(), &si, &pi)) {
        promise.Resolve(
            "{\"success\":false,\"error\":\"native update: CreateProcess failed\"}");
        return;
      }
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      promise.Resolve("{\"success\":true}");
      return;
    }
    promise.Resolve(lomatunes_hotupdate::HandleAction(action, payloadJson));
  }

  REACT_METHOD(connectWebSession)
  void connectWebSession(std::string profileId, double consentVersion,
                         ReactPromise<std::string> promise) noexcept {
    // Dedicated WebView2 login window on its own STA thread (the
    // RN Win32 UI thread has no XAML Application; creating WinUI
    // windows there crashed the whole app in 0.4.2). JS receives
    // only sanitized status/identity/error; cookie values stay in
    // native code and embedded Python. Any native failure resolves
    // with a visible error — it must never close the app.
    try {
      const bool opened = lomatunes::OpenWebSessionLogin(
          profileId, consentVersion,
          [promise](std::string json) mutable {
            promise.Resolve(json);
          });
      if (!opened) {
        promise.Resolve(
            "{\"success\":false,\"code\":\"WEB_SESSION_BUSY\","
            "\"error\":\"Já existe uma janela de login web "
            "aberta.\"}");
      }
    } catch (...) {
      promise.Resolve(
          "{\"success\":false,\"code\":\"WEB_SESSION_ERROR\","
          "\"error\":\"Não consegui abrir a janela de login do "
          "Google. O resto do aplicativo continua funcionando.\"}");
    }
  }

 private:
  ReactContext m_reactContext{nullptr};
  bool m_pythonReady = false;
  std::string m_pythonInitError;
};

}  // namespace winrt::LomaTunesWindows
