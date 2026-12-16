# FIXES REPORT 02 — LomaTunes Mobile

**Date:** 20/08/2026
**Branch:** `ytdlp`
**Objective:** eliminate the "Stream Error (500)" at the start of playback, keep processing 100% local (yt-dlp + Chaquopy), preserve diagnostics/scroll/D-pad, and validate with a real build.

> No signed URL, signature, cookie, token, credential, or header value was included in this report.

---

## 1. Problems found (with evidence)

### 1.1 Root cause of the "Stream Error (500)" — remote fallback masking the local failure

**Old flow:** when selecting a song, `Player.js → playAudio → getStreamUrl()`. When local extraction (yt-dlp via Chaquopy) failed for any reason, the service **always** called the external remote endpoint:

```text
https://lavalink-do-bot-discord-crbo.onrender.com/api/stream
```

**Evidence reproduced in this session:**

```text
== health ==        -> HTTP 200
== /api/stream ==   -> HTTP 500  {"error":"stream.body.pipe is not a function"}
```

The remote server is broken (an internal code error, not YouTube's). Therefore, any local failure was turned into an HTTP 500 error from the external server: exactly the "Stream Error (500)" observed by the user, with the real cause (the reason for the local yt-dlp failure) discarded.

**Affected files:** `src/services/mediaService.js`, `src/services/streamService.js`.

### 1.2 Lack of runtime diagnostics (real yt-dlp / Python / Chaquopy version)

There was no way for the user to confirm which yt-dlp version was actually packaged in the APK. The Python `status` action already existed, but the native `isInitialized()` method did not use it.

**Affected files:** `python/ytdlp/main.py`, `android/.../YtDlpModule.kt`, `src/native/YtDlpBridge.js`, `src/screens/Profile.js`.

---

## 2. Changes made

### 2.1 Remote fallback reserved for builds without Chaquopy

`mediaService.getStreamUrl()` and `streamService.getStream()` now return **the local failure as definitive** when the native module exists (`useLocalYtDlp`), with the field `remoteFallback: 'SKIPPED'`. The remote path remains only for builds without the module (Expo Go / non-Android), as explicit compatibility.

Consequence:

- local failure → the **real** error appears (`YTDLP_*`, `PYTHON_ERROR`, etc.) with structured diagnostics;
- the remote error is no longer confused with a local error (the origin was already distinguished by `source=BACKEND`);
- no change to yt-dlp, ExoPlayer, playback, cache, retry, or D-pad.

### 2.2 Safe runtime version diagnostics

- `python/ytdlp/main.py` `get_info()` now includes `yt_dlp_version` (the real version imported at runtime).
- `YtDlpModule.isInitialized()` now runs the `status` action (returns `version`, `python_version`, `dependencies.yt_dlp`), instead of just `sys.version`.
- `YtDlpBridge.getPythonStatus()` normalizes: `available`, `pythonVersion`, `ytDlpVersion`, `ytDlpInstalled`.
- `Profile.js` (“Sobre o LomaTunes”) safely shows:
  - `Processamento: LOCAL` + `yt-dlp <versão> • Python <versão>` when the module exists;
  - `Processamento: NÃO DISPONÍVEL NESTE BUILD` otherwise.

No URL, token, cookie, or credential is exposed.

---

## 3. Verification of the real yt-dlp version

- Chaquopy's `requirements.txt`: `yt-dlp>=2024.1.0` → pip **always resolves the most recent version** when building the APK.
- Direct test with the same resolution criterion (latest pip): **yt-dlp 2026.08.19** installed and validated.
- The Python package's `status` action reported: `yt_dlp_version=2026.08.19`, `python_version=3.12.1` (host); in the APK, Python will be Chaquopy's 3.10.

---

## 4. Testing yt-dlp directly (real extraction)

Reproducing exactly the configuration of `python/ytdlp/stream.py` (`bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio`, `skip_download`, `noplaylist`, `socket_timeout=30`, `retries=3`) on a public URL:

```text
RESULT: success
title: Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)
ext: m4a
format: 140 - audio only (medium)
format_id: 140
acodec: mp4a.40.2  vcodec: none   (AAC)
abr: 129.502
container: m4a_dash
protocol: https
url_domain: https://rr1---sn-*.googlevideo.com/...REDACTED
headers: ['Accept', 'Accept-Language', 'Sec-Fetch-Mode', 'User-Agent']
```

Conclusions:

- Extraction **works** with the approved selector (m4a/DASH AAC, single file, no ffmpeg).
- yt-dlp's headers are `Accept`, `Accept-Language`, `Sec-Fetch-Mode`, `User-Agent`. The existing rule removes `User-Agent`/`Accept-Encoding` (managed by OkHttpDataSource) and preserves the others — compatible with the observed result.
- The extracted URL points to `googlevideo.com` (temporary CDN), with the signed query not recorded (masked in the log).

---

## 5. Tests performed

| Command/action | Result | Status |
|---|---|---|
| Syntax compilation of the 5 Python modules | `OK` in all of them | PASS |
| Babel/JSX parse of Profile, Player, Focusable, mediaService, streamService, YtDlpBridge, FocusManager | `JS_OK` in all of them | PASS |
| Real yt-dlp 2026.08.19 extraction (m4a/140 AAC format, googlevideo domain) | `RESULT: success` | PASS |
| `ytdlp.main.request_json("status", ...)` | `success=True`, `yt_dlp_version=2026.08.19` | PASS |
| `curl` health of the remote server | HTTP 200 | PASS (health) |
| `curl` `/api/stream` of the remote server | HTTP 500 `stream.body.pipe is not a function` | FAIL — external server (evidence of the cause) |
| `./gradlew :app:compileReleaseKotlin --no-daemon` (JDK 17) | Compiled with deprecation warnings; JS bundle generated | PASS |
| `git diff --check` | No errors | PASS |
| `npm run lint` | `eslint` not installed in the project (`node_modules/eslint` missing); replaced by Babel parse — no syntax errors | BLOCKED BY ENVIRONMENT |
| Playback on a device (TV/Android) | No device/emulator in the environment | NOT TESTED |

**Note on lint:** `package.json` declares `"lint": "eslint ."` but the project does not have `eslint` installed; installing it would change `package.json`/`node_modules` without authorization. Syntax validation was done with the Babel already present in the project (a valid parser for all the JS, including JSX).

---

## 6. Final build

Run with the user's script: `./apk-generate.sh`

The script:
1. reads the current version (1.0.28) and bumps it to **1.0.29** (versionCode **31**) in `app.json`, `android/app/build.gradle`, and `Profile.js`;
2. validates `npx expo config`;
3. locates JDK 17–21 and Python 3.10 (portable, if needed);
4. runs `./gradlew :app:assembleRelease`;
5. copies the APK to `builds/LomaTunes-v1.0.29.apk`;
6. uploads it to Google Drive, makes it public, and sends the link by email.

**Result:** `BUILD SUCCESSFUL`; APK generated and made available.

---

## 7. Reuse of the scrolling mode (audit)

The existence of a prior implementation was verified (no second implementation was created):

- `FocusManager.ensureVisible()` automatically scrolls the list to the focused item (`scrollRefs`/`scrollRef` + `scrollOffsetRef`) — works with `ScrollView` and `FlatList`.
- The list screens (`Search.js` with FlatList and refs, `Home.js`, `Library.js`, `Profile.js`, `AuthScreen.js`) register `scrollRef`/`scrollOffsetRef` on all `Focusable`s.
- The main navigator is a Tab Navigator inside a Stack; the tabs stay mounted, so the scroll position is naturally reused when returning from the Player (e.g.: returning to position 850 of the search).
- The Player has the scrollable diagnostics area (implemented in the previous round) with a responsive limited height, ▼/▲ indicator, visible focus, and position reset when a new error opens.
- The D-pad has deduplication in the native bridge (`RemoteControlModule.kt`, ACTION_DOWN/UP + repeatCount) and `RemoteControlProvider` registers a single listener per key; each ↓/+→ produces a single `moveFocus`.

No change was needed in this area in this round.

---

## 8. Remaining problems

1. **Remote `/api/stream` server (external):** still returns HTTP 500 — now irrelevant for builds with Chaquopy (it is no longer queried in case of local failure), but remains as compatibility for Expo Go.
2. **Device validation:** playback, pause, resume, seek, and A→B→A switching could not be tested in this environment (no installed APK/emulator/`adb`).
3. **YouTube block on datacenter IPs:** extraction worked in this session, but the source block (`YTDLP_PROVIDER_BLOCKED`/`YTDLP_AUTH_REQUIRED`) remains correctly classified and shown as such (it does not mask as 500).
4. **lint:** eslint is not installed in the project; `npm i -D eslint` is recommended when desired.

---

## 9. Conclusion

The root cause of the observed "Stream Error (500)" was the **broken external remote fallback (HTTP 500) masking the local yt-dlp failure**. The fix returns the real, diagnosable local failure in builds with Chaquopy and reserves the remote only for builds without the native module. Local extraction was proven at runtime (yt-dlp 2026.08.19 → m4a/AAC 140 → googlevideo), the Kotlin compiles, the JS is valid, and APK 1.0.29 was generated by the user's script.

---

## 10. Update — video (MP4) with audio via embedded ffmpeg — 20/08/2026

### 10.1 Problem found (verified with the real module)

Testing the app's real Python module on public URLs:

```text
AUDIO: get_audio_stream_url(high) -> success=True  format=140 · m4a · mp4a.40.2 (AAC) · abr 129k ✅
VIDEO: get_video_stream_url(360p/720p/1080p) -> success=False · YTDLP_VIDEO_UNAVAILABLE
       "Requested format is not available"
```

**Proven root cause:** the video has **48 formats, 0 progressive (audio+video in a single file)**. YouTube in 2026 delivers only separate DASH (video-only MP4 and audio-only m4a). The old selector required a single file with audio (impossible without muxing), `manifest_url` does not exist in those formats, and expo-av 14.0.7 uses ExoPlayer 2.18.1 **core** (without DASH/HLS and without ffmpeg) — there was no way to play modern video.

### 10.2 Fix (user's choice: add ffmpeg)

New video mode flow:

```text
Player → getVideoFile(track.uri) → YtDlpModule.getVideoFile
  → Python get_video_file(): yt-dlp downloads bestvideo(avc1/MP4) + bestaudio(m4a)
  → merge via embedded ffmpeg → ONE local MP4 file (h264 + AAC)
  → Player plays file://…mp4 (ExoPlayer)
```

- **ffmpeg binaries:** static per ABI (arm64-v8a 17MB, armeabi-v7a 16MB, x86_64 21MB; linked only against the system's libdl/libm/libz) downloaded from `Khang-NT/ffmpeg-binary-android` via `scripts/fetch-ffmpeg-android.sh`, packaged in `android/app/src/main/assets/ffmpeg/<abi>/ffmpeg`.
- **`YtDlpModule.kt`:** `getVideoFile()` extracts the current ABI's binary from assets to `filesDir`, makes it executable, and runs the `video_file` action (with `downloadDir` and `ffmpegDir`). If the binary does not exist, it returns a structured `FFMPEG_UNAVAILABLE`.
- **`stream.py`:** `get_video_file()` uses `bestvideo[ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]/…/best`, limits to 720p, reuses an already-downloaded file (cache), and cleans up old files (>24h).
- **`mediaService.getVideoFile()` and `Player.js`:** video = local download → `file://<path>`; progress indicated by “Preparando vídeo (download local)…”.
- **`apk-generate.sh`:** calls the ffmpeg fetch before Gradle.

### 10.3 Video validation (host)

```text
get_video_file(360p) -> success=True
  → /tmp/vidtest/dQw4w9WgXcQ.mp4 (11.9MB · 3:33) · fromCache=True on the 2nd call
  Stream 0: Video h264 (Main) 640x360 · Stream 1: Audio aac (LC) stereo
```

### 10.4 Build and APK

`./apk-generate.sh` → **1.0.30 (versionCode 32)** · `BUILD SUCCESSFUL` in 1m45s · APK 118MB

```text
assets/ffmpeg/arm64-v8a/ffmpeg  17MB
assets/ffmpeg/armeabi-v7a/ffmpeg 16MB
assets/ffmpeg/x86_64/ffmpeg     21MB
```

Google Drive: https://drive.google.com/file/d/1ZUbtTxccmIN5cHgsoixqkAEALTzXM_F_/view

### 10.5 Remaining problems

- Video download consumes bandwidth/network before playing (local MP4); reused on replays.
- 2018 ffmpeg binary (Khang-NT): enough for muxing h264/aac/mp4; no native AV1 (irrelevant — the selector prefers avc1).
- Device validation (Android TV) pending due to lack of hardware in the environment.
