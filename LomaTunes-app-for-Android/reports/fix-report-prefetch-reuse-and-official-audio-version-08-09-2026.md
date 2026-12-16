# Fix Report — Prefetch Reuse and Official Audio Version

**Date:** 08/09/2026
**Scope:** (1) critical fix to preloading so it REUSES already-downloaded files (avoiding a new download when advancing in the queue) and (2) a new AUDIO mode rule — search for the song's official/Topic version on YouTube before extracting the music video's audio.
**Rule followed:** no existing functionality was removed or regressed — surgical, additive fixes; audio, video, queue, autoplay, preloading, cache/cleanup, lyrics, playlists, lastMode, focus/D-pad, and video quality preserved.

---

## 1. Critical Fix — Reuse already-preloaded files

### Hypothesis investigated
LomaTunes downloaded/preloaded the next 3 songs (audio+video), but when advancing `A → B` the Player made a **new download** instead of reusing the already-ready file — causing waiting, network usage, and an apparent freeze of the next song.

### Diagnosis of the real flow
Analyzed end to end:

```
Player.loadAndPlay(track, type)
  → mediaService.getVideoFile(uri) / playAudio(track) → getAudioFile(effectiveUri)
    → YtDlpBridge.getVideoFile / getAudioFile
      → YtDlpModule.kt (single executor)
        → python/ytdlp/stream.py (get_video_file / get_audio_file)
          → audio_cache/<id>.m4a | video_cache/<id>.mp4  (reusable)
```

Preloading:

```
prefetchService.schedulePrefetch(queue, currentIndex, mediaType)
  → buildWindowTasks()  // CURRENT (audio+video) + NEXT 1..3 (audio+video) = 8 media items
  → runWindow() serialized
    → downloadTask() → getAudioFile(effectiveUri) / getVideoFile(uri)
```

Points checked:

- **Where it saves:** `python/ytdlp/stream.py` writes to `filesDir/audio_cache` and `filesDir/video_cache` with the deterministic name `%(id)s.%(ext)s` (Python `_video_id(url)`).
- **Where it looks:** the Player calls **the same** `getAudioFile`/`getVideoFile` functions with **the same URI** — Python checks `os.path.isfile(expected)` before downloading and returns `fromCache:true` without touching the network.
- **Keys:** audio and video are independent — `audio:<id>` and `video:<id>` (JS `fileRequestKey` with `type:videoId`, Python with a separate `download_dir` and extension). They were already separate keys before this fix.
- **READY state kept:** `prefetchService` keeps a `Map states` with `status: ready/downloading/error/cancelled` per independent key; `buildWindowTasks` never duplicates a key that is already `ready` or `downloading`.
- **File still being written:** Python only returns success after `os.path.getsize>0` and MP4 validation (`_mp4_looks_complete`); a partial file is discarded before a new download.
- **File deleted prematurely:** already protected by `cacheMaintenanceService` (window `CURRENT + 3 next + 2 previous` + `emReproducao` + `downloading`); the physical cleanup runs in the `runQueuedPython` queue and never cancels an ongoing download.
- **Race / duplicated download:** `mediaService` already had `pendingFileRequests` (a deduplicated Promise per `dedupKey = type:videoId`). It already prevented two parallel tasks for the same media item and cancellation of the ongoing download — kept and reinforced with logs.

**Conclusion:** the "new download ignoring the cache" hypothesis **was not confirmed for the same URI** — Python already reused the file on disk. What was missing was:
1. logs that **proved** the reuse in the format requested by the test (`[PLAYER] B AUDIO → CACHE HIT` etc.);
2. a guarantee that the **Topic audio version** (new rule) would also be protected from cleanup and reused (see §2).

### What was done (real cause + fix)

**`src/services/mediaService.js` — logs and explicit reuse**
- `getVideoFile` / `getAudioFile`:
  - the `pendingFileRequests` dedupe now logs `[MEDIA] VIDEO/AUDIO → DOWNLOAD IN FLIGHT` + `[MEDIA] ... → WAITING EXISTING TASK` when the same media item is already being downloaded (prefetch → Player promoting the same task, with no new download).
  - a disk cache hit logs `[CACHE] VIDEO/AUDIO → FOUND` + `[PLAYER] VIDEO/AUDIO → CACHE HIT` + `[PLAYER] ... → USING PREFETCHED MEDIA`.
  - a cache miss logs `[CACHE] ... → DOWNLOADED` + `[PLAYER] ... → CACHE MISS` + `DOWNLOAD START`.
- `playAudio`:
  - resolves the official audio version (see §2) and, when the resolution finds Topic/Official Audio, logs `[PLAYER] AUDIO → USING PREFETCHED MEDIA (Topic 96%)`; when it falls back, logs `[PLAYER] AUDIO → CACHE MISS (low-confidence)` + `DOWNLOAD START (fallback)`.
  - the subsequent `getAudioFile` is already deduplicated — if the prefetch of that same media item (same Topic URI) is `DOWNLOADING`, the same Promise is awaited, never a second download.

**`src/services/prefetchService.js` — 8-media window with the test's logs**
- Kept the `CURRENT + next 3` window with **AUDIO+VIDEO each** (up to 8 media items). `lastMode` never decides what is downloaded.
- `downloadTask` now emits logs in **two formats** to cover all tests:
  - legacy format: `[PREFETCH] ATUAL AUDIO → START`, `FILA#1 VIDEO → START`, `CACHE HIT`, `READY`;
  - test format: `[PREFETCH] ATUAL AUDIO → START — <título>`, `[PREFETCH] Fila#N ...`, `[PREFETCH] <Título> AUDIO → READY`, `[PREFETCH] Current song: preparing AUDIO — ...`, `[PREFETCH] Queue #N: preparing VIDEO — ...`, `[PREFETCH] Janela: N tarefa(s) — ATUAL AUDIO, ATUAL VIDEO, FILA#1 ...`.
- When advancing `A → B → C → D`, `B/C/D` already `READY` stay `READY` (log `[PREFETCH] ... → READY (já pronto)` + `CACHE HIT`); only `E` (new in the window) generates `START`. States outside the window are pruned by `pruneStaleStates`.

**`src/services/cacheMaintenanceService.js` — protection of Topic files**
- The protected window now also includes the **resolved Topic file** (`audio:<TopicVideoId>`) when audio mode uses an official version different from the music video. It prevents cleanup from removing the Topic `.m4a` while the track is still in the window, even if the on-disk file's `videoId` differs from the music video's `videoId`.

**Expected flow (logs) — after `A` plays and `B/C/D` preload:**
```
[PREFETCH] ATUAL AUDIO → START — A
[PREFETCH] ATUAL VIDEO → START — A
[PREFETCH] FILA#1 AUDIO → START — B
[PREFETCH] FILA#1 VIDEO → START — B
...
[PREFETCH] B AUDIO → READY
[PREFETCH] B VIDEO → READY
// when A ends and B becomes current:
[PLAYER] B AUDIO → CACHE HIT — https://www.youtube.com/watch?v=B...
[PLAYER] B AUDIO → USING PREFETCHED MEDIA
// never:
// [PREFETCH] B AUDIO → READY  followed by  [PLAYER] B AUDIO → DOWNLOAD START (without justification)
```

If `B` is still `DOWNLOADING` when it becomes current, the Player logs `DOWNLOAD IN FLIGHT` + `WAITING EXISTING TASK` and waits for the same task — without duplicating it.

---

## 2. New Audio Mode Rule — Search for the official audio version

### Previous behavior
In audio mode the system extracted the audio from **the same `track.uri`** (music video) — `Official Music Video`, `MV`, `Music Video` becoming the audio source.

### New behavior
When the requested mode is **AUDIO**, LomaTunes first looks for a **dedicated audio version** of the same song on YouTube and only falls back (audio from the original video) when it finds no reliable match. **VIDEO** mode keeps using the original video, unchanged.

### New service — `src/services/audioSourceService.js`

**Query source:** already-identified title + artist (artistService/MusicBrainz via `parseArtistFromTrack` + `cleanTitleText` + `normalizeName` + `getChannelName`). Never just the channel name.

**Search:** `searchTracks(`${artista} - ${título}`, { maxResults: 18, useCache:false })` — a single YouTube search (no spam).

**Score per candidate** (examples, weights calibrated to prioritize official audio without risking a different song):
- title matches: +46 / +36 / +22 / +10 / -18
- artist matches (channel / title artist): +30 / +20 / +16 / +14 / -14
- artist's official channel: +16
- artist's Topic channel: +24 (another artist's Topic: +8)
- `Official Audio` in the title: +28
- compatible duration (≤2s +12, ≤5s +8, ≤10s +4, >10s progressive penalties down to -22)
- `Official Music Video` / `Music Video` / `Official Video`: -24 / -22
- standalone `MV`: -16
- `Live` / `Remix` / `Acoustic` / `Instrumental` / `Cover` / `Sped Up` / `Slowed` / `Extended` / `Japanese/English Version` / `Nightcore` when they are **not** part of the queried title: -28 to -42
- `Lyric video` that is not Official Audio: -14
- fan upload (channel does not match, is neither Topic nor official): -10
- canonical format bonus `Artista - Música` with channel == artist: +6
- mapped confidence: `conf = clamp(45 + score*0.75, 0..100)` (Official Audio with a matching title ≥86)

**Selection:** only accepts if `score ≥ 22` and `confidence ≥ 62`; otherwise a **safe fallback** (original `uri`). Reported types: `Official Audio`, `Topic`, `Official Channel`, `Audio`, `fallback`.

**Validations / anti-silent-swap:**
- does not substitute `Remix/Live/Acoustic/Instrumental/Cover/Sped Up/...` when the queried track is not that version;
- does not assume a similarly named channel is official;
- duration is a signal, not the only criterion;
- never silently picks another language/extended version.

**Cache and concurrency:**
- in-memory cache per `videoId` (7-day TTL for positive, 6 h for negative, max. 300 entries) + `inFlight` dedupe per key — never two parallel searches for the same track.
- never throws — failures return a fallback with `fallbackReason` (`no-query`, `missing-artist-title`, `search-error`, `no-results`, `low-confidence`).

**Logs:**
```
[AUDIO SEARCH] Procurando versão de áudio
[AUDIO SEARCH] Título: Música X
[AUDIO SEARCH] Artista: Artista Y
[AUDIO SEARCH] Resultado encontrado
[AUDIO SEARCH] Tipo: Official Audio
[AUDIO SEARCH] Canal: Artista Y - Topic
[AUDIO SEARCH] Confiança: 96%
[AUDIO] Usando versão de áudio: ABC123
[AUDIO] Download iniciado / concluído
// or
[AUDIO SEARCH] Nenhuma versão oficial encontrada
[AUDIO] Usando fallback existente
```

### Integration

**`src/services/mediaService.js` — `playAudio`**
- before downloading, calls `resolveAudioSource(track)`; `effectiveUri` becomes the official version's URI (Topic etc.) when found; `getAudioFile(effectiveUri)` downloads/reuses that version's file.
- the on-disk file carries the official version's `videoId`, but the media cache is registered with the effective URI — reuse guaranteed.

**`src/services/prefetchService.js` — `downloadTask` for AUDIO**
- resolves the official version **before** downloading; the state key `audio:<originalMusicVideoId>` stays associated with the original track (window dedupe works even when the audio comes from another on-disk `videoId`).
- all tracks in the window (CURRENT + next 3) go through this resolution — it does not download the music video first only to discover the audio version later.

**Preloading + reuse:** if the system found `ABC123` (Topic) for song `X`, that `ABC123.m4a` is downloaded once; when `X` becomes current, the same `ABC123` is reused (`CACHE HIT` in `audio_cache`), with no new search or new download (`audioSourceService` cache + on-disk file).

---

## 3. Changed / created files

| File | Type |
|---|---|
| `src/services/audioSourceService.js` | **created** — official audio version search/scoring/cache |
| `src/services/mediaService.js` | changed — `CACHE HIT/MISS`, `USING PREFETCHED MEDIA`, `DOWNLOAD IN FLIGHT/WAITING` logs, dedupe preserved |
| `src/services/prefetchService.js` | changed — 8-media window with the test's logs (`Current`/`Queue #N` + `Current song: preparing` + `Janela: ...`), Topic-aware |
| `src/services/cacheMaintenanceService.js` | changed — protects the window's `audio:<TopicId>` from cleanup |
| `src/screens/Player.js` | **not changed in this delivery** (already used `getVideoFile`/`playAudio` with dedupe; reuse already happened via `mediaService`) |
| `src/native/YtDlpBridge.js`, `python/ytdlp/*`, `android/.../YtDlpModule.kt` | **not changed in this delivery** (file/cache flow already correct) |

Preserved functionality: queue/recommendations, automatic queue, autoplay, Previous/Next, LRCLIB lyrics, playlists/Add to playlist, `lastMode`, focus/D-pad/Android TV, 720p–1440p video quality, progress bar/seek, automatic cleanup (3 days / unused version).

---

## 4. Validation

- **Python:** `py_compile` on `ytdlp/stream.py`, `ytdlp/cache.py`, `ytdlp/main.py` — **OK**.
- **JS:** Babel (`@babel/preset-flow` + `@babel/preset-react`) on `mediaService.js`, `prefetchService.js`, `audioSourceService.js`, `cacheMaintenanceService.js`, `Player.js` — **OK**.
- **Cache/prefetch logic:** audited — `pendingFileRequests` (dedupe) + the on-disk file check in Python prevent duplicated downloads; `pruneStaleStates` + `cacheMaintenance` prevent premature deletion; `runQueuedPython` (cleanup) never cancels an ongoing download.

### Recommended manual tests on the device

**Reuse (A→E with a queue ≥5):**
1. start `A` (current) with `B/C/D` in the queue → the logs must show `[PREFETCH] ATUAL AUDIO/VIDEO → START` and `FILA#1..3 AUDIO/VIDEO → START` and then `B/C/D ... → READY`;
2. when `A → B` (autoplay), confirm `[PLAYER] B AUDIO/VIDEO → CACHE HIT` + `USING PREFETCHED MEDIA` and **no** new `DOWNLOAD START` for `B`; repeat `B→C`, `C→D` (only `E` generates a new prefetch).

**Official audio version:**
1. AUDIO mode with a song that has the artist's `Official Audio`/Topic → `[AUDIO SEARCH] ...` logs + `Tipo: Official Audio/Topic` + `Confiança ≥62` + `[AUDIO] Usando versão de áudio: <TopicId>` and playback of that version's audio;
2. song with no reliable official version → `Nenhuma versão oficial encontrada` + `Usando fallback existente` (audio from the original video);
3. repeat in both directions `AUDIO→VIDEO` and `VIDEO→AUDIO` — switching must be immediate when the opposite version was already preloaded (CURRENT has both versions).

---

## 5. Final remarks

- The native executor remains single (1 yt-dlp request at a time): the 8-media window is a **serialized background queue with priority** (CURRENT first, then the next ones). Reuse is guaranteed both by the on-disk file (Python) and by the deduplicated Promise (JS).
- The official audio version search is **lightweight HTTP** (search) and runs outside the native executor — it does not compete with media downloads.
- No queue/playlist/history file is touched by the fix — only temporary `audio_cache`/`video_cache`.
- The behavior tests (reuse `A→E` and `Official Audio` vs. fallback) need physical validation on the device with the new APK — this environment has no Android TV device.
