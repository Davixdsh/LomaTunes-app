# UI mapping — SimpMusic → LomaTunes Compose, file by file

Source: SimpMusic `04b39c5f1021d53e4486c074317e1cb0448a207b`
(https://github.com/maxrave-dev/SimpMusic), GPL-3.0. Every adapted
file below carries this attribution in its header (40 files under
`composeApp/src` reference the pinned commit); `NOTICE.md` at the tree
root is the attribution record, this document is the engineering map.
Paths are relative to `LomaTunes-Compose/` here and to the SimpMusic
repo root there. "Adapted/rewritten" means the visual structure and
behavior were kept but the code was reimplemented over LomaTunes
contracts — it is still derivative work for license purposes
(`LICENSE_AND_DECISIONS.md`).

## Adapted files

| LomaTunes Compose file | SimpMusic source file(s) | How it was adapted |
| --- | --- | --- |
| `composeApp/src/commonMain/kotlin/com/lomatunes/App.kt` | `composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/App.kt`, `ui/component/AppBottomNavigationBar.kt`, `ui/component/DesktopSidebar.kt`, `ui/navigation/graph/AppNavigationGraph.kt` | Shell kept (desktop sidebar ≥900dp, bottom navigation below, capsule mini player); navigation reimplemented as a local state machine over Home/Search/Library + playlist detail + Now Playing overlay; all data from LomaTunes contracts (`App(backend, playbackController, homeRepository, libraryRepository, lyricsRepository)` with demo defaults) |
| `.../ui/screen/Screens.kt` (`HomeScreen`, `SearchScreen`, `LibraryScreen`, `PlaylistScreen`) | `ui/screen/home/HomeScreen.kt`, `ui/screen/other/SearchScreen.kt`, `ui/screen/library/LibraryScreen.kt`, `ui/component/SearchTextField.kt`, `ui/component/GridLibraryPlaylist.kt` | Layouts adapted over `HomeRepository`/`LibraryRepository`; search calls `YtDlpBackend.search` with the LomaTunes Músicas/Clipes toggle (demo-filter fallback when no backend); no InnerTube, account, mood/genre or domain types |
| `.../ui/screen/NowPlayingScreen.kt` | `ui/screen/player/NowPlayingScreen.kt`, `ui/screen/player/content/NowPlayingContentSpotify.kt`, `NowPlayingContentAppleMusic.kt`, `NowPlayingContentSoundCloud.kt`, `NowPlayingContentM3Expressive.kt`, `applemusic/AppleMusicMeshBackdrop.kt`, `soundcloud/SoundCloudWaveform.kt`, `expressive/WavySeekBar.kt`, `expressive/ExpressiveTransportRow.kt` | The four layouts reimplemented compactly over `PlayerUiState`/`UiPlaybackController` instead of view models; artwork-pager/queue gestures simplified to a queue sheet; LomaTunes audio↔music-video flip and LomaLyricsEngine lyrics entry added; no cast/comments/domain types |
| `.../ui/screen/MiniPlayer.kt` | `ui/screen/MiniPlayer.kt` | Capsule above bottom navigation (artwork + title + transport, progress hairline, tap to expand) over `PlayerUiState`; liquid-glass blur replaced by a solid elevated surface (no platform glass yet) |
| `.../ui/screen/LyricsView.kt` | `ui/component/LyricsView.kt`, `ui/component/AppleMusicLyricsLines.kt`, `ui/component/LyricText.kt`, `ui/component/FullscreenLyricsContent.kt` | Rewritten over the LomaTunes lyrics contract (`LyricLine`/`LyricWord` from LomaLyricsEngine); karaoke fill is LomaTunes green on the progress-bar clock; original script primary, romanization/translation secondary; "Fonte:" credit; no provider fetching in UI |
| `.../ui/component/Components.kt` (`Artwork`, `TrackArtwork`, `TrackRow`, `TrackCard`, `PlaylistCard`, `SectionHeader`, `ChipRow`, `ShimmerBox`, `LoadingRows`, `PlayingIndicator`) | `ui/component/AdapterItems.kt`, `FullWidthItems.kt`, `HomeSectionStyles.kt`, `Shimmer.kt`, `ChipGroup.kt`, `PlaybackIndicators.kt`, `BlurredPicture.kt` | Rows/cards/chips/shimmer/playing indicator rewritten over `LomaTrack`/`LomaPlaylist`; Coil artwork; no domain models, view models, navigation or InnerTube types |
| `.../ui/theme/Color.kt` | `ui/theme/Color.kt` | Package renamed; brand seed is LomaTunes green `#1DB954` instead of SimpMusic blue (kept as `simpMusicSeed`); active-lyric color green, not yellow; desktop panel color no longer reads a composition local |
| `.../ui/theme/Theme.kt` (`LomaTheme`) | `ui/theme/Theme.kt`, `ui/theme/Typo.kt` | MaterialKolor seed scheme, neutral light surfaces and type scale kept; settings/DataStore, wallpaper dynamic color, system-bar effects and bundled Poppins removed (plain parameters + `FontFamily.Default`; re-adding Poppins needs its OFL license file) |
| `.../ui/icon/LomaIcons.kt` | `ui/icon/SimpIcons.kt` | Renamed `SimpIcons` → `LomaIcons`; package renamed; logger dependency removed |
| `.../ui/icon/*.kt` (31 glyphs: Album, Check, Close, Download, Favorite, FavoriteBorder, Fullscreen, GraphicEq, History, Home, KeyboardArrowDown, LibraryMusic, Lyrics, MoreVert, Movie, MovieOff, MusicNote, Pause, Person, PlayArrow, PlaylistAdd, QueueMusic, Repeat, RepeatOne, Search, Settings, Shuffle, SkipNext, SkipPrevious, VolumeOff, VolumeUp) | `composeApp/src/commonMain/kotlin/com/maxrave/simpmusic/ui/icon/<same name>.kt` each | Copied 1:1; package `com.maxrave.simpmusic.ui.icon` → `com.lomatunes.ui.icon`, `SimpIcons` → `LomaIcons`, logger removed. Glyphs are Material Symbols Rounded (Google, Apache-2.0) as generated upstream |
| `settings.gradle.kts`, `build.gradle.kts`, `composeApp/build.gradle.kts`, `androidApp/build.gradle.kts`, `desktopApp/build.gradle.kts`, `gradle/libs.versions.toml`, `gradle/wrapper/*`, `iosApp/` shape | Same-named SimpMusic build files | Same module shape (`:composeApp`, `:androidApp`, `:desktopApp` + iOS framework/host) and aligned versions (Kotlin 2.5.0, Compose 1.13.0, AGP 9.5.3, Gradle 9.8.1) so adapted code targets the same APIs; only LomaTunes modules/deps (Media3 added for the Android adapter, Chaquopy still pending); distinct `applicationId com.lomatunes.compose.exp` |

## Original LomaTunes files (no SimpMusic source)

These carry a GPL-3.0 header because they live in this derivative
tree, but the code is LomaTunes' own:

| File | Role |
| --- | --- |
| `composeApp/src/commonMain/kotlin/com/lomatunes/models/Models.kt` | Wire models normalized from Python shapes |
| `.../backend/YtDlpBackend.kt`, `.../backend/JsonYtDlpBackend.kt` | Backend contract + JSON implementation, lanes |
| `.../player/PlaybackController.kt` | Playback state machine, `NativePlayerAdapter` seam |
| `.../domain/QueueController.kt` | Queue/shuffle/repeat |
| `.../ui/contract/UiContracts.kt` | UI-facing contracts (the only seam) |
| `.../ui/contract/DemoData.kt` | Demo/stub implementations |
| `composeApp/src/androidMain/.../backend/ChaquopyYtDlpBackend.kt` | Android embedded-Python transport |
| `composeApp/src/androidMain/.../player/Media3PlaybackAdapter.kt` | Android single-ExoPlayer adapter |
| `composeApp/src/jvmMain/.../backend/WindowsYtDlpBackend.kt` | Windows JNI transport |
| `composeApp/src/jvmMain/.../player/WindowsMediaPlayerAdapter.kt` | Windows MediaPlayer adapter |
| `composeApp/src/iosMain/.../MainViewController.kt` | iOS entry (demo shell) |
| `androidApp/src/main/java/com/lomatunes/compose/exp/MainActivity.kt` | Android entry (demo shell) |
| `desktopApp/src/jvmMain/kotlin/com/lomatunes/Main.kt` | Desktop entry (demo shell) |
| `backend/python/ytdlp/*.py` | LomaTunes Python backend, copied from the Windows tree |
| `backend/native-windows/**` | JNI + C ABI bridge over existing Windows engines |
| `backend/tests/test_contract.py` | Offline Python contract tests |

## Explicitly not taken from SimpMusic

- The `core` submodule (pinned `1670c8cc` upstream; GPL-3.0) and
  everything behind it: InnerTube/`kotlinYtmusicScraper`, `domain` and
  `data` modules, account/login, cast, Last.fm/Discord/Spotify
  services, SponsorBlock/ReturnYouTubeDislike, Spotify Canvas,
  Android Auto, equalizer, SimpMusic's Media3/media-jvm players, view
  models and DI.
- Verified by grep over the tree: `maxrave`/`simpmusic`/`InnerTube`
  occur only in attribution comments and docs, never in code or
  imports. Catalog/extraction remain LomaTunes' Python backend;
  playback/library/lyrics sit behind LomaTunes contracts.

If any of the "not taken" items is imported later, update this table,
`NOTICE.md` and `THIRD_PARTY_NOTICES.md` with the pinned commit and
files before any distribution.
