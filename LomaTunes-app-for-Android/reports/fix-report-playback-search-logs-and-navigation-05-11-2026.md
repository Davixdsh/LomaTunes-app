# Fix Report — Playback, Search, Logs and Navigation (05-11-2026)

Branch: `ytdlp` • Project: LomaTunes Mobile (Expo Prebuild + Android/Kotlin + Chaquopy/Python + yt-dlp + ExoPlayer)

---

## 1. Causes found

| # | Symptom | Real cause |
|---|---------|------------|
| 1 | Inconsistent studio version (sometimes Topic, sometimes music video/cover) | `normalizeName()` removes hyphens (`"Artista - Topic"` → `"artista topic"`), but the Topic channel validation applied the regex `^(.+?)\s*-\s*topic$` **after** normalization. No Topic channel was recognized; the progressive search always fell back to the original video (spending up to 5 searches). |
| 2 | The same song resolved to different versions | `progressiveSearch` accepted **any** YouTube Music candidate without validating channel/artist and returned the first one with score ≥ 80, without evaluating the others. On top of that, 5 attempts with quoted terms (`"Topic" "Provided to YouTube by"`) almost always returned empty → slowness. |
| 3 | Music videos did not work | `streamService.getVideoStream()` called `resolveAudioSource(url, trackMeta)` (a string instead of the track) and passed the returned **object** as if it were a URL to `getStream`. In other words, video mode used the audio resolution and broke extraction. |
| 4 | VIDEO showed a static video/audio | The Player extracted the video stream from `track.uri` — which, coming from YouTube Music, is the Topic video (static cover art). It never searched for the official music video on regular YouTube. |
| 5 | Search with no results / only after leaving and coming back | `search.py` built `https://music.youtube.com/search?q={query}` **without `quote()`**: spaces/`&`/accents broke the search. On screen, results were cleared before the response, and the update that arrived with the screen frozen in the background (`react-native-screens`) was not reapplied when focus returned. |
| 6 | The next song was only prepared when the current one ended | The native module runs ONE request at a time; when a search/track switch canceled a prefetch task, the `CANCELLED` was counted as an error. After 2 errors the prefetch stayed **disabled forever** and there was no retry. |
| 7 | Player queue: focus moved, screen did not follow | `queue.slice(0, 50).map(renderQueueItem)` passed the **array** as the 3rd argument (`scrollProps`). The audio rows were left without `scrollRef`, so `FocusManager.ensureVisible()` had nothing to scroll. |
| 8 | Profile with no lower content / no diagnostics | There was no logs section nor focusable controls below the account button, so there was nothing to scroll with the D-pad. |

---

## 2. Changed files

### New
- `src/services/diagnosticsService.js`

### Modified
- `src/services/audioSourceService.js` — deterministic studio identification + music video resolution.
- `src/services/streamService.js` — audio and video signature/flow fix.
- `src/services/prefetchService.js` — retry, errors, separate video, monotonic timings.
- `src/services/mediaService.js` — reuse of the prefetched URL + yt-dlp/streaming/player logs.
- `src/services/searchService.js` — instrumentation and monotonic timings.
- `src/screens/Player.js` — official music video in video mode, prefetch, queue scrolling, logs.
- `src/screens/Profile.js` — "Diagnóstico e Logs" section + scrolling/focus.
- `src/screens/Search.js` — results reapplied on focus, without clearing the list, unique keys, logs.
- `python/ytdlp/search.py` — YouTube Music query encoded with `quote()`.

No native file (Kotlin/Gradle) needed to be changed: `searchTyped` already exists and Python already receives `type`.

---

## 3. What was done

### 3.1 Audio — consistent studio version
- Topic detection on the channel's **original name** (`"Artista - Topic"`, `"Artista - Topic (1)"`).
- Channel classification: `topic` > `vevo` > `official` > `artist` > `label` > `unknown`, comparing against the **identified artist** (never against the YouTube channel as the source). Tolerates `"StrayKidsVEVO"`, `"The Weeknd"`, accents, and spaces.
- Rejects unrequested variations: live, cover, remix, sped up/slowed/nightcore/8D, karaoke/instrumental, dance practice, reaction etc. If the user searched for that version (e.g.: a title with "Live"), it is allowed.
- Requires artist confirmation **and** title similarity **and** a compatible duration (max. difference 90 s; higher score for ≤ 3 s).
- **Deterministic** selection: evaluates all candidates of the strategy and picks the highest score (tie → first). It no longer returns at the first ≥ 80.
- Strategies reduced from 5 to 3 (`YouTube Music` → `YouTube Topic` → `YouTube oficial`), with early stopping only when it is already the artist's Topic channel with a title ≥ 90% identical.
- Shortcut: if the track already came from the artist's Topic channel, reuse it without a new search.
- Fallback: with no reliable candidate, use the original video's audio (never a cover/performance).

### 3.2 Video — official music video
- New `resolveVideoSource(track)` in `audioSourceService` (without duplicating the architecture):
  - reuses the track **only** if it already is the official music video (official/VEVO channel + "official video" marker);
  - a Topic channel is **never** accepted as a music video;
  - searches regular YouTube (`type: 'video'`), prioritizing official/VEVO channels and music video markers;
  - its own cache (not shared with audio) and a fallback to the track's video.
- `streamService.getVideoStream` now resolves the music video and only then extracts the URL; `getAudioStream` does the same for audio. Both accept a track **or** a URL.
- Player: video mode resolves the music video before extraction, reuses the prefetched URL when valid, invalidates the cache by the URL actually used, and records logs.
- Quality: 720p floor and ~2K ceiling (1440p) — yt-dlp's selector already guaranteed the floor; the Player/prefetch now request `1440p` instead of `720p` (which limited the ceiling).

### 3.3 Diagnostics and Logs
New `diagnosticsService`:
- Categories: `SEARCH`, `IDENTIFICATION`, `YTDLP`, `STREAMING`, `PLAYER`, `PREFETCH`, `UI`.
- Durations with a **monotonic clock** (`performance.now()`, controlled fallback), never `Date.now()`.
- Persistence in AsyncStorage with **rotation** (max. 500 records, discards the oldest) and debounced writing.
- Sanitization: removes tokens/cookies/credentials/signatures and reduces URLs to origin + path (no query).
- API: `logEvent`, `startOperation().success/fail/warn`, `getLogs(filtro)`, `getLogsText`, `clearLogs`, `reloadLogs`, `onDiagnosticsChange`.
- Instrumentation: search (source, cache, count, duration), identification (rejected candidates, accepted channel, score), yt-dlp (local extraction + duration), streaming (URL obtained/failure, cache/prefetch), player (URL delivered, playback start, total, failures and 403), prefetch (window, task, retry, URL ready), and UI (results displayed).

### 3.4 Profile
- **"Diagnóstico e Logs"** section at the end of the page: counter, filters by category, `Atualizar`, `Copiar`, `Limpar` (with confirmation), and expandable details per record.
- All rows and chips are `Focusable` with the page's `scrollRef`/`scrollOffsetRef` → the D-pad scrolls the content.
- Larger `paddingBottom` and a persistent scrollbar.
- `Copiar` uses React Native's Clipboard when available and falls back to native sharing if the build does not expose the API (no new dependency).

### 3.5 Search
- `search.py`: YouTube Music query encoded (`quote`) — fixes searches with spaces/`&`/accents.
- Screen: no longer erases results before the response; the response is kept as the "last result" and **reapplied when focus is regained** (covers the background screen freeze), without remounting the screen and without overwriting new searches (`requestId`).
- Unique `keyExtractor` (`id/uri + índice`) avoids duplicated items not being rendered.
- Search and display times recorded in `UI`/`SEARCH`.

### 3.6 Prefetch
- `schedulePrefetch` called by the Player as soon as the track starts playing.
- Cancellation by another request does **not** count as an error and **reschedules** the window (4 s, up to 3 attempts).
- Real errors only pause the window until the next attempt — they never disable prefetch forever.
- Video prefetched with `resolveVideoSource` (official music video), separate from audio.
- Order: current track's audio (cache hit) → next 3 (audio + video) → current track's video (does not delay the next ones).
- `mediaService.playAudio` reuses the prefetched URL when still valid, avoiding a new extraction.

### 3.7 Player queue
- Fixed the `map` that passed the array as `scrollProps`: the audio rows have `scrollRef` again, and focus scrolls the page.
- Focus (outline) and the currently playing track remain distinct states; no scrolling is triggered without real focus (the second pass only acts if the row is still focused).

---

## 4. Tests performed

| Check | Result |
|-------------|-----------|
| JS/JSX parse (`@babel/parser`) of the 9 changed/new files | OK |
| `python3 -m py_compile search.py main.py stream.py` | OK |
| Isolated `classifyChannel` harness (16 real cases: Topic, Topic (1), glued VEVO, record label, TV show, wrong artist) | OK |
| `evaluateCandidate`/`selectBestCandidate` harness (10 audio candidates) | Exact Topic accepted (110); live/sped up rejected; random channel rejected; wrong artist rejected; incompatible duration rejected; original video rejected; record label accepted only with title+artist+duration |
| Determinism (same candidates in a different order) | Same choice (Topic, score 110) |
| Video mode | Topic rejected (`canal-topic-nao-e-clipe`); VEVO/official accepted; random channel rejected |
| `git diff --check` | No whitespace errors |

### Limitations (not validated)
- **There is no Android device, Expo build, or Chrome in this environment.** It was not possible to run real playback, D-pad, clipboard copying, or measure times on the device.
- The score thresholds were validated with synthetic scenarios; they may need fine-tuning with the real catalog.
- There is no automated test suite in the repository (0 test files detected).

---

## 5. Pending items and next steps
1. Rebuild the APK (the change in `python/ytdlp/search.py` requires a new APK; the JS can go through Metro/dev build).
2. Validate on the device: official music video in video mode, audio↔video switching preserving ~2 s of position, queue and Profile scrolling with the D-pad, copying/clearing the logs.
3. Adjust the identification thresholds if false negatives appear in the real catalog.
4. Optional: migrate "Copiar" to `expo-clipboard` (new dependency not added); today it uses RN's Clipboard with a sharing fallback.

---

## 6. Compatibility
- Expo Prebuild, Android/Kotlin, Chaquopy, Python, yt-dlp, and ExoPlayer preserved.
- No functionality removed; no service duplicated (video resolution reuses the existing identification helpers).
- The native module still runs one request at a time; prefetch now adapts to that instead of giving up.
