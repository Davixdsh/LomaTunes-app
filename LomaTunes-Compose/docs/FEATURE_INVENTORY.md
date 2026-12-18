# Feature inventory — LomaTunes behavior to preserve, Compose status

Inventory of the production LomaTunes behavior (Android React Native +
Windows) that this experiment must preserve, with the honest status of
each item in the Compose tree today. Status key:

- **Contract** — interface/model exists in common code; no real
  implementation wired.
- **UI** — screen/component adapted from SimpMusic exists (demo data).
- **Code** — original implementation present but uncompiled/unwired.
- **Missing** — not present in this tree yet.
- **N/A** — deliberately not taken from SimpMusic / not applicable.

2026-12-17 parity port: LomaLyricsEngine, library/Firebase/recommendations,
video surface, desktop shell/icon/fullscreen/floating miniplayer and solid
#1DB954 were implemented and wired in the Windows host. Real proof is the
CI build plus Davi's manual test; Android/iOS remain stubs.

## Catalog and search

| Feature | Compose status |
| --- | --- |
| Search Músicas (YouTube Music) / Clipes (YouTube) toggle | UI + Contract: `SearchScreen` toggle calls `YtDlpBackend.search(type)` when a backend is supplied; demo-filter fallback otherwise |
| Search suggestions | Contract: `searchSuggestions` (catalog lane); UI wiring pending |
| Track metadata / info, audio & video format catalogues | Contract: `info`, `audioFormats`, `videoFormats`, `streamInfo` |
| Playlist import (YouTube, YouTube Music, Deezer, ListenBrainz) | Contract: `importPlaylist`; no import UI yet |
| Hi-res covers (1080 player / 512 lists, clean 2000 cover via LRC.RED id), cover cache (`@loma_cover_cache_v1`, own clear button, Home prefers cached cover) | Missing: Coil artwork only; no cover-cache policy or LRC.RED cover logic ported |
| Artist pages / artist service | Missing |

## Playback and queue

| Feature | Compose status |
| --- | --- |
| Single native player, audio + music video, aligned flip audio↔videoclipe keeping position and queue | Code: `PlaybackController` + `NativePlayerAdapter`, Media3 (Android) and MediaPlayer (Windows) adapters; presenter + video surface missing |
| Queue follows playlist (never recommendations), shuffle, repeat OFF/ALL/ONE, enqueue/remove | Code: `domain/QueueController`; UI queue sheet in Now Playing |
| Audio-version discovery paired to video (and vice versa), pair cache only (never queue/order), 90–95% search accuracy left alone, no remix/live/cover as studio audio | Missing: pairing/search logic not ported; contract has the stream actions it needs |
| Prefetch next 3 (audio + videoclipe, sequential), extraction retry ladder (normal → re-extract → alternate client, bounded), URL-expiry renewal | Contract: `alternateClient`, error codes, `isRetryableExtraction`; presenter logic missing |
| Position only from native player, generation anti-stale-event, play-after-end re-reports Ended | Code: `DefaultPlaybackController` |
| Background: Windows minimized music continues / video pauses; Android background + notification/media session | Missing on both (no foreground service/session; no window-state handling) |
| Miniplayer: capsule in-app (SimpMusic style) | UI: `MiniPlayer.kt` over demo state |
| Windows floating miniplayer (borderless, always-on-top, hover controls, synced lyrics), SMTC/volume metadata, spinning-cover bar outside player | Missing (SMTC exists inside reused `PlayerEngine`, not exposed to Compose yet) |
| Fullscreen (F11 Windows, video fullscreen), maximized start, title-bar styling | Missing |
| TV/D-pad remote focus (Android), adaptive narrow layouts (lyrics above, cover below, cover cap) | Missing: SimpMusic shell is touch/mouse-first; sidebar/bottom-nav breakpoint only |
| Volume/mute/rate | Contract: player state + adapter methods; UI exposure partial |

## Lyrics (LomaLyricsEngine rules)

| Feature | Compose status |
| --- | --- |
| Provider order LRC.RED > LyricsPlus > Better Lyrics > LRCLIB > LiriQo, syllable > word > line > plain, real timing beats coverage heuristic, never invented syllable timestamps | Contract only: `LyricsRepository` + `LyricLine`/`LyricWord`; engine not ported |
| Original non-Latin script preferred, romanization/translation separate | UI: `LyricsView` renders original primary, romanization/translation secondary; Contract: `romanize` on lyrics lane |
| Green karaoke `#1DB954` per word/syllable on the progress-bar clock, line breaking only between whole words, no truncation | UI: adapted `LyricsView` over demo lyrics; smoothness unproven (no build) |
| "Fonte:" provider credit, clickable/focusable | UI/Contract: `LyricsResult.source`; click/focus behavior pending |
| Lyrics + cover fetch from click/track change, parallel to version discovery, not waiting for extraction; lyrics cache v2 with retries, manual approved lyrics preserved | Missing |
| Lyrics picker / approved choices, preferences modal | Missing |

## Library, playlists, recommendations

| Feature | Compose status |
| --- | --- |
| Playlists offline-first (local store is source of truth, Firebase optional sync never deletes local, guest→account migration), playlist page YouTube-Music style | Contract: `LibraryRepository`/`LomaPlaylist`, UI: Library + Playlist screens on demo data; store/sync missing |
| Favorites, history, downloads lists | Contract: repository flows; demo data only |
| Offline download of playlist/track (audio + cover + lyrics, outside cache) | Contract: `offlineDownload`/`audioFile`/`videoFile`; download manager/UI missing |
| Cache cleanup (lyrics/music/video/cover buttons in Profile), new version clears cache only, never user data | Contract: `cacheCleanup` (with the known Windows-path bug, `BACKEND_CONTRACT.md`); Profile UI missing |
| Recommendations: local offline-first profile, learning from plays/skips/searches/favorites/"Não recomendar"/playlists, 90-day decay, Meu Mix, recording-identity dedupe | Contract: `HomeRepository` sections; engine/profile not ported |
| Auth (Firebase, guest-first, login from Profile), profile/settings screens | Missing: no Auth/Profile/Settings screen in the shell (Home/Search/Library only) |
| Add-to-playlist, music preferences, playlist importer UI | Missing |

## Platform and distribution

| Feature | Compose status |
| --- | --- |
| Android: Chaquopy Python, Media3, side-by-side experiment id | Code: adapters present; Chaquopy Gradle/packaging + wiring missing |
| Windows: embedded CPython in-process, MediaPlayer, JNI/C ABI bridge | Code: adapters + bridge present; CMake skeleton, DLL unbuilt, wiring missing |
| Windows installer (Inno online, delta update, Python deps repo), Android APK by Davi with his key | Missing for this tree; production flows unchanged and must not be reused silently |
| iOS | Skeleton only (framework targets + SwiftUI host, demo shell) |
| Nine-language installer/menus, Portuguese-only app UI today | Missing: UI strings are experiment-local; i18n decision pending |
| Diagnostics, no logging of URLs/headers/tokens/queries | Code: redacted models, Python `_safe_message`; diagnostics UI missing |

## Deliberately not taken from SimpMusic (N/A)

InnerTube/`kotlinYtmusicScraper` and the whole `core` submodule,
account/login to YouTube, cast, Last.fm/Discord/Spotify services,
SponsorBlock, ReturnYouTubeDislike, Spotify Canvas, Android Auto,
equalizer/AutoEq, mood/genre browsing, SimpMusic players/view
models/DI. Adding any of these is a new decision with GPL-3.0
consequences (`LICENSE_AND_DECISIONS.md`), not a porting task.
