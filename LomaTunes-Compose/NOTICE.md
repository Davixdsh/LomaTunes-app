# NOTICE — third-party attribution

## SimpMusic (GPL-3.0)

The visual layer of this experimental Compose UI is copied/adapted from
**SimpMusic** — https://github.com/maxrave-dev/SimpMusic — at commit
`04b39c5f1021d53e4486c074317e1cb0448a207b`, as authorized for this
experiment. SimpMusic is free software licensed under the **GNU General
Public License v3.0**; the full license text is in [`LICENSE`](LICENSE)
in this directory, and this whole `LomaTunes-Compose/` tree is
distributed under the same license.

What was taken, and how it was changed (each adapted file also carries
this attribution in its header):

| Here | SimpMusic source (commit 04b39c5f) | Changes |
| --- | --- | --- |
| `ui/icon/*.kt` (32 icons) | `composeApp/.../ui/icon/*.kt` | Copied; package renamed `com.maxrave.simpmusic.ui.icon` → `com.lomatunes.ui.icon`, `SimpIcons` → `LomaIcons`, logger dependency removed. Glyphs are Material Symbols Rounded (Google, Apache-2.0) as generated upstream. |
| `ui/theme/Color.kt`, `ui/theme/Theme.kt` | `ui/theme/Color.kt`, `Theme.kt`, `Typo.kt` | Semantic colors, neutral light surfaces, MaterialKolor seed scheme and type scale kept; seed changed to LomaTunes green `#1DB954` (SimpMusic blue kept as `simpMusicSeed`), active-lyric color green instead of yellow; DataStore/settings, wallpaper dynamic color, system-bar effects and bundled Poppins removed. |
| `App.kt` | `App.kt`, `ui/component/AppBottomNavigationBar.kt`, `DesktopSidebar.kt`, `ui/navigation/graph/AppNavigationGraph.kt` | Shell/navigation reimplemented as a local tab state machine (Home/Search/Library + playlist + Now Playing overlay); desktop sidebar vs. bottom navigation kept. |
| `ui/screen/Screens.kt` | `ui/screen/home/HomeScreen.kt`, `other/SearchScreen.kt`, `library/LibraryScreen.kt`, `ui/component/SearchTextField.kt`, `GridLibraryPlaylist.kt` | Layouts adapted over LomaTunes contracts; search uses `YtDlpBackend` with the Músicas/Clipes toggle. |
| `ui/screen/MiniPlayer.kt` | `ui/screen/MiniPlayer.kt` | Capsule mini player over `PlayerUiState`; liquid-glass blur replaced by a solid surface. |
| `ui/screen/NowPlayingScreen.kt` | `ui/screen/player/NowPlayingScreen.kt`, `player/content/NowPlayingContent{Spotify,AppleMusic,SoundCloud,M3Expressive}.kt`, `applemusic/AppleMusicMeshBackdrop.kt`, `soundcloud/SoundCloudWaveform.kt`, `expressive/WavySeekBar.kt`, `ExpressiveTransportRow.kt` | The four layouts reimplemented compactly over `UiPlaybackController`; LomaTunes audio↔video flip added. |
| `ui/screen/LyricsView.kt` | `ui/component/LyricsView.kt`, `AppleMusicLyricsLines.kt`, `LyricText.kt`, `FullscreenLyricsContent.kt` | Synced lyrics over the LomaLyricsEngine contract; karaoke fill green. |
| `ui/component/Components.kt` | `ui/component/AdapterItems.kt`, `FullWidthItems.kt`, `HomeSectionStyles.kt`, `Shimmer.kt`, `ChipGroup.kt`, `PlaybackIndicators.kt`, `BlurredPicture.kt` | Rows/cards/chips/shimmer/playing indicator over `LomaTrack`/`LomaPlaylist`. |
| Gradle structure, versions | `settings.gradle.kts`, `composeApp/`, `androidApp/`, `desktopApp/`, `iosApp/`, `gradle/libs.versions.toml`, wrapper | Same module shape and aligned versions; only `:composeApp`, `:androidApp`, `:desktopApp` (+ iOS framework/host skeleton). Distinct `applicationId` `com.lomatunes.compose.exp`. |

**Not taken:** SimpMusic's `core` submodule and everything behind it —
no InnerTube/`kotlinYtmusicScraper`, no `domain`/`data` modules, no
account/login, cast, Last.fm/Discord/Spotify services, media3/media-jvm
players, view models or DI. Catalog/extraction remain LomaTunes'
Python backend (`ytmusicapi` + `yt-dlp`) behind `YtDlpBackend`, and
playback/library/lyrics sit behind the contracts in
`ui/contract/UiContracts.kt`.

Because this tree contains GPL-3.0 code, distributing it (source or
build) requires complying with GPL-3.0 (source availability, license
and this notice preserved). Davi accepted GPL-3.0 for this
`LomaTunes-Compose/` tree only on 2026-12-17 and authorized publishing
this branch's source; the rest of the LomaTunes repository is not
relicensed. Changes by LomaTunes are described in the table above and
in each adapted file's header.

## Other libraries

Compose Multiplatform / Material 3 (JetBrains/Google, Apache-2.0),
Coil 3 (Apache-2.0), MaterialKolor (MIT), kotlinx-coroutines and
kotlinx-serialization (Apache-2.0) — see `gradle/libs.versions.toml`.
