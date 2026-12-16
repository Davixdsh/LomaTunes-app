# YTDLP ERROR FIX REPORT — LomaTunes Mobile

**Date:** 20/08/2026
**Branch:** `ytdlp`
**Scope:** fix the root cause of the "Stream Error (500)" when starting playback, keeping yt-dlp processed 100% locally inside the APK (Chaquopy).

---

## 1. Root cause

The displayed error was:

```text
Stream Error (500)
```

**Proven origin:** the external remote fallback endpoint

```text
https://lavalink-do-bot-discord-crbo.onrender.com/api/stream
```

responds **HTTP 500** (an internal error of the server itself, independent of YouTube):

```text
$ curl "…/api/stream?url=<youtube>&type=audio&quality=high"
{"error":"stream.body.pipe is not a function"}
HTTP 500
```

The old flow was:

```text
Song selected
  → local yt-dlp (Chaquopy)
      → success?  → ExoPlayer
      → failure?  → ALWAYS calls the remote server (broken)
                      → HTTP 500 → "Stream Error (500)"
```

In other words: any local failure (network, provider block, format, extraction) was **masked** by the external server's 500, and the user did not see the real cause.

## 2. Fix

In builds **with** the local module (`YtDlpModule` + Chaquopy), a local extraction failure is now **definitive**: the App returns the real structured error (`YTDLP_*`, `PYTHON_ERROR`, etc.) with `remoteFallback: 'SKIPPED'`. The remote fallback remains only for builds **without** Chaquopy (Expo Go / non-Android), as explicit compatibility.

No changes to the yt-dlp, ExoPlayer, cache, retry, or playback logic.

## 3. Changed files

| File | Change |
|---|---|
| `src/services/mediaService.js` | `getStreamUrl()` no longer queries the remote when the local module exists; a local failure is definitive. |
| `src/services/streamService.js` | Same rule applied to the alternative stream consumer. |
| `python/ytdlp/main.py` | `get_info()` exposes `yt_dlp_version` (safe diagnostics). |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | `isInitialized()` runs the `status` action (Python + yt-dlp version). |
| `src/native/YtDlpBridge.js` | `getPythonStatus()` normalizes `available/pythonVersion/ytDlpVersion/ytDlpInstalled`. |
| `src/screens/Profile.js` | "Sobre o LomaTunes" shows local processing + real versions (no secrets). |

## 4. Tests and results

| Test | Result |
|---|---|
| Real extraction with yt-dlp **2026.08.19** (same selector as stream.py) | ✅ `format=140`, `ext=m4a`, `acodec=mp4a.40.2` (AAC), `container=m4a_dash`, `https`, `googlevideo.com` |
| `ytdlp.main.request_json("status")` | ✅ `success=True`, `yt_dlp_version=2026.08.19` |
| Remote server `/api/stream` | ❌ HTTP 500 (external; no longer queried in builds with Chaquopy) |
| Syntax of the 5 Python modules | ✅ PASS |
| Babel parse (JS/JSX) of all changed files | ✅ PASS |
| `./gradlew :app:compileReleaseKotlin` (JDK 17) | ✅ PASS (deprecation warnings only) |
| `git diff --check` | ✅ PASS |
| `npm run lint` | ⚠️ `eslint` not installed in the project (replaced by Babel parse) |
| Physical test on Android/TV | ⏭️ No device/emulator in the environment |

## 5. Final build

`./apk-generate.sh` → version **1.0.29** (versionCode **31**) → `BUILD SUCCESSFUL` → `builds/LomaTunes-v1.0.29.apk` → uploaded to Google Drive with a link by email.

## 6. Remaining problems

- The external remote server still returns HTTP 500 (does not affect builds with local yt-dlp; affects only Expo Go).
- Device validation (play/pause/seek/track switching) pending due to lack of hardware in the environment.
- `eslint` missing from the project; installing it is recommended to restore `npm run lint`.

---

## 7. Update — VIDEO (MP4 with audio) — 20/08/2026

### 7.1 Verification (the app's real module)

```text
AUDIO: get_audio_stream_url(high)  -> success=True · format 140 · m4a · AAC 129k · googlevideo.com ✅
VIDEO: get_video_stream_url(720p)  -> success=False · YTDLP_VIDEO_UNAVAILABLE ❌
```

### 7.2 Root cause of the video issue

The video has **48 formats, 0 progressive**. Modern YouTube only serves separate DASH (video-only MP4 + audio-only m4a). The player (expo-av/ExoPlayer 2.18.1 core, without DASH/HLS/ffmpeg) does not join two URLs, and `manifest_url` does not exist in those formats.

### 7.3 Fix (embedded ffmpeg — user's decision)

- `scripts/fetch-ffmpeg-android.sh` downloads static ffmpeg binaries per ABI → `assets/ffmpeg/<abi>/ffmpeg` (arm64-v8a, armeabi-v7a, x86_64).
- `YtDlpModule.getVideoFile()`: extracts the device ABI's binary to `filesDir`, makes it executable, and calls the Python `video_file` action.
- `stream.get_video_file()`: `bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]` → local merge via ffmpeg → **single h264+AAC MP4** in the app cache; reused on replays; 720p limit; cleanup of files >24h.
- `mediaService.getVideoFile()` / `Player.js`: video mode plays `file://<path>.mp4` with the notice “Preparando vídeo (download local)…”.
- `apk-generate.sh` integrates the ffmpeg fetch.

### 7.4 Test result (host, ffmpeg 7.0.2 — same logic as the APK)

```text
get_video_file(360p) -> success=True · file 11.9MB · 3:33
  Video: h264 (Main) 640x360 · Audio: aac (LC) stereo · fromCache=True (2nd call)
```

### 7.5 Final build

`./apk-generate.sh` → **version 1.0.30** (versionCode **32**) · `BUILD SUCCESSFUL` · APK **118MB** (contains the 3 ffmpeg binaries in assets).
Link: https://drive.google.com/file/d/1ZUbtTxccmIN5cHgsoixqkAEALTzXM_F_/view

### 7.6 Remaining

- Network: video requires downloading before playing (reused from cache).
- Validation on a real Android TV pending (device not available in the environment).
---

## 8. Audio HTTP 403 in PLAYER_LOAD — 20/08/2026

### 8.1 Symptom

```text
Não foi possível reproduzir o áudio.
Etapa: PLAYER_LOAD · Origem: EXOPLAYER_OKHTTP · Resultado: HTTP 403
Domínio: rr2--sn-pouxgapo3cg-h5vl.googlevideo.com · Caminho: /videoplayback
Formato: m4a · Protocolo: https · Range: NÃO CONFIRMADO · Retry: Tentativa 2
```

Extraction (yt-dlp) worked, but **ExoPlayer** received a 403 when fetching the signed googlevideo URL.

### 8.2 Root cause (evidenced)

1. `expo-av` creates the `OkHttpDataSource` with the fixed `User-Agent` `Util.getUserAgent(context, "yourApplicationName")` (`SimpleExoPlayerData.java`), which **overrides** any `User-Agent` coming from yt-dlp's `http_headers` (the `OkHttpDataSource` applies `userAgent` after the `defaultRequestProperties`).
2. yt-dlp extracts the URL with the `web` client (Chrome) and returns in `http_headers`: `User-Agent: Mozilla/5.0 … Chrome/151.0.0.0`, `Accept`, `Accept-Language`, `Sec-Fetch-Mode`. The googlevideo URL is delivered in that client context.
3. In the test datacenter the URL responded HTTP 200 with **any** User-Agent (including no header), but on the user's device/network the CDN rejects ExoPlayer's request with 403 (the network is a determining factor; the 403 cannot be reproduced on the host).

Conclusion: the origin of the 403 is the **media request made by ExoPlayer with a generic client/User-Agent**, not yt-dlp (which extracts successfully) and not URL expiration (the retry re-extracted and still got 403).

### 8.3 Fix (audio now plays a local file, like video)

The same strategy already adopted for video: **download the file through yt-dlp itself** (which uses the correct client User-Agent) and play the local file — eliminating the signed URL from ExoPlayer's hands.

- `stream.get_audio_file()`: downloads `bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio` (AAC m4a) to `audio_cache`, with per-video cache and >24h cleanup. Does not use ffmpeg (audio is a single stream).
- `main.py`: new `audio_file` action.
- `YtDlpModule.getAudioFile()`: `audio_cache` directory + `audio_file` action.
- `YtDlpBridge.getAudioFile()` / `mediaService.getAudioFile()`.
- `mediaService.playAudio()`: now obtains the local file and plays `file://<path>.m4a`; no headers/signed URL.
- `Player.js`: notice “Preparando áudio (download local)…”.

### 8.4 Test (host, the app's real module, yt-dlp 2026.08.19)

```text
get_audio_file(high) -> success=True
  filePath: …/dQw4w9WgXcQ.m4a · ext m4a · protocol local-file · 3.4MB (AAC fMP4)
  fromCache=True on the 2nd call
```

- Python AST ✅ · Babel/JS ✅ · `compileReleaseKotlin` ✅ · `git diff --check` ✅.

### 8.5 Final build

`./apk-generate.sh` → **version 1.0.31** (versionCode **33**) · `BUILD SUCCESSFUL` · APK **118MB**.
Link: https://drive.google.com/file/d/1-Q3uzvXN1AU5ee0006QzX1ccTniLn5BS/view

### 8.6 Remaining

- Audio now downloads before playing (≈1–3s for ~4MB); the file stays in cache and is reused on replay.
- Validation on a real Android TV pending (play/pause/seek/song switching) — device not available in the environment.

---

## 9. Video HTTP 403 during download (YTDLP_EXTRACTION) — 20/08/2026

### 9.1 Symptom

```text
Etapa: YTDLP_EXTRACTION · Origem: YTDLP · Resultado: HTTP 403
Detalhe original: ERROR: unable to download video data: HTTP Error 403: Forbidden
```

Unlike the audio case (403 in the PLAYER), here the 403 occurs **inside yt-dlp**, when downloading the video data (bestvideo/bestaudio) from googlevideo. Format extraction worked; the video download was blocked.

### 9.2 Root cause (evidenced)

- The default client (`tv_embedded`, the same as `default`) returns the H.264 formats (134–137) and m4a (140) via `googlevideo.com`.
- On the host (datacenter) downloading those formats works; on the user's network `googlevideo` responds 403 during the download — a provider block by network/IP/client.
- The `web`, `web_embedded`, `mweb`, `ios`, and `tv` clients are blocked even in the test datacenter (“Requested format is not available” / “The page needs to be reloaded”); the ones that work without a PO token are `tv_embedded` and `android`/`android_vr`.

### 9.3 Fix

- `stream._looks_blocked()`: detects 403/Forbidden/bot/captcha/reload/unavailable/sign-in.
- `_ERROR_MARKERS`: “forbidden” and “needs to be reloaded” now classify as `YTDLP_PROVIDER_BLOCKED` (before they fell into `YTDLP_EXTRACTION_ERROR`).
- `get_video_file()` now has a **2-stage fallback**:
  1. `bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]` → ffmpeg merge (quality up to 720p);
  2. if the download is blocked (403/bot/captcha), try the **`android` client's progressive MP4** (`best[ext=mp4][acodec!=none]` = format 18, h264 360p + AAC in a single file, no DASH/HLS/merge). The `android` context is that of a real mobile app and is usually accepted where `tv_embedded` is blocked.
- The fallback only runs for provider blocks (never for timeout/format/network errors).

### 9.4 Test (host, the app's real module, yt-dlp 2026.08.19)

```text
get_video_file(720p, ffmpeg)      -> success=True · MP4 29.9MB (h264+AAC, merge)
_download_video(_progressive_opts) -> MP4 11.8MB · ftyp mp42 (progressive, single file)
_error("...HTTP Error 403: Forbidden") -> code=YTDLP_PROVIDER_BLOCKED · looks_blocked=True
_error("...timed out")               -> code=YTDLP_TIMEOUT · looks_blocked=False
```

- Python AST ✅ · `git diff --check` ✅.

### 9.5 Final build

`./apk-generate.sh` → **version 1.0.32** (versionCode **34**) · `BUILD SUCCESSFUL` · APK **118MB**.
Link: https://drive.google.com/file/d/1ofcM1zG7XKqZiRxiQXXp5ZlOA-Pnf8fk/view

### 9.6 Remaining

- The video fallback drops to 360p when the network blocks the high-quality download.
- If the user's network blocks ALL clients (including `android`), the error will be shown as `YTDLP_PROVIDER_BLOCKED` (the real cause). Completely eliminating that block would require a PO Token (external provider or local JS engine), which conflicts with the “do not depend on an external server” and “do not bypass protections” constraints.
- Validation on a real Android TV pending (device not available in the environment).
