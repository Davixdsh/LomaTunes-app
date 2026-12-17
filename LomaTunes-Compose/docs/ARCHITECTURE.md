# Architecture — LomaTunes Compose experiment

Branch `experiment/compose-simpmusic-ui` (from `windows-desktop`),
tree `LomaTunes-Compose/`. Goal: evaluate the real SimpMusic visual
layer (Kotlin + Compose Multiplatform + Material 3, pinned commit
`04b39c5f1021d53e4486c074317e1cb0448a207b`) on top of LomaTunes' own
backend, players and lyrics — without touching `main`/`windows-desktop`
and without deleting the React Native apps. License consequences are
in `LICENSE_AND_DECISIONS.md`; this document describes the code as it
exists in the worktree, including what is still a stub.

## Principle: SimpMusic skin, LomaTunes organs

```
┌──────────────────────────────────────────────────────────────┐
│ UI (commonMain, adapted from SimpMusic, GPL-3.0)             │
│ App shell · Home/Search/Library/Playlist · MiniPlayer        │
│ NowPlaying (Spotify/Apple Music/SoundCloud/M3 Expressive)    │
│ LyricsView · theme · icons · components                      │
└───────────────┬──────────────────────────────────────────────┘
                │ contracts only (ui/contract + models)
┌───────────────▼──────────────────────────────────────────────┐
│ LomaTunes contracts (commonMain, original)                   │
│ YtDlpBackend · UiPlaybackController · Library/Lyrics/Home    │
│ repositories · QueueController · PlaybackController          │
└──────┬──────────────────┬──────────────────┬─────────────────┘
       │                  │                  │
┌──────▼───────┐  ┌───────▼────────┐  ┌──────▼───────────────┐
│ Android      │  │ Windows (JVM)  │  │ iOS                  │
│ Chaquopy     │  │ JNI → C ABI →  │  │ demo shell only;     │
│ Python +     │  │ EmbeddedPython │  │ no backend/player    │
│ Media3       │  │ + PlayerEngine │  │ adapter yet          │
│ ExoPlayer    │  │ (MediaPlayer)  │  │                      │
└──────────────┘  └────────────────┘  └──────────────────────┘
       └──── shared Python `ytdlp` backend (backend/python/) ────┘
```

The UI never sees InnerTube, SimpMusic domain/data types, account
state or view models. Search goes through `YtDlpBackend`
(`ytmusicapi` + `yt-dlp` in Python), playback through
`UiPlaybackController` → `player/PlaybackController` +
`domain/QueueController`, library/lyrics/home through the three
repository interfaces in `ui/contract/UiContracts.kt`.

## Modules

Gradle root `LomaTunesCompose` (`settings.gradle.kts`), three modules
plus host skeletons — the same shape as SimpMusic, reduced:

| Module | Target | Contents |
| --- | --- | --- |
| `:composeApp` | Android library + JVM + iOS frameworks (`iosArm64`, `iosSimulatorArm64`, static `ComposeApp`) | All shared UI/contracts (`commonMain`), Android impls (`androidMain`), Windows impls (`jvmMain`), iOS entry (`iosMain`) |
| `:androidApp` | Android application, `applicationId com.lomatunes.compose.exp`, minSdk 26, target/compileSdk 36, version `0.1.0-exp` | `MainActivity`, manifest (INTERNET + ACCESS_NETWORK_STATE only), placeholder icon/theme. Distinct id so it installs beside production LomaTunes |
| `:desktopApp` | Compose Desktop JVM, main `com.lomatunes.MainKt`, MSI/DMG/DEB packaging config, package `LomaTunesCompose` 0.1.0 | Window host (1280×800) rendering `App()` |
| `iosApp/` | SwiftUI host skeleton (not a Gradle module) | `LomaTunesApp.swift` + build notes; Xcode project still to be created |
| `backend/` | — | Shared Python tree (`backend/python/ytdlp/`), Windows native bridge (`backend/native-windows/`), offline contract tests (`backend/tests/`) |

Versions (`gradle/libs.versions.toml`) are aligned with SimpMusic
`04b39c5f`: Kotlin 2.5.0, Compose Multiplatform / Material 3 1.13.0,
AGP 9.5.3, Gradle wrapper 9.8.1, Coil 3.7.0, MaterialKolor 5.0.1,
kotlinx-coroutines 1.11.0, kotlinx-serialization 2.5.0, Media3 1.11.1.
JVM target 17 everywhere.

## commonMain layers

### UI (`ui/`, `App.kt`) — adapted from SimpMusic

- `App.kt` — shell: desktop sidebar at ≥900dp, bottom navigation
  below, capsule mini player, local tab state machine
  (Home/Search/Library + playlist detail + Now Playing overlay)
  instead of SimpMusic's navigation graph. `App(backend = …,
  playbackController = …, homeRepository = …, libraryRepository = …,
  lyricsRepository = …)` — every parameter has a demo default, which
  is how all current entry points render.
- `ui/screen/Screens.kt` — `HomeScreen`, `SearchScreen` (Músicas/Clipes
  toggle calling `YtDlpBackend.search` when a backend is supplied,
  demo-filter fallback otherwise), `LibraryScreen`, `PlaylistScreen`.
- `ui/screen/NowPlayingScreen.kt` — the four layouts
  (`NowPlayingStyle.SPOTIFY / APPLE_MUSIC / SOUNDCLOUD /
  M3_EXPRESSIVE`) reimplemented compactly over `PlayerUiState`;
  LomaTunes audio↔music-video flip and lyrics entry added; queue as a
  sheet (artwork-pager/queue gestures simplified).
- `ui/screen/MiniPlayer.kt` — capsule above the bottom navigation,
  artwork + title + transport + progress hairline, tap to expand;
  liquid-glass blur replaced by a solid elevated surface.
- `ui/screen/LyricsView.kt` — synced lyrics over the LomaLyricsEngine
  contract (`LyricLine`/`LyricWord`): karaoke fill in LomaTunes green
  `#1DB954` on the same clock as the progress bar, original script
  primary, romanization/translation as secondary lines, provider
  credit ("Fonte: …") preserved. No provider fetching in the UI.
- `ui/component/Components.kt` — `Artwork`/`TrackArtwork` (Coil),
  `TrackRow`, `TrackCard`, `PlaylistCard`, `SectionHeader`, `ChipRow`,
  `ShimmerBox`/`LoadingRows`, `PlayingIndicator`, over
  `LomaTrack`/`LomaPlaylist`.
- `ui/theme/Color.kt`, `Theme.kt` — MaterialKolor seed scheme; seed is
  LomaTunes green instead of SimpMusic blue, active-lyric color green
  instead of yellow; DataStore/settings, wallpaper dynamic color,
  system-bar effects and bundled Poppins removed
  (`FontFamily.Default` for now).
- `ui/icon/` — 31 Material Symbols glyphs + `LomaIcons.kt` (from
  `SimpIcons.kt`), package renamed, logger dependency removed.
- `ui/contract/UiContracts.kt` — `PlayerUiState`,
  `UiPlaybackController`, `LomaPlaylist`, `HomeSection`,
  `LibraryRepository`, `LyricsRepository` (`LyricLine`/`LyricWord`/
  `LyricsResult`), `HomeRepository`, `RepeatMode`, `NowPlayingStyle`.
- `ui/contract/DemoData.kt` — demo/stub implementations
  (`InMemoryUiPlaybackController` produces no audio, sample
  sections/playlists/lyrics). This is what every entry point runs
  today.

### Contracts and domain (original LomaTunes code)

- `models/Models.kt` — wire models normalized from the Python shapes:
  `LomaTrack`, `SearchResult`, `ImportedPlaylist`, `BackendStatus`,
  `StreamSource` (redacted `toString()` — signed URLs/headers never
  log), `MediaFormat`, `StreamInfo`, `CacheCleanupResult`,
  `RomanizationResult`, `LomaBackendException` (Python `code`
  preserved), enums `SearchType`/`MediaKind`/`AudioQuality`/
  `VideoQuality`/`PlaylistProvider`. Unknown Python fields are kept in
  `extra` maps so the contract can evolve without losing data.
- `backend/YtDlpBackend.kt` — the full suspend-function contract over
  `ytdlp.main.request_json` + `romanize_json`, plus `PythonTransport`
  (the platform seam) and `BackendLane` routing
  (PLAYBACK/CATALOG/LYRICS). See `BACKEND_CONTRACT.md`.
- `backend/JsonYtDlpBackend.kt` — platform-neutral JSON
  implementation over a `PythonTransport`; normalizes the three track
  shapes (music search, video search/info, playlist import).
- `player/PlaybackController.kt` — `PlaybackState`/`PlaybackEvent`
  flows, `NativePlayerAdapter` seam, `DefaultPlaybackController` with
  generation-based stale-event rejection (same rule as the RN
  `playerSession.cjs`: position only from the native player, play
  after end re-reports `Ended` instead of restarting).
- `domain/QueueController.kt` — queue identity/order, shuffle order,
  repeat OFF/ALL/ONE, enqueue/remove/clear. Audio↔video flip is a
  `load()` of the same track at the aligned position; the queue is
  untouched by it.

### Platform implementations

- Android (`androidMain`): `ChaquopyYtDlpBackend` (embedded Python, no
  React Native; playback 1 worker superseding, catalog 2, lyrics 1)
  and `Media3PlaybackAdapter` (single ExoPlayer for audio+video,
  per-load headers via `DefaultHttpDataSource`, 250 ms position
  sampling; UI still has to attach `exoPlayer` to a PlayerView/Surface
  for video). **Not wired**: `MainActivity` renders `App()` on demo
  stubs, and the Chaquopy Gradle plugin/Python config is not declared
  yet, so this source set cannot compile as-is.
- Windows (`jvmMain`): `WindowsYtDlpBackend` (JVM → JNI → C ABI →
  existing `EmbeddedPython`, official CPython in-process) and
  `WindowsMediaPlayerAdapter` (JNI to existing `PlayerEngine`, single
  `Windows.Media.Playback.MediaPlayer`, SMTC; video surface stays
  native via MediaPlayerElement/XamlIsland). **Not wired**:
  `desktopApp` `Main.kt` renders `App()` on demo stubs; the native
  bridge in `backend/native-windows/` is a skeleton CMake contract
  reusing the RN Windows sources by path (pch.h/C++/WinRT wiring still
  to connect). Strings cross JNI as UTF-8 byte arrays.
- iOS (`iosMain` + `iosApp/`): `MainViewController()` renders the demo
  shell; no backend/player adapter exists. Framework targets are
  declared unconditionally; linking needs macOS/Xcode.

## Data flow (target wiring)

1. Search: UI → `YtDlpBackend.search(query, type)` → Python
   `search` action (ytmusicapi for Músicas, yt-dlp/YouTube for Clipes)
   → `SearchResult` of `LomaTrack`.
2. Play: UI intent → `UiPlaybackController.play(track, queue)` →
   presenter extracts via `audioStream`/`videoStream` (playback lane),
   `QueueController.setQueue`, `PlaybackController.load(source,
   startPositionMs)` → native adapter. Flip = re-extract opposite
   kind, `load` same track at current position.
3. Lyrics: `LyricsRepository.lyrics(track)` (LomaLyricsEngine rules:
   syllable > word > line > plain, original non-Latin script first,
   never invented syllable timing) + `YtDlpBackend.romanize` on the
   lyrics lane.
4. Library/home: repositories over the offline-first store
   (AsyncStorage/Firebase in the current app; a Compose-side store is
   still to be chosen — see `LICENSE_AND_DECISIONS.md`).

Nothing in this layer logs signed URLs, header values, tokens or
queries; Python strips signed-URL queries from error messages
(`stream._safe_message`).

## What is real vs. stub today

| Area | State |
| --- | --- |
| Visual layer (shell, screens, Now Playing ×4, mini player, lyrics view, theme, icons) | Adapted code present, renders on demo data; **never compiled** (no JDK in authoring env) |
| Search UI → backend contract | Wired in UI code when `App(backend = …)` is supplied; no entry point supplies one yet |
| Python backend tree | Copied from Windows superset into `backend/python/ytdlp/`; contract tests written (`backend/tests/test_contract.py`, 14 tests) |
| Android Chaquopy + Media3 | Adapter code present; Gradle plugin/packaging and entry-point wiring missing |
| Windows JNI + MediaPlayer | Adapter + C ABI/JNI bridge code present; CMake skeleton, DLL not built, entry point not wired |
| Queue / playback state machine | Original common code present; presenter gluing UI contract to it still to write |
| Library / lyrics / home repositories | Interfaces + demo stubs only; no real store/engine port yet |
| iOS | Framework targets + SwiftUI host skeleton; demo shell only |

Honest build/test status: `BUILD_AND_TEST.md`. Feature-by-feature
preservation status: `FEATURE_INVENTORY.md`.
