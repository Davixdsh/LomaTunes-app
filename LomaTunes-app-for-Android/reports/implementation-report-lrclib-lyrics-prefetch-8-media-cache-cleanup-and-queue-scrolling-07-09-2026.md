# Implementation Report — LRCLIB Lyrics, Audio+Video Prefetch, Cache Cleanup and Queue Scrolling

**Date:** 07/09/2026
**Scope:** (1) synchronization/search of LRCLIB lyrics, (2) definitive preloading of AUDIO + VIDEO for the current song and the next 3, (3) automatic file/cache cleanup (storage savings) and (4) fix to queue focus/scrolling in the Player (audio and video mode).
**Rule followed:** no existing functionality was removed or regressed — additive and surgical changes; audio, video, queue, autoplay, playlists, MusicBrainz, controls, focus and cache keep working.

---

## 1. LRCLIB lyrics — synchronization by REAL position + multi-stage search

### Synchronization (Problem 1 — clip with different scene/edit from the track)
- **Lyrics never have their own clock.** The active line is derived from the **media's real position** (`positionMs` from the Player): `last line whose timestamp <= current position`. Pause freezes it (the position stops), play continues from the real position, seek/going back switch lines immediately (`LyricsView.js` component — kept and audited).
- **No artificial offset** is applied to "fit" different versions; no voice/singing detection was added (as requested).
- **Version difference detection by duration** (new in `lyricsService.js`):
  - The duration reported by LRCLIB is compared with the played media's duration (`tolerance = max(12s, 12%)`).
  - Records with very different durations have their confidence reduced and are only accepted if no better match exists.
  - When the accepted record still diverges, the result carries `durationMismatch: true` and `confidence` — the Player displays the lyrics normally, but never tries to force synchronization of a different version.
- **Song change:** previous lyrics discarded immediately; per-request token (`lyricsReqIdRef`) prevents a late response for song A from replacing song B's lyrics (existing mechanism, preserved).

### Search (Problem 2 — LRCLIB "doesn't find" lyrics that exist)
`queryLrclib` was rewritten for **up to 4 controlled stages** (without spamming the API):
1. `/api/get` with identified artist + title (MusicBrainz/parse — never the channel).
2. `/api/search` with the main query (only this stage sends `duration`).
3. `/api/search` with normalized variations: artist without `feat./ft.`, clean title.
4. Final `/api/search` (main artist + trimmed title).

- **Normalization:** `feat./ft./featuring` differences, `Official Video/MV/Music Video`, spaces/punctuation — preserving markers that distinguish versions (`Live`, `Remix`, `Acoustic`, language, `Instrumental`).
- **Confidence validation** (new): token similarity between what was searched and what returned — `confidence = artist 45% + title 55%`, with a penalty for divergent duration. Below **62** the record is rejected (never displays another similar song's lyrics). Among candidates, the one with **duration closest** to the media (same version) wins, preferring synchronized lyrics.
- **`duration` only restricts the first search** — in the following ones it is omitted so the database does not hide lyrics whose version has a different duration from the media (final validation compares candidate durations).
- **Cache kept** (30 days for a hit, 24 h for absence) and de-duplication of simultaneous calls; search continues **never throwing** and **never blocking playback**.

---

## 2. Definitive preloading — AUDIO + VIDEO (current song + next 3)

### Diagnosis
The prefetch window **could not depend on `lastMode`** and needed to prove (via logs) that the 8 media items are handled. The native executor (Chaquopy/yt-dlp) continues accepting **1 request at a time**, so safe "parallelism" is a **serialized background queue with priority**, which never competes with the current media.

### What was done (`src/services/prefetchService.js`)
- **The CURRENT song now receives BOTH versions** in the window (before only the opposite one):
  - the version being played usually already exists in the yt-dlp cache → the task completes as an **instant CACHE HIT** (no duplicate download);
  - the opposite version is ready for immediate mode switching.
- **Each of the next 3 songs receives audio + video** (the one in the playing mode first, for autoplay; the opposite one next).
- Total: up to **8 prepared media items** (7 prefetch tasks + the media the Player already loaded/is playing).
- **`lastMode` never decides what is downloaded** — only which version autoplay starts. The `mediaType` parameter continues to be passed, but only to order the queue and start automatic playback.
- **Logs that prove the behavior** (requested format):
  - `[PREFETCH] ATUAL AUDIO → START`, `ATUAL VIDEO → START`, `FILA#1 AUDIO → START` … `FILA#3 VIDEO → START`;
  - `CACHE HIT`, `já pronto/sendo preparado`, `pronto`, `erro`, `cancelado`;
  - `[PREFETCH] Janela: N tarefa(s) — …` listing roles and types.
- Preserved rules: key by `type:videoId` (independent audio/video states), no duplicate downloads, storage ceiling, video quality 720p–1440p, total window stop when a task is replaced (previous regression fix) and anti-blocking pause after consecutive provider errors.

---

## 3. Automatic file cleanup and storage savings

### New service — `src/services/cacheMaintenanceService.js`
- **Per-file record** (AsyncStorage): `{ key: "audio|video:<id>", videoId, type, filePath, fileSize, dateDownload, ultimoUso, usado, emReproducao }`.
- **3-day expiration:** a file that was **used** and goes **3 days without new use** → removed.
- **Preloaded and never used version:** becomes a candidate when the track **leaves the window** (current track + next 3 + 2 previous for the Previous button), with 1 h of safety to avoid deleting/re-downloading during fast navigation; with no known window (app opening), removal only occurs after 24 h.
- **Never removes:** file being played (`emReproducao`), file in use by the player (active path), prefetch `ready`/`downloading` file and file inside the current window.
- **Logs** in the requested format: `[CACHE] Verificando arquivos antigos...`, `[CACHE] Arquivo expirado (audio): …`, `[CACHE] Versão não utilizada (video): …`, `[CACHE] Limpeza concluída: N arquivo(s) removidos, X MB liberados.`
- Cleanup reaches **only** `audio_cache`/`video_cache` (temporary download/preload files) — nothing from library/playlists/history.

### Physical deletion without interrupting playback
- **Python (`python/ytdlp/cache.py` — new):** `cleanup_cache()` removes only files whose parent directory is `audio_cache`/`video_cache` and with known media extensions — never arbitrary paths. Dispatch added in `python/ytdlp/main.py` (`action == "cache_cleanup"`).
- **Kotlin (`YtDlpModule.kt`):** new `cleanupCache()` method using **`runQueuedPython`** — runs in the SAME single-executor queue, **without canceling** the ongoing request (unlike `runPython`, which replaces it). An ongoing video download is never interrupted by cleanup.
- **Bridge (`YtDlpBridge.js`):** new `cleanupCacheFiles(files)`.

### Usage recording and integration
- `mediaService.js`: `getAudioFile`/`getVideoFile` **record** each prepared file; `playAudio` marks the file as **used/being played** when starting the sound; unloading releases protection. Exposure of `getActiveMediaFilePath()`.
- `Player.js`: loaded video is marked as used/protected (`markMediaUsed`); when changing song/leaving the Player protection is released. The **cache check runs in the background** after each load, at a periodic interval (10 min) while the Player is open, and **when opening the application** (`App.js`, 15 s after starting, without blocking opening).
- Python: the folder safety net rose from 24 h to **7 days** — the fine policy (3 days without use / unused version outside the window) is now the JS service's, which knows the playback window and real use.

---

## 4. Queue focus and scrolling in the Player (audio and video)

### Problem
In audio mode (and on short screens in video), queue items below the controls received focus even **outside the visible area**, forcing the user to navigate through invisible songs.

### What was done (`src/screens/Player.js` + existing `FocusManager`)
- **Reuse of the existing system** (no second focus system): FocusManager already executes `ensureVisible()` on each focus change (dynamic scroll calculated by the element's real position vs. viewport — never a fixed value) and already handles the "focus reaches the page's first element → content returns to the top" rule.
- **Reinforcement on queue rows:** each `queue-item-N` now re-executes `ensureVisible()` ~60 ms after receiving focus (via `onFocus`), covering the case where layout had not yet been measured at the exact focus instant. It only acts when the row **remains focused** and scrolling is really necessary — no jitter, no jumps and no scrolling when focusing any intermediate element.
- Applies to **audio** (page ScrollView) and **video** (HUD internal ScrollView), in both D-pad directions (↓ and ↑).
- No item is removed from focus (`display:none`/`opacity:0`/`pointerEvents`), and the queue continues with many navigable songs.

---

## 5. Changed/created files

| File | Type |
|---|---|
| `src/services/lyricsService.js` | changed — search in up to 4 stages + confidence + duration/version |
| `src/services/prefetchService.js` | changed — CURRENT + next 3 with AUDIO+VIDEO, window logs |
| `src/services/cacheMaintenanceService.js` | **created** — cache record/expiration/cleanup |
| `src/services/mediaService.js` | changed — file recording, usage marking, active file |
| `src/native/YtDlpBridge.js` | changed — `cleanupCacheFiles()` |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | changed — `cleanupCache()` without canceling ongoing download |
| `python/ytdlp/cache.py` | **created** — safe cache file deletion |
| `python/ytdlp/main.py` | changed — `cache_cleanup` dispatch |
| `python/ytdlp/stream.py` | changed — folder safety net 24 h → 7 days |
| `src/screens/Player.js` | changed — video marking/protection, periodic cleanup, queue row scrolling |
| `App.js` | changed — cache check when starting the app |

Not touched: queue/recommendations (`recommendationService`), playlists, MusicBrainz (`artistService`), search, Home/Search/Library/Profile screens and the audio/video system itself.

---

## 6. Validation

- **Syntax:** Babel (React Native preset) on **all 33 files** in `src/` + `App.js` — **0 failures**; `py_compile` on all Python modules — **OK** (including the new `cache.py`).
- **Similarity/LRC logic:** unit tests (faithful copy of the new functions) — `6/6 PASS`: exact similarity, `ILLIT` vs `ILLIT (아일릿)`, wrong artist rejection (`HYBE LABELS`), title artifacts, LRC timestamps with milliseconds and timestamp dedupe.
- **Concurrency review:** cleanup enters the native executor queue **without canceling** the current request (new `runQueuedPython`); current prefetch and playback keep absolute priority.

### Recommended manual tests on the device (Android TV / phone)
1. **Lyrics:** song with clip/edited version — lyrics follow the real position (never advance on their own); seek/pause/play correct; fast A→B→C switching without wrong lyrics; hard-to-find song now found by alternative searches; similar titles not accepted without confidence.
2. **Prefetch:** with queue A–E, logs should show `ATUAL AUDIO/VIDEO → START` and `FILA#1..3 AUDIO/VIDEO → START` (8 media items) both starting in AUDIO and in VIDEO; autoplay and mode switching use the already-ready version.
3. **Cleanup:** play only the audio of some songs → after they leave the window, the unused video is removed (log `[CACHE] Versão não utilizada`); used files stay up to 3 days without new use; nothing being played/in the window is deleted.
4. **Queue/scrolling:** queue with 10+ songs in audio mode — navigate ↓/↑ and confirm the focused song is always visible, without jumps; repeat in the video HUD.

---

## 7. Final observations

- Prefetch "parallelism" respects the single native executor (1 yt-dlp request at a time): the 8 media items are handled as a **background queue with priority** — the same strategy that eliminated cascading cancellations in previous versions. Lyrics (LRCLIB, pure HTTP) run outside that executor and indeed in parallel.
- File cleanup depends on the native module (Chaquopy), which is what knows and manages `audio_cache`/`video_cache`; the only Kotlin change is **additive** (a new method that does not change the flow of any existing operation).
- Behavior tests (synchronized lyrics in a clip with scenes, 8-media prefetch, cleanup and D-pad over the queue) need physical validation on the device with the new APK — this environment has no Android TV/device.
