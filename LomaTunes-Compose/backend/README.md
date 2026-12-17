# LomaTunes Compose — backend & shared contracts

Experiment branch `experiment/compose-simpmusic-ui`. This layer reuses the
proven local Python backend (`ytdlp.main.request_json` / `romanize_json`)
unchanged on both platforms; only the host changes:

- **Android**: Chaquopy embedded Python, called from Kotlin directly
  (no React Native). `composeApp/src/androidMain/.../ChaquopyYtDlpBackend.kt`
- **Windows**: Compose Desktop JVM → JNI → C ABI → existing
  `EmbeddedPython` (official CPython in-process) and `PlayerEngine`
  (single `Windows.Media.Playback.MediaPlayer`, no libmpv).
  `composeApp/src/jvmMain/.../WindowsYtDlpBackend.kt`,
  `backend/native-windows/`

Shared contracts for the UI live in
`composeApp/src/commonMain/kotlin/com/lomatunes/{models,backend,player,domain}`.
Nothing in this layer logs signed URLs, header values, tokens or queries;
`StreamSource.toString()` is redacted by construction.

## Real Python actions (inventoried from both `ytdlp/main.py`)

| Action | Payload | Result | Lane |
|---|---|---|---|
| `status` | — | version, python_version, platform, yt_dlp_version, dependencies, modules | playback (queued) |
| `search` | query, maxResults 1–50, type music\|video | results/tracks, count, query | catalog (music) / playback (video) |
| `search_suggestions` | query, limit 1–10 | suggestions | catalog |
| `import_playlist` | provider youtube\|youtubeMusic\|deezer\|listenbrainz, id | name, tracks, artworkUrl, skipped, snapshot | catalog |
| `info` | url | info (track metadata) | playback |
| `audio_formats` / `video_formats` | url | formats, count (no URLs) | playback |
| `stream_url` | url, formatId?, type | signed url + http_headers + format fields | playback |
| `audio_stream` | url, quality, alternateClient? (Windows) | signed url + headers | playback |
| `video_stream` | url, quality | one muxed progressive/HLS source | playback |
| `stream_info` | url | title, duration, audio_formats[], video_formats[] (per-format URLs) | playback |
| `audio_file` | url, quality, downloadDir | local filePath, ext, fromCache, fileSize | playback |
| `video_file` | url, quality, downloadDir, ffmpegDir | merged MP4 filePath | playback |
| `offline_download` | url, artworkUrl, downloadDir | audio file + artworkPath, offline=true | catalog |
| `cache_cleanup` | files[] | removed, errors, freedBytes | playback (queued) |
| `romanize_json` (separate fn) | lines, language | language, lines | lyrics |

Errors: `{success:false, code, stage, source, exceptionClass,
exceptionMessage, error, message}` with codes `INVALID_QUERY`,
`INVALID_URL`, `YTDLP_AUTH_REQUIRED`, `YTDLP_VIDEO_UNAVAILABLE`,
`YTDLP_PROVIDER_BLOCKED`, `YTDLP_TIMEOUT`, `YTDLP_FORMAT_NOT_FOUND`,
`YTDLP_EXTRACTION_ERROR`, `PYTHON_ERROR`, `NETWORK_ERROR`, `YTDLP_ERROR`
(plus `CANCELLED` / `FFMPEG_UNAVAILABLE` from native layers and
`ROMANIZATION_*` / `INVALID_LYRICS` from romanize). Python strips
signed-URL queries from messages (`stream._safe_message`).

Track shapes differ by source and the Kotlin parser normalizes them:
music search (`videoId`, `artists[]`, `album{}`, `thumbnails[]`,
`duration_seconds` or `"mm:ss"`, `uri`, `sourceName=youtube_music`),
video search/info (snake_case channel/uploader/view_count, `url`,
formatted duration string), playlist import (`id`, `artist`, `artists`
as names, `uri`, `artworkUrl`, numeric duration). Unknown fields are
preserved in `LomaTrack.extra` / `StreamSource.extra`.

## Android vs Windows Python divergences

`main.py` is identical except one line: Windows forwards
`alternateClient` to `get_audio_stream_url` (player refused the
default-client URL → skip straight to alternate clients). Android
ignores it; re-extraction already returns a fresh signed URL there.
The shared contract sends it only when requested, so one Python tree
serves both.

`stream.py` Windows is a superset of Android:

- Alternate-client retry (`visionos`/`android_vr`, order differs for
  audio vs video) on `YTDLP_AUTH_REQUIRED` / `YTDLP_PROVIDER_BLOCKED` /
  `YTDLP_FORMAT_NOT_FOUND`, with `extraction_attempts` diagnostics.
  Android video retries once with the `android` client only for
  missing/below-HD formats; Android audio has no client retry.
- CDN probe: Windows range-GETs 1 byte of the signed URL and treats
  non-200/206 as `YTDLP_PROVIDER_BLOCKED` (`probe_status` in result),
  because extraction success ≠ playback success (PO-token 403s).
  Android discovers that at ExoPlayer load time instead.
- Everything else (format selection, file download/merge, cache
  validation, `_safe_message`, error markers) is the same code.

Known shared bug to fix when the Python tree is unified:
`cache.py._safe_file_list` only accepts paths starting with `/`, so
`cache_cleanup` silently removes nothing on Windows (`C:\...` paths are
filtered out before the parent-dir check). The parent-dir allowlist
(`audio_cache`/`video_cache`) is the real safety rule; the leading-slash
check should accept Windows absolute paths too.

Other modules (`search.py`, `download.py`, `playlists.py`, `cache.py`,
`romanization.py`, `__init__.py`) carry no platform branches in the
Android copies read for this inventory; `download.py` already handles
both offline dirs (Android passes `filesDir/offline`, Windows defaults
to `%LOCALAPPDATA%\LomaTunes\offline`). Verify byte-identity of the
Windows copies when copying (see `backend/python/README.md`).

## Lanes and cancellation

Playback 1 worker / catalog 2 / lyrics 1 on both platforms (Android
executors in `ChaquopyYtDlpBackend`, native lanes inside
`EmbeddedPython`). A new playback request supersedes the previous one
on Android; Windows dedupes identical in-flight jobs and prioritizes
inside lanes. `cancelCurrent()` drops/interrupts playback+lyrics only —
catalog searches are never killed by leaving the player. Cancellation
is best effort against a running yt-dlp network call; callers discard
stale results by generation (`PlaybackController` does this for player
events, queue/domain code must do it for extraction results).

## Player contracts

`PlaybackController` (common) exposes `StateFlow<PlaybackState>` +
`SharedFlow<PlaybackEvent>` (Ended / Failed / MediaButton) over a
`NativePlayerAdapter`:

- Android: `Media3PlaybackAdapter` — one ExoPlayer, per-load headers via
  `DefaultHttpDataSource`, position sampled at 250 ms, UI attaches
  `exoPlayer` to its surface.
- Windows: `WindowsMediaPlayerAdapter` — JNI to existing `PlayerEngine`
  with its exact request/status JSON; video surface stays native
  (MediaPlayerElement/XamlIsland, existing `LomaTunesVideoView` path).

Audio↔video switch = `load()` same track, new source,
`startPositionMs` aligned; queue (`domain/QueueController`) untouched.
Play after end re-reports `Ended` instead of restarting from 0.

## Integration notes for the UI/build owner

- Kotlin targets as created by the UI/build owner: `android` + `jvm`
  (+ iOS frameworks). Platform impls therefore live in `androidMain`
  and `jvmMain`; common contracts compile for iOS too but no iOS
  backend/player adapter exists yet (expect/actual wiring is UI-owned).
- Dependencies: kotlinx-coroutines + kotlinx-serialization-json are
  already in `commonMain`. Still to add on Android: Chaquopy + Media3
  (`media3-exoplayer`, `media3-datasource`). No Compose UI dependency
  in these files.
- Android packaging must include the shared `ytdlp` Python package in
  Chaquopy `srcDirs` plus its pip deps (yt-dlp, ytmusicapi, requests,
  romanization libs) and `assets/ffmpeg/<abi>/ffmpeg` as today.
- Windows packaging: `lomatunes_backend.dll` next to `python312.dll`,
  bundled CPython tree + site-packages, shared `ytdlp` package on
  `sys.path` (first module path), data dir `%LOCALAPPDATA%\LomaTunes`.
- Not built/proven yet: no Java/Gradle or MSVC build was run for this
  layer. Native CMake is a skeleton contract (pch.h/C++/WinRT wiring
  from the RN Windows build still to be connected).
