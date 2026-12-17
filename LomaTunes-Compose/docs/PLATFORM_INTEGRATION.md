# Platform integration — Android, Windows, iOS, player

How the shared contracts (`docs/ARCHITECTURE.md`, `docs/BACKEND_CONTRACT.md`)
bind to each platform, what code exists, and what wiring is still
missing. Nothing below has been compiled or run yet
(`docs/BUILD_AND_TEST.md`); entry points still render the demo shell.

## Player contract (common)

`player/PlaybackController.kt`: `StateFlow<PlaybackState>` +
`SharedFlow<PlaybackEvent>` (Ended / Failed / MediaButton) over a
`NativePlayerAdapter` (`load(NativeLoadRequest)`, play/pause/stop/
unload, seek, rate, volume, mute, metadata, release).
`DefaultPlaybackController` owns the generation counter: events from a
superseded load are discarded, position comes only from the native
player, and play-after-end re-reports `Ended` instead of restarting
from 0 (same rules as the RN `playerSession.cjs`).

`domain/QueueController.kt` owns queue order/identity, shuffle order
and repeat OFF/ALL/ONE. The audio↔music-video flip is
`PlaybackController.load()` with the same track, the opposite-kind
`StreamSource` and `startPositionMs` aligned to the current position;
the queue is not touched. URL-expiry recovery (re-extract, alternate
client, bounded attempts) belongs in the presenter that glues
`UiPlaybackController` to `PlaybackController` + `QueueController` —
that presenter is **not written yet**; the UI currently runs on
`InMemoryUiPlaybackController` (no audio).

## Android

Existing code:

- `composeApp/src/androidMain/.../backend/ChaquopyYtDlpBackend.kt` —
  Chaquopy embedded Python called from Kotlin directly (no React
  Native). Lanes mirror the proven RN `YtDlpModule`: playback 1 worker
  (new request supersedes), catalog 2 queued, lyrics 1; `status` and
  `cache_cleanup` queue on playback without cancelling. Platform dirs
  injected by the host (`audio_cache`, `video_cache`, `offline` under
  `filesDir`, ffmpeg path), keeping the shared contract path-free.
- `composeApp/src/androidMain/.../player/Media3PlaybackAdapter.kt` —
  one Media3 ExoPlayer for audio and music video (only the MediaItem
  changes, at the aligned position); per-load headers via a fresh
  `DefaultHttpDataSource.Factory`, never logged; position sampled at
  250 ms. Media3 1.11.1 deps are declared in `composeApp/build.gradle.kts`.
- `androidApp/` — `MainActivity` (edge-to-edge, `setContent { App() }`),
  manifest with only INTERNET + ACCESS_NETWORK_STATE,
  `applicationId com.lomatunes.compose.exp` (installs beside production
  LomaTunes, never replaces it), minSdk 26 / targetSdk 36.

Missing wiring (in order):

1. **Chaquopy Gradle plugin + Python configuration** — not declared in
   any build file; `ChaquopyYtDlpBackend.kt` imports `com.chaquo.python.*`,
   so `:composeApp` Android compilation fails until the plugin, Python
   version, pip deps (yt-dlp, ytmusicapi, requests, romanization libs),
   `srcDirs` pointing at `backend/python/` and `assets/ffmpeg/<abi>/`
   are configured in `:androidApp` (as the production app does).
2. Entry-point wiring: construct `ChaquopyYtDlpBackend(context)`,
   `Media3PlaybackAdapter`, the `UiPlaybackController` presenter and
   real repositories, and pass them to `App(...)` in `MainActivity`.
3. Video surface: UI must attach `exoPlayer` to a PlayerView/Surface
   (no `AndroidView`/PlayerView exists in the UI yet) for the
   music-video flip to show pixels, plus fullscreen behavior.
4. Background playback: no foreground service, media session or
   notification exists in this tree yet (production Android behavior
   to preserve — see `FEATURE_INVENTORY.md`).
5. TV/remote focus (D-pad) and adaptive layouts: not ported; the
   SimpMusic shell is touch/mouse-first.

## Windows (Compose Desktop JVM)

Existing code:

- `composeApp/src/jvmMain/.../backend/WindowsYtDlpBackend.kt` — JVM →
  JNI → C ABI → existing `EmbeddedPython` (official CPython 3.12
  embedded in-process; no `python.exe`, subprocess or local server).
  Native side owns the lanes (playback 1 / catalog 2 / lyrics 1,
  priority + dedupe); each Kotlin call blocks a `Dispatchers.IO`
  thread on the native future. Coroutine cancellation cannot interrupt
  that wait — `cancelCurrent()` is the cancellation path. Strings cross
  JNI as UTF-8 byte arrays.
- `composeApp/src/jvmMain/.../player/WindowsMediaPlayerAdapter.kt` —
  JNI to the existing `PlayerEngine` (single
  `Windows.Media.Playback.MediaPlayer`, SMTC, HTTP range streaming,
  adaptive HLS; no libmpv, no second player), speaking its exact
  request/status JSON. The video surface stays native
  (MediaPlayerElement in XamlIsland, the existing `LomaTunesVideoView`
  path) — Compose Desktop cannot host it directly, so window/surface
  composition is an open design point.
- `backend/native-windows/` — `lomatunes_backend.dll` bridge: C ABI in
  `include/lomatunes_backend.h`, JNI in `src/jni_bridge.cpp`, glue in
  `src/lomatunes_backend.cpp`, `CMakeLists.txt` reusing
  `LomaTunes-app-for-Windows/native/{LomaTunesPython,LomaTunesPlayer}`
  sources in place (no copies). Requires `LOMA_PYTHON_DIR` (bundled
  CPython 3.12 x64 headers/libs) and a JDK for JNI.
- `desktopApp/` — Compose Desktop window (1280×800,
  "LomaTunes Compose (experimental)"), MSI/DMG/DEB packaging config.

Missing wiring (in order):

1. **Native build proof** — CMake is a skeleton contract: the reused
   sources expect the RN app's `pch.h`/C++/WinRT setup; either point
   `LOMA_RN_NATIVE_DIR` at a checkout with that include path or provide
   an equivalent precompiled header. No MSVC build has been run.
2. Packaging layout: `lomatunes_backend.dll` next to `python312.dll`,
   bundled CPython tree + site-packages, shared `ytdlp` package first
   on `sys.path`, data dir `%LOCALAPPDATA%\LomaTunes`. The existing
   Inno Setup online installer / delta update / Python-dependencies
   repo flow does not cover this tree yet.
3. Entry-point wiring in `desktopApp/.../Main.kt`: construct
   `WindowsYtDlpBackend` + `WindowsMediaPlayerAdapter` + presenter +
   repositories and pass to `App(...)` (today: demo shell).
4. Windows behaviors to preserve from the RN app: maximized start,
   F11 true fullscreen, title-bar color, miniplayer always-on-top,
   SMTC metadata, taskbar/volume integration — none ported yet.
5. Non-Windows desktop (macOS/Linux DMG/DEB configs exist) has no
   backend/player adapter; the JVM target is Windows-first by design.

## iOS

`composeApp` declares `iosArm64` + `iosSimulatorArm64` static framework
`ComposeApp`; `iosMain/MainViewController.kt` renders `App()` (demo
shell) and `iosApp/` holds only the SwiftUI host
(`LomaTunesApp.swift`) plus build notes. Linking requires macOS/Xcode
and an Xcode project that does not exist yet. No iOS backend (Python
embedding), player (AVPlayer) or repository implementation exists;
common contracts compile for iOS in principle, but that is unverified.
iOS is a skeleton for evaluation, not a target of this experiment.

## Cross-platform rules that must survive wiring

- One Python tree (`backend/python/ytdlp/`) for Android and Windows;
  platform differences stay in hosts (dirs, ffmpeg, lanes), never in
  forked Python files.
- Signed URLs/headers/tokens/queries are never logged, on any layer.
- Queue identity, flip alignment, generation-based stale-event
  rejection and bounded extraction recovery behave identically on
  Android and Windows.
- The experiment installs/runs beside production LomaTunes
  (`com.lomatunes.compose.exp`, separate desktop package) and never
  replaces it or its data.
