# LomaTunes Compose (experimental UI)

Compose Multiplatform experiment for LomaTunes, on the branch
`experiment/compose-simpmusic-ui`. The visual layer (theme, shell,
navigation, Home/Search/Library, mini player, Now Playing in the four
SimpMusic styles — Spotify, Apple Music, SoundCloud, Material 3
Expressive — and synced lyrics) is copied/adapted from **SimpMusic**
(commit `04b39c5f1021d53e4486c074317e1cb0448a207b`) under **GPL-3.0**;
see [`NOTICE.md`](NOTICE.md), [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
and [`LICENSE`](LICENSE). Everything behind the UI is LomaTunes' own:
the Python catalog/extraction backend (`ytmusicapi` + `yt-dlp`), the
queue, the lyrics contract and the platform players. No SimpMusic
`core`/InnerTube/domain code is present in this tree.

> **Status: experimental, not built, no release.** Nothing here
> replaces the production Android (React Native) or Windows apps.
> Davi accepted GPL-3.0 for this `LomaTunes-Compose/` tree only (not
> the rest of the repository) and authorized publishing this branch's
> source; see [`docs/LICENSE_AND_DECISIONS.md`](docs/LICENSE_AND_DECISIONS.md).
> Any binary distribution must likewise comply with GPL-3.0.

## Layout

```
LomaTunes-Compose/
  composeApp/    KMP library: Android + Desktop (JVM) + iOS framework
    src/commonMain/kotlin/com/lomatunes/
      App.kt                 shell (sidebar >=900dp, bottom nav below)
      models/                LomaTrack/StreamSource/... wire models
      backend/               YtDlpBackend contract + JSON implementation
      player/                PlaybackController + NativePlayerAdapter
      domain/                QueueController (queue/shuffle/repeat)
      ui/theme/              seed scheme, semantic colors, typography
      ui/icon/               Material Symbols icons from SimpMusic
      ui/contract/           PlayerUiState, UiPlaybackController,
                             Library/Lyrics/Home repositories, demo stubs
      ui/component/          artwork, rows/cards, chips, shimmer
      ui/screen/             Home/Search/Library/Playlist, MiniPlayer,
                             NowPlaying (4 styles), LyricsView
    src/androidMain/         Chaquopy backend + Media3 player adapter
    src/jvmMain/             Windows JNI backend + MediaPlayer adapter
    src/iosMain/             MainViewController() (demo shell only)
  androidApp/    applicationId com.lomatunes.compose.exp (side-by-side)
  desktopApp/    Compose Desktop window + packaging config
  iosApp/        SwiftUI host skeleton (see iosApp/README.md)
  backend/       shared Python tree, Windows native bridge, contract tests
  docs/          architecture, UI mapping, contracts, build/test, decisions
```

## Contracts (the only seam to LomaTunes)

- `backend/YtDlpBackend` — catalog + extraction over the existing
  Python backend (`search` Músicas/Clipes, suggestions, playlist import,
  streams, downloads, cache cleanup, romanization). The Search screen
  already calls it when an implementation is passed to `App(backend = …)`.
- `ui/contract/UiPlaybackController` — presenter over
  `player/PlaybackController` + `domain/QueueController`: queue,
  position, transport and the audio↔music-video flip.
- `ui/contract/LibraryRepository`, `LyricsRepository`, `HomeRepository`
  — offline-first library, LomaLyricsEngine lyrics (word/syllable
  karaoke, original script first), recommendations.

Until the platform implementations are wired into the entry points,
`App()` runs on the demo stubs in `ui/contract/DemoData.kt` (in-memory
player, sample sections/playlists/lyrics), so every target renders the
full shell standalone — with no audio and no network catalog.

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Layers, modules, data flow, what is real vs. stub |
| [`docs/UI_MAPPING.md`](docs/UI_MAPPING.md) | File-by-file SimpMusic → LomaTunes UI mapping |
| [`docs/BACKEND_CONTRACT.md`](docs/BACKEND_CONTRACT.md) | Python actions, payloads, lanes, errors |
| [`docs/PLATFORM_INTEGRATION.md`](docs/PLATFORM_INTEGRATION.md) | Android/Chaquopy/Media3, Windows/JNI/MediaPlayer, iOS |
| [`docs/BUILD_AND_TEST.md`](docs/BUILD_AND_TEST.md) | Build/run commands and honest test status |
| [`docs/FEATURE_INVENTORY.md`](docs/FEATURE_INVENTORY.md) | LomaTunes features preserved, and their Compose status |
| [`docs/LICENSE_AND_DECISIONS.md`](docs/LICENSE_AND_DECISIONS.md) | GPL-3.0 consequences, open decisions, pending work |

## Building (not yet verified)

Requires JDK 17+ and, for Android, the Android SDK; iOS requires
macOS/Xcode. Versions are aligned with SimpMusic `04b39c5f`
(Kotlin 2.5.0, Compose Multiplatform 1.13.0, AGP 9.5.3, Gradle 9.8.1).

```sh
./gradlew :androidApp:assembleDebug     # Android experiment APK
./gradlew :desktopApp:run               # Desktop window (demo shell)
./gradlew :composeApp:linkDebugFrameworkIosSimulatorArm64  # iOS framework
```

**No build has been run for this tree.** The authoring environment had
no Java (`java: command not found`), so no Gradle/Kotlin compilation,
no APK, no desktop run and no iOS link have been verified; only static
reading/grep checks were done. Known first-build blockers are listed in
[`docs/BUILD_AND_TEST.md`](docs/BUILD_AND_TEST.md) — most importantly the
Chaquopy Gradle plugin/Python configuration is not yet declared, so
`ChaquopyYtDlpBackend.kt` cannot compile as-is, and the Windows native
bridge (`backend/native-windows/`) is a skeleton CMake contract, not a
proven build.

## License

This whole `LomaTunes-Compose/` tree is under the **GNU General Public
License v3.0** ([`LICENSE`](LICENSE)) because it contains code adapted
from SimpMusic and its `core` ecosystem is GPL-3.0 as well. That does
not by itself relicense the rest of the LomaTunes repository, but any
distribution that combines this tree with the rest of LomaTunes must
comply with GPL-3.0 for the combined work. Davi accepted that for this
tree on 2026-12-17. See
[`docs/LICENSE_AND_DECISIONS.md`](docs/LICENSE_AND_DECISIONS.md) and
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

LomaTunes is an independent, unofficial project, not affiliated with
Google, YouTube, Spotify, Apple, SoundCloud or SimpMusic. All product
names are trademarks of their respective owners; the Now Playing style
names describe visual layouts only.
