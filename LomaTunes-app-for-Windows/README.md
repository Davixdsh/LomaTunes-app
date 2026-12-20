# LomaTunes for Windows

> **Under active development.** This version already shares the full
> Android interface, but playback and distribution are still being
> stabilized.

React Native for Windows (Fabric/New Architecture, Hermes) with
official CPython embedded in the app process through a C++ TurboModule.
No Electron, no Tauri, no C#/WinUI, no Python sidecar or subprocess.

## Status

- **Base:** React Native Windows 0.85.4 / React Native 0.85.3 /
  React 19.2.3, C++/Win32/Hermes/Fabric project in `windows/`. Metro
  imports the shared code from `../LomaTunes-app-for-Android/src` via
  `watchFolders` (a single React copy pinned in the resolver; `expo-av`
  mapped to the Windows adapter). Full matrix in
  [`docs/compatibility.md`](docs/compatibility.md).
- **Embedded Python:** C++ core in `native/LomaTunesPython/` (single
  initialization, worker lanes for playback/catalog/lyrics, GIL per
  call, cancellation) plus a Codegen spec
  (`src/specs/NativeLomaTunesPython.ts`) and a JS adapter with the same
  exports as Android's `YtDlpBridge.js`. The Python contract is
  preserved: `ytdlp.main.request_json(action, payloadJson)`. The
  Python code is the single shared source in `../shared/python/`,
  the same tree Android embeds with Chaquopy.
- **Native player:** WinRT `MediaPlayer` behind a TurboModule
  (`native/LomaTunesPlayer/`) plus a Fabric video component.
  InnerTube stream headers are forwarded: HLS/DASH via
  `AdaptiveMediaSource` + `HttpClient`, progressive media via an HTTP
  Range stream. SMTC next/previous feed the JS queue. See
  [`docs/player-stage3.md`](docs/player-stage3.md).
- **Videoclip MP4 + bundled FFmpeg:** the clip plays progressive
  H.264/AAC MP4 in WebView2; when only separate video/audio exist,
  embedded Python downloads them and a minimal static FFmpeg 8.1
  remuxes them (stream copy) into one local MP4. FFmpeg is
  (LGPL-2.1-or-later, ~2 MB, no DLLs) compiled from the pinned
  official source tarball and shipped in the install folder's
  `ffmpeg` subfolder (`tools/build-ffmpeg.ps1`, pin in
  `installer/ffmpeg-payload.json`; replaceable via
  `LOMATUNES_FFMPEG_PATH`). See
  [`docs/windows-mp4-videoclip.md`](docs/windows-mp4-videoclip.md)
  and [`docs/ffmpeg-license.md`](docs/ffmpeg-license.md).
- **Integration:** the shared `PlayerScreen` (queue, lyrics,
  audio/video switching) runs on Windows; Metro redirects
  `native/YtDlpBridge` to the embedded CPython adapter. Details in
  [`docs/stage4-integration.md`](docs/stage4-integration.md).
- **Full Android interface:** `src/App.js` mirrors the Android
  `App.js` structure — Home/Search/Library/Profile with the original
  `TopTabBar`, Player/Auth as modals — importing screens, components,
  styles, and hooks directly from `../LomaTunes-app-for-Android/src`
  through Metro (single source of truth, no physical copy). Navigation
  is a JS-only implementation (`src/navigation/WindowsNavigators.js`)
  because `native-stack` depends on `react-native-screens`, which is
  incompatible with RNW 0.85 New Architecture/Win32. BoxCompanion and
  KioskWifi are Android-native integrations and are not registered on
  Windows. Keyboard/mouse feed the shared `FocusManager`.
- **Distribution:** unpackaged Win32 app (no package identity),
  framework-dependent on the Windows App SDK 1.8, initialized
  explicitly through the Bootstrapper in `WinMain`.
  `LomaTunes-Setup-<version>.exe` (NSIS, `installer/LomaTunes.nsi`)
  installs per user into `%LOCALAPPDATA%\Programs\LomaTunes`, creates
  a Start Menu shortcut (desktop shortcut optional, unchecked),
  silently installs the embedded official prerequisites when missing
  (Windows App SDK Runtime 1.8 x64 and Visual C++ Redistributable
  x64; elevation only for that step), and ships its own uninstaller.
  User data lives in `%LOCALAPPDATA%\LomaTunes` and survives updates
  and, by default, uninstallation. The installer has no commercial
  code signature, so SmartScreen may warn.
- **Build pipeline:** GitHub Actions
  (`.github/workflows/lomatunes-windows.yml`, manual dispatch with
  debug/release/installer targets). Dependency caches (npm, CPython,
  pip, NuGet, installer prerequisites) are preserved between runs.
  Build recovery notes are in
  [`docs/build-recovery.md`](docs/build-recovery.md).

Firebase configuration is supplied through CI variables/secrets
(`EXPO_PUBLIC_FIREBASE_*`) and inlined into the bundle at build time;
when absent, the build still succeeds and the app runs in
guest/unconfigured mode. No values are committed to the repository.

## Versioning

The Windows app version lives in `package.json` (currently **0.3.2**)
and flows into the installer (`AppVersion`), the executable version
resource, and the GitHub Release title. Each new generated Windows
version increments the last number automatically (0.3.2, 0.3.3, ...)
unless a specific version is named.

Installing a new version clears disposable cache only: physical
`audio_cache`/`video_cache`/`cache` folders in the installer, plus
allowlisted lyrics/Home/identification/media-registry records on first
launch. Playlists, favorites, history, account, settings, downloads and
user-approved lyrics are preserved.

## Run (Windows)

Prerequisites: Visual Studio 2026 (MSVC v145), .NET 10,
Windows App SDK 1.8, Windows SDK 10.0.26100.0, Node >= 20,
Developer Mode.

```powershell
npm ci
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npx react-native run-windows --arch x64
```

`prepare-python-runtime.ps1` prepares the CPython 3.12.10 embeddable
runtime plus official headers/lib and copies the shared
`../shared/python/` (standard library only, see its
`requirements.txt`) to `runtime/python-app`.

The native modules (Python and player) are already included in
`windows/LomaTunesWindows/LomaTunesWindows.vcxproj`, linking
`python312.lib` and copying the runtime to the output after build.

## Build the installer (Windows)

```powershell
npm ci
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npm test
npm run bundle:windows
msbuild /restore windows\LomaTunesWindows.sln /p:Configuration=Release /p:Platform=x64 /m
.\scripts\prepare-distribution.ps1
.\tools\build-ffmpeg.ps1
.\scripts\download-prereqs.ps1
makensis /DVERSION=0.3.2 /DDISTDIR=dist\LomaTunes /DOUTFILE=installer\Output\LomaTunes-Setup-0.3.2.exe installer\LomaTunes.nsi
# -> installer\Output\LomaTunes-Setup-<version>.exe
```

The workflow does the same for the `installer` target, tests
installation, startup, and uninstallation on the runner, and
publishes `LomaTunes-Setup-<version>.exe` to a GitHub prerelease when the build
succeeds.

See the repository root [`README.md`](../README.md) for the project
overview, trademark notice, and license status.
