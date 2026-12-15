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
#include <winrt/Windows.ApplicationModel.Core.h>
#include <winrt/Windows.Foundation.Collections.h>

#include "NativeModules.h"

// Etapa 2/3 native modules defined in this app project.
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

// The entry point of the Win32 application
_Use_decl_annotations_ int CALLBACK WinMain(HINSTANCE instance, HINSTANCE, PSTR /* commandLine */, int showCmd) {
  // COM must be initialized on this thread before the Bootstrapper call.
  winrt::init_apartment(winrt::apartment_type::single_threaded);

  // Join the Windows App SDK Framework package (1.8) to this process.
  // The runtime itself is installed by LomaTunes-Setup.exe; if it is
  // missing or incompatible, fail with a clear message instead of a
  // class-not-registered crash deep inside WinUI.
  const HRESULT bootstrapHr = MddBootstrapInitialize2(
      WINDOWSAPPSDK_RELEASE_MAJORMINOR, WINDOWSAPPSDK_RELEASE_VERSION_TAG_W,
      PACKAGE_VERSION{WINDOWSAPPSDK_RUNTIME_VERSION_UINT64}, MddBootstrapInitializeOptions_None);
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

  // JS Entry file to use when loading from Metro:
  settings.DebugBundlePath(L"index");

#if BUNDLE
  // Disable hot reload - bundle will be loaded from prebuilt bundle file.
  settings.UseFastRefresh(false);
#else
  // Enable hot reload - load the JS bundle from Metro
  settings.UseFastRefresh(true);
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
  appWindow.Resize({1000, 1000});

  // Get the ReactViewOptions so we can set the initial RN component to load
  auto viewOptions{reactNativeWin32App.ReactViewOptions()};
  viewOptions.ComponentName(L"LomaTunesWindows");

  // Start the app
  reactNativeWin32App.Start();

  MddBootstrapShutdown();
  return 0;
}
