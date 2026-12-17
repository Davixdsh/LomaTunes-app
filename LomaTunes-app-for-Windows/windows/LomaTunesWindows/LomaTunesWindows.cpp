// LomaTunesWindows.cpp : Defines the entry point for the application.
//

#include "pch.h"
#include "LomaTunesWindows.h"

#include "AutolinkedNativeModules.g.h"

// Windows App SDK Bootstrapper (unpackaged, framework-dependent): the
// Framework package must join the process package graph before any WinUI 3
// API is touched. Auto-initialization is disabled in the .vcxproj
// (WindowsAppSdkBootstrapInitialize=false) so this explicit call is the
// single initialization point, with real error handling.
#include <MddBootstrap.h>
#include <WindowsAppSDK-VersionInfo.h>
#include <shlobj.h>
#include <cstdio>
#include <mutex>
#include <winrt/Windows.ApplicationModel.Core.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.UI.h>

#include "NativeModules.h"

// Stage 2/3 native modules defined in this app project.
#include "../../native/LomaTunesPython/LomaTunesPythonModule.h"
#include "../../native/LomaTunesPlayer/LomaTunesPlayerModule.h"
#include "../../native/LomaTunesPlayer/LomaTunesVideoView.h"

// A PackageProvider containing any turbo modules you define within this app project
struct CompReactPackageProvider
    : winrt::implements<CompReactPackageProvider, winrt::Microsoft::ReactNative::IReactPackageProvider> {
 public: // IReactPackageProvider
  void CreatePackage(winrt::Microsoft::ReactNative::IReactPackageBuilder const &packageBuilder) noexcept {
    AddAttributedModules(packageBuilder, true);
    winrt::LomaTunesWindows::implementation::RegisterLomaTunesVideoViewNativeComponent(packageBuilder);
  }
};


// Startup diagnostics: %LOCALAPPDATA%\LomaTunes\logs\startup.log
// Records each initialization stage so a white screen is diagnosable
// from the installed app alone. No tokens/cookies/headers are logged.
namespace {
std::mutex g_logMutex;
std::wstring StartupLogPath() {
  PWSTR localAppData = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData))) {
    return L"";
  }
  std::wstring dir{localAppData};
  CoTaskMemFree(localAppData);
  dir += L"\\LomaTunes";
  CreateDirectoryW(dir.c_str(), nullptr);
  dir += L"\\logs";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\startup.log";
}
void StartupLog(std::wstring const &message) {
  std::lock_guard<std::mutex> lock(g_logMutex);
  std::wstring path = StartupLogPath();
  if (path.empty()) return;
  FILE *file = nullptr;
  if (_wfopen_s(&file, path.c_str(), L"a, ccs=UTF-8") != 0 || !file) return;
  SYSTEMTIME now{};
  GetLocalTime(&now);
  fwprintf(file, L"%04d-%02d-%02d %02d:%02d:%02d.%03d %s\n", now.wYear, now.wMonth,
           now.wDay, now.wHour, now.wMinute, now.wSecond, now.wMilliseconds,
           message.c_str());
  fclose(file);
}
} // namespace

namespace {
// AsyncStorage's Windows implementation falls back to
// ApplicationData::Current().LocalFolder(), which throws without package
// identity. Point it at %LOCALAPPDATA%\LomaTunes (mutable user data,
// outside the install directory) through its documented property instead.
void ConfigureAsyncStoragePath() {
  PWSTR localAppData = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData))) {
    return;
  }
  std::wstring dir{localAppData};
  CoTaskMemFree(localAppData);
  dir += L"\\LomaTunes";
  CreateDirectoryW(dir.c_str(), nullptr);
  auto properties = winrt::Windows::ApplicationModel::Core::CoreApplication::Properties();
  properties.Insert(L"React-Native-Community-Async-Storage-Database-Path",
                    winrt::box_value(winrt::hstring{dir + L"\\AsyncStorage.db"}));
}
} // namespace

namespace {
// F11 toggles true full screen (borderless presenter) and back to the
// overlapped window, keeping minimize/maximize/close in windowed mode.
winrt::Microsoft::UI::Windowing::AppWindow g_appWindow{nullptr};
HHOOK g_keyboardHook = nullptr;
LRESULT CALLBACK KeyboardHookProc(int code, WPARAM wParam, LPARAM lParam) {
  if (code == HC_ACTION && wParam == WM_KEYDOWN && g_appWindow) {
    auto const *info = reinterpret_cast<KBDLLHOOKSTRUCT const *>(lParam);
    if (info && info->vkCode == VK_F11) {
      try {
        using namespace winrt::Microsoft::UI::Windowing;
        if (g_appWindow.Presenter().Kind() == AppWindowPresenterKind::FullScreen) {
          g_appWindow.SetPresenter(AppWindowPresenterKind::Overlapped);
          if (auto overlapped = g_appWindow.Presenter().try_as<OverlappedPresenter>()) {
            overlapped.Maximize();
          }
        } else {
          g_appWindow.SetPresenter(AppWindowPresenterKind::FullScreen);
        }
      } catch (...) {
      }
      return 1;
    }
  }
  return CallNextHookEx(g_keyboardHook, code, wParam, lParam);
}
} // namespace

// The entry point of the Win32 application
_Use_decl_annotations_ int CALLBACK WinMain(HINSTANCE instance, HINSTANCE, PSTR /* commandLine */, int showCmd) {
  // COM must be initialized on this thread before the Bootstrapper call.
  StartupLog(L"process start");
#ifdef BUNDLE
  StartupLog(L"BUNDLE macro: defined (load bundle file from disk)");
#else
  StartupLog(L"BUNDLE macro: NOT defined (Metro dev server expected)");
#endif
  winrt::init_apartment(winrt::apartment_type::single_threaded);

  // Join the Windows App SDK Framework package (1.8) to this process.
  // The runtime itself is installed by LomaTunes-Setup.exe; if it is
  // missing or incompatible, fail with a clear message instead of a
  // class-not-registered crash deep inside WinUI.
  const HRESULT bootstrapHr = MddBootstrapInitialize2(
      WINDOWSAPPSDK_RELEASE_MAJORMINOR, WINDOWSAPPSDK_RELEASE_VERSION_TAG_W,
      PACKAGE_VERSION{WINDOWSAPPSDK_RUNTIME_VERSION_UINT64}, MddBootstrapInitializeOptions_None);
  StartupLog(L"Windows App SDK Bootstrapper HRESULT=0x" +
             std::to_wstring(static_cast<unsigned long>(bootstrapHr)));
  if (FAILED(bootstrapHr)) {
    MessageBoxW(nullptr,
                L"O LomaTunes nao conseguiu inicializar o Windows App SDK 1.8. "
                L"Reinstale o LomaTunes para reparar as dependencias.",
                L"LomaTunes", MB_OK | MB_ICONERROR);
    return static_cast<int>(bootstrapHr);
  }

  ConfigureAsyncStoragePath();

  // Enable per monitor DPI scaling
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

  // Find the path hosting the app exe file
  WCHAR appDirectory[MAX_PATH];
  GetModuleFileNameW(NULL, appDirectory, MAX_PATH);
  PathCchRemoveFileSpec(appDirectory, MAX_PATH);

  // Create a ReactNativeWin32App with the ReactNativeAppBuilder
  auto reactNativeWin32App{winrt::Microsoft::ReactNative::ReactNativeAppBuilder().Build()};

  // Configure the initial InstanceSettings for the app's ReactNativeHost
  auto settings{reactNativeWin32App.ReactNativeHost().InstanceSettings()};
  // Register any autolinked native modules
  RegisterAutolinkedNativeModulePackages(settings.PackageProviders());
  // Register any native modules defined within this app project
  settings.PackageProviders().Append(winrt::make<CompReactPackageProvider>());

    // When loading the JS bundle from a file (not Metro):
  // Set the path (on disk) where the .bundle file is located
  settings.BundleRootPath(std::wstring(L"file://").append(appDirectory).append(L"\\Bundle\\").c_str());

  // Set the name of the bundle file (without the .bundle extension)
  settings.JavaScriptBundleFile(L"index.windows");
  {
    std::wstring bundlePath =
        std::wstring(appDirectory) + L"\\Bundle\\index.windows.bundle";
    WIN32_FILE_ATTRIBUTE_DATA attrs{};
    bool exists = GetFileAttributesExW(bundlePath.c_str(), GetFileExInfoStandard, &attrs);
    long long size = exists ? (static_cast<long long>(attrs.nFileSizeHigh) << 32) +
                                  attrs.nFileSizeLow
                            : -1;
    StartupLog(L"exe directory: " + std::wstring(appDirectory));
    StartupLog(L"BundleRootPath: " + std::wstring(settings.BundleRootPath()));
    StartupLog(L"JavaScriptBundleFile: index.windows");
    StartupLog(L"bundle file: " + bundlePath + L" exists=" +
               (exists ? L"yes" : L"NO") + L" size=" + std::to_wstring(size));
    StartupLog(L"component: LomaTunesWindows");
  }
  settings.NativeLogger([](winrt::Microsoft::ReactNative::LogLevel level,
                           winrt::hstring const &message) {
    StartupLog(L"JS log level=" + std::to_wstring(static_cast<int>(level)) + L": " +
               std::wstring(message));
  });
  settings.InstanceCreated([](winrt::Windows::Foundation::IInspectable const &,
                              winrt::Microsoft::ReactNative::InstanceCreatedEventArgs const &) {
    StartupLog(L"React instance created (Hermes up, JS not loaded yet)");
  });
  settings.InstanceLoaded([](winrt::Windows::Foundation::IInspectable const &,
                             winrt::Microsoft::ReactNative::InstanceLoadedEventArgs const &args) {
    StartupLog(args.Failed() ? L"JS bundle load FAILED"
                             : L"JS bundle loaded successfully");
  });

  // JS Entry file to use when loading from Metro:
  settings.DebugBundlePath(L"index");

#if BUNDLE
  // Disable hot reload - bundle will be loaded from prebuilt bundle file.
  settings.UseFastRefresh(false);
  StartupLog(L"UseFastRefresh=false (offline bundle)");
#else
  // Enable hot reload - load the JS bundle from Metro
  settings.UseFastRefresh(true);
  StartupLog(L"UseFastRefresh=true (Metro)");
#endif
#if _DEBUG
  // For Debug builds
  // Enable Direct Debugging of JS
  settings.UseDirectDebugger(true);
  // Enable the Developer Menu
  settings.UseDeveloperSupport(true);
#else
  // For Release builds:
  // Disable Direct Debugging of JS
  settings.UseDirectDebugger(false);
  // Disable the Developer Menu
  settings.UseDeveloperSupport(false);
#endif

  // Get the AppWindow so we can configure its initial title and size
  auto appWindow{reactNativeWin32App.AppWindow()};
  appWindow.Title(L"LomaTunes");
  g_appWindow = appWindow;
  try {
    using namespace winrt::Microsoft::UI::Windowing;
    // Title bar integrated with the app background (#121212, same as the
    // shared JS theme in App.js), native caption buttons preserved.
    if (auto titleBar = appWindow.TitleBar()) {
      winrt::Windows::UI::Color const bg{255, 0x12, 0x12, 0x12};
      winrt::Windows::UI::Color const fg{255, 0xFF, 0xFF, 0xFF};
      winrt::Windows::UI::Color const hover{255, 0x2A, 0x2A, 0x2A};
      winrt::Windows::UI::Color const pressed{255, 0x3A, 0x3A, 0x3A};
      titleBar.BackgroundColor(bg);
      titleBar.ForegroundColor(fg);
      titleBar.InactiveBackgroundColor(bg);
      titleBar.InactiveForegroundColor(fg);
      titleBar.ButtonBackgroundColor(bg);
      titleBar.ButtonForegroundColor(fg);
      titleBar.ButtonHoverBackgroundColor(hover);
      titleBar.ButtonHoverForegroundColor(fg);
      titleBar.ButtonPressedBackgroundColor(pressed);
      titleBar.ButtonPressedForegroundColor(fg);
      titleBar.ButtonInactiveBackgroundColor(bg);
      titleBar.ButtonInactiveForegroundColor(fg);
    }
    // Start maximized (full work area) before the window is shown, so it
    // never appears small first. Restore/minimize/close stay native.
    if (auto overlapped = appWindow.Presenter().try_as<OverlappedPresenter>()) {
      overlapped.Maximize();
    }
  } catch (...) {
    StartupLog(L"window presenter/titlebar setup failed; continuing windowed");
  }
  g_keyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, KeyboardHookProc, instance, 0);

  // Get the ReactViewOptions so we can set the initial RN component to load
  auto viewOptions{reactNativeWin32App.ReactViewOptions()};
  viewOptions.ComponentName(L"LomaTunesWindows");

  StartupLog(L"starting ReactNativeWin32App");
  reactNativeWin32App.Start();
  if (g_keyboardHook) UnhookWindowsHookEx(g_keyboardHook);
  g_appWindow = nullptr;
  StartupLog(L"ReactNativeWin32App exited");

  MddBootstrapShutdown();
  return 0;
}
