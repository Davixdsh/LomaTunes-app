# Backend contract — Python `ytdlp` behind `YtDlpBackend`

The Compose experiment reuses the proven local Python backend
unchanged on both platforms; only the host changes. Two entry points,
exactly as in the React Native apps:

- `ytdlp.main.request_json(action, payload_json) -> str`
- `ytdlp.main.romanize_json(payload_json) -> str`

Kotlin side: `composeApp/src/commonMain/kotlin/com/lomatunes/backend/`
(`YtDlpBackend` contract, `JsonYtDlpBackend` JSON implementation over a
platform `PythonTransport`, models in `models/Models.kt`). The shared
Python tree lives in `backend/python/ytdlp/`, copied verbatim from
`LomaTunes-app-for-Windows/python/ytdlp/` (the superset — verified
byte-identical for all 8 modules; `main.py`/`stream.py` differ from the
Android copies as described below, the other six are identical on both
platforms). `backend/README.md` is the backend owner's inventory; this
document is the contract summary for UI/platform work.

## Actions

| Kotlin (`YtDlpBackend`) | Python action | Payload | Result | Lane |
| --- | --- | --- | --- | --- |
| `status()` | `status` | — | version, python_version, platform, yt_dlp_version, dependencies, modules | playback (queued) |
| `search(query, maxResults, type)` | `search` | query, maxResults 1–50, type `music`\|`video` | results/tracks, count, query | catalog (music) / playback (video) |
| `searchSuggestions(query, limit)` | `search_suggestions` | query, limit 1–10 (empty under 2 chars) | suggestions | catalog |
| `importPlaylist(provider, id)` | `import_playlist` | provider `youtube`\|`youtubeMusic`\|`deezer`\|`listenbrainz`, id | name, tracks, artworkUrl, skipped, snapshot | catalog |
| `info(url)` | `info` | url | track metadata | playback |
| `audioFormats(url)` / `videoFormats(url)` | `audio_formats` / `video_formats` | url | formats, count (no URLs) | playback |
| `streamUrl(url, formatId?, kind)` | `stream_url` | url, formatId?, type | signed url + http_headers + format fields | playback |
| `audioStream(url, quality, alternateClient?)` | `audio_stream` | url, quality, alternateClient? (Windows) | signed url + headers | playback |
| `videoStream(url, quality)` | `video_stream` | url, quality | one muxed progressive/HLS source | playback |
| `streamInfo(url)` | `stream_info` | url | title, duration, audio_formats[], video_formats[] (per-format URLs) | playback |
| `audioFile(url, quality, downloadDir)` | `audio_file` | url, quality, downloadDir | local filePath, ext, fromCache, fileSize | playback |
| `videoFile(url, quality, downloadDir, ffmpegDir)` | `video_file` | url, quality, downloadDir, ffmpegDir | merged MP4 filePath | playback |
| `offlineDownload(url, artworkUrl, downloadDir)` | `offline_download` | url, artworkUrl, downloadDir | audio file + artworkPath, offline=true | catalog |
| `cacheCleanup(files)` | `cache_cleanup` | files[] | removed, errors, freedBytes | playback (queued) |
| `romanize(lines, language)` | `romanize_json` (separate fn) | lines, language | language, lines | lyrics |
| `cancelCurrent()` | host-level | — | drops/interrupts playback+lyrics, never catalog | — |
| `rawRequest(action, payload)` | any | JsonObject | JsonObject | per `laneForAction` |

All methods are `suspend`; failures throw `LomaBackendException` with
the Python/native `code` preserved. Nothing logs signed URLs, header
values, tokens or queries; `StreamSource.toString()` is redacted by
construction and Python strips signed-URL queries from messages
(`stream._safe_message`).

## Errors

Python error shape: `{success:false, code, stage, source,
exceptionClass, exceptionMessage, error, message}`. Codes:
`INVALID_QUERY`, `INVALID_URL`, `YTDLP_AUTH_REQUIRED`,
`YTDLP_VIDEO_UNAVAILABLE`, `YTDLP_PROVIDER_BLOCKED`, `YTDLP_TIMEOUT`,
`YTDLP_FORMAT_NOT_FOUND`, `YTDLP_EXTRACTION_ERROR`, `PYTHON_ERROR`,
`NETWORK_ERROR`, `YTDLP_ERROR`, plus `CANCELLED` /
`FFMPEG_UNAVAILABLE` from native layers and `ROMANIZATION_*` /
`INVALID_LYRICS` from romanize. `LomaBackendException.isRetryableExtraction`
marks the codes the player recovery ladder may retry (re-extract /
alternate client); permanent errors must not loop.

## Track/source shapes (normalized by `JsonYtDlpBackend`)

Python returns three track shapes; the Kotlin parser normalizes them
into `LomaTrack` and preserves unknown fields in `extra`:

- Music search: `videoId`, `artists[]`, `album{}`, `thumbnails[]`,
  `duration_seconds` or `"mm:ss"`, `uri`, `sourceName=youtube_music`.
- Video search/info: snake_case channel/uploader/view_count, `url`,
  formatted duration string.
- Playlist import: `id`, `artist`, `artists` as names, `uri`,
  `artworkUrl`, numeric duration.

`StreamSource` carries kind, signed `url` or local `filePath`,
`httpHeaders` (must be sent exactly as returned — the CDN rejects a
generic user agent), mime/ext/container/protocol, format/codec/
resolution fields, `extractionMs`, `extraction_attempts` diagnostics
and `probe_status`. Headers and URLs are secrets for logging purposes.

## Lanes and cancellation

Playback 1 worker / catalog 2 / lyrics 1 on both platforms, so catalog
search can never occupy the worker that starts playback and
romanization never delays either. Android: executors in
`ChaquopyYtDlpBackend`, a new playback request supersedes the previous
one. Windows: native lanes inside `EmbeddedPython`, identical
in-flight jobs deduped and prioritized inside lanes.
`cancelCurrent()` drops/interrupts playback+lyrics only — catalog
searches are never killed by leaving the player. Cancellation is best
effort against a running yt-dlp network call; callers discard stale
results by generation (`PlaybackController` does this for player
events; queue/domain code must do it for extraction results).

## Android vs. Windows Python divergences (why one tree works)

- `main.py` is identical except Windows forwards `alternateClient` to
  `get_audio_stream_url` (player refused the default-client URL → skip
  to alternate clients). The shared contract sends it only when
  requested, so the Windows copy serves Android unchanged.
- `stream.py` Windows is a superset: alternate-client retry
  (`visionos`/`android_vr`, order differs audio vs. video) on
  `YTDLP_AUTH_REQUIRED` / `YTDLP_PROVIDER_BLOCKED` /
  `YTDLP_FORMAT_NOT_FOUND` with `extraction_attempts` diagnostics, and
  a CDN probe (1-byte range GET; non-200/206 →
  `YTDLP_PROVIDER_BLOCKED`) because extraction success ≠ playback
  success (PO-token 403s). On Android the probe adds one small request
  per extraction; gate it behind a host flag if it proves costly on
  mobile networks instead of forking the file.
- `download.py` handles both offline dirs; the Compose hosts pass
  `downloadDir` explicitly on both platforms.

## Known bug carried into the shared tree

`cache.py._safe_file_list` only accepts paths starting with `/`, so
`cache_cleanup` silently removes nothing on Windows (`C:\...` paths are
filtered out before the parent-dir allowlist check). The copied tree
still has this bug (verified in `backend/python/ytdlp/cache.py`).
Fix when wiring: accept `os.path.isabs(item)`, keeping the parent-dir
(`audio_cache`/`video_cache`) and extension allowlists as the safety
rule, and add a contract test with a `C:\...` cache path. This is a
code change outside the docs scope — recorded here and in
`backend/python/README.md`, not applied by this document.

## Dependencies

yt-dlp, ytmusicapi, requests; romanization: pykakasi,
hangul-romanize, pypinyin, Unidecode (missing ones degrade to
`ROMANIZATION_DEPENDENCY_MISSING`). No credentials, cookies or account
state anywhere in the contract. License inventory:
`THIRD_PARTY_NOTICES.md` §5.
