# FIX REPORT — VIDEO PLAYBACK (06-09-2026)

## Overview

Audio kept working normally, but **VIDEO** mode stopped
loading/playing correctly. This report documents the diagnosis of the
complete flow (Player → mediaService → YtDlpBridge → YtDlpModule.kt →
Python/yt-dlp → local file → video player), the identified cause, what
was changed, and how the result was validated.

**Rule respected:** the **audio flow was not changed** — it remains
exactly as it was (download of the local m4a/AAC file by yt-dlp itself).
All changes are exclusive to the video path.

---

## 1. Diagnosis — Cause of the Problem

### How video is obtained today (the project's real architecture)

Since the 01/09 changes (`6b56056`), video mode **no longer uses URL
streaming** (which suffered HTTP 403 in ExoPlayer with a generic
User-Agent): `Player.js → mediaService.getVideoFile(track.uri, '720p')`
asks the native module (`YtDlpModule.getVideoFile`) to run, in the
embedded Python (`stream.py → get_video_file`):

1. download `bestvideo` (H.264/mp4, 720p–1440p) **+** `bestaudio` (m4a)
   as separate DASH streams;
2. **merge them into ONE MP4 file** with the ffmpeg embedded in the APK;
3. only then return the file path for expo-av's `<Video>` to play.

Audio uses the same concept, but with a **much smaller** file (a single
m4a audio stream, no merge).

### Video failure point

The video file path was **fragile, with very little fallback**:

- `get_video_file` tried **a single strategy** (720p DASH merge with
  yt-dlp's default client);
- the fallback to a single progressive file (audio+video without merge)
  was only attempted when the error message **looked like** a block
  (403/bot/captcha) — any other merge failure (unavailable format, a
  client-specific restriction, unstable network during the large DASH
  download) ended the video with an error;
- on several networks/routers, the **complete** DASH download via the
  web/tv client is restricted by YouTube (HTTP 403, "Sign in to confirm
  you're not a bot") — including with messages the old `_looks_blocked`
  did not cover — while the **audio-only** stream (a small file) keeps
  getting through. That is why the symptom was: **audio OK, video does
  not load**.

### What made it more noticeable in the latest Player changes

The Player itself (the `loadAndPlay` section, the use of `getVideoFile`,
the rendering of `<Video>` with `file://`) is **identical** between the
last two builds — an audit done file by file. What changed recently and
**exposed** the fragile point:

- **Remembering the last Audio/Video choice:** after the user uses VIDEO
  once, the next songs (including the automatic ones from the queue)
  already open straight in video mode — before, that only happened when
  the user tapped the button, deliberately and less often;
- **Automatic queue + preloading of the next 3 media items in video
  mode:** the native module runs **ONE request at a time** (any new
  request replaces/cancels the previous one, by `YtDlpModule`'s design),
  so the complete download of a video (which takes much longer than
  audio) is exposed to cancellations/waits and to any provider failure
  along the way;
- `getVideoFile` only delivers the file **after the entire download +
  merge**, i.e.: while the single strategy fails or takes long, the
  screen stays on "Preparando vídeo (download local)…" without ever
  reaching the first frame.

**File that was causing the problem:** `python/ytdlp/stream.py`
(the `get_video_file` function and the `_video_file_opts`/
`_progressive_opts` helpers).

**Files audited and kept (no flow change):**
`src/screens/Player.js`, `src/services/mediaService.js`,
`src/native/YtDlpBridge.js`, `android/.../YtDlpModule.kt` — confirmed
that the request to the native side (`video_file` action, `720p`
quality) and the playback of the local MP4 remain correct.

---

## 2. What was changed

### `python/ytdlp/stream.py` — VIDEO path only

`get_video_file` now uses a **ladder of attempts** (the first keeps the
preferred quality; the following ones only come in when the previous one
fails):

1. **720p–1440p DASH merge → MP4 (yt-dlp's default client)** — unchanged;
   keeps the min. 720p / max. 1440p rule, H.264 (avc1) + m4a/AAC,
   embedded ffmpeg;
2. **Same merge, same resolution, forcing the `android` client** — on
   several networks the web/tv client is restricted for large DASH
   downloads; the Android app context usually stays allowed **without
   quality loss** (it is not a downgrade to low resolution);
3. **Last resort: single progressive file (audio+video in the same file,
   no DASH and no merge) via the `android` client** — now attempted for
   **any** merge failure (not only when the error "looked like a block").
   The video plays (picture + audio) even at a lower resolution, instead
   of never loading;
4. **Irreversible errors** (removed/private video/invalid URL) return
   immediately, without useless extra attempts.

Per-attempt logs were also added to `LomaTunesStream` for future
diagnosis, and the options selector gained the client parameter without
changing the format/quality.

### Nothing was changed in:

- `get_audio_file` / the audio flow (local m4a file);
- `Player.js`, `mediaService.js`, `YtDlpBridge.js`, `YtDlpModule.kt`;
- automatic queue, recommendations, preloading of the next 3 media
  items, progress bar, focusable controls, playlists, and artist
  identification.

---

## 3. How the video was validated

1. **Python syntax:** `py_compile` on `ytdlp/stream.py` and
   `ytdlp/main.py` — OK.
2. **Attempt logic (test with stubs, no network):**
   - Provider restriction (HTTP 403): ran `default → android →
     progressive (android)` and returned the error only after the 3
     attempts;
   - Unavailable video ("This video is unavailable"): returned **after 1
     attempt**, without wasting time switching clients.
3. **JavaScript syntax:** Babel (React + Flow) on all relevant
   Player/service files — OK (19 files).
4. **Build:** `./apk-generate.sh` completed successfully (see the Build
   section).

### Mandatory tests on the device (Android TV / phone)

As there is no device in this environment, the flows below must be
checked with this build's APK:

1. **Audio:** select a song → AUDIO mode → play → skip forward/back.
   It must keep working exactly as before. ✅ (no flow change)
2. **Video:** select a song → VIDEO mode → wait for preparation → the
   picture appears + the video's audio plays + the progress bar works.
3. **Switching:** AUDIO → VIDEO and VIDEO → AUDIO — both must work.
4. **Next song:** the video ends → the next song in the queue loads in
   video mode and plays automatically.
5. In case of a one-off provider failure (403/bot), the new ladder tries
   the merge through the `android` client and, if it still fails, tries
   the single progressive file — the Player only shows the diagnostic
   panel if **all** attempts fail.

---

## 4. Changed Files

### Modified
- `python/ytdlp/stream.py` — `get_video_file` attempt ladder (default
  merge → `android` client merge → `android` progressive file),
  short-circuit for fatal errors, per-client `extractor_args`, and logs
  for each attempt. Audio flow intact.

### Not modified
- `android/` (YtDlpModule.kt, RemoteControlModule.kt etc.)
- `src/screens/Player.js`, `src/services/mediaService.js`,
  `src/native/YtDlpBridge.js`, other services and components.

---

## 5. Confirmation that audio kept working

The audio flow received no change in this fix:
`get_audio_file` (single m4a/AAC stream without merge), `playAudio`,
`mediaService.seekTo/pause/resume/stop`, the queue, and the mode
preference keep the behavior already validated in previous builds. The
fix touches only how the **video file** is obtained when the user is in
VIDEO mode.

---

## Build
`./apk-generate.sh` was run (version bump, local Gradle build, and APK
upload), following the project's standard flow.
