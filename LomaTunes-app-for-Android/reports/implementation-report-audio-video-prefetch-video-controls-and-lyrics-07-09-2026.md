# Implementation Report — Audio+Video Prefetch, Video Controls and LRCLIB Lyrics

**Date:** 07/09/2026
**Scope:** LomaTunes Player (mode-independent prefetch, control visibility in video mode and synchronized lyrics integration via LRCLIB)
**Rule followed:** no existing functionality was removed or regressed — changes are additive and fix only the requested points.

---

## 1. AUDIO + VIDEO preloading (current song + next 3)

### Diagnosed problem
`prefetchService.js` built the preload window using **only the last played mode** (`mediaType`): either audio or video, never both. In addition, under several conditions (small queue, consecutive yt-dlp error, window restarted after loading) prefetch ended up preparing only the current song — the next 3 were left unprepared.

### What was done (`src/services/prefetchService.js`)
- **Mode-independent prefetch.** The `mediaType` parameter now means *what is playing now*, not *what will be downloaded*. The built window is:
  - `ATUAL` → the version **opposite** to the one playing (immediate mode switch);
  - `PRÓXIMA 1/2/3` → **audio + video** for each one.
  - Total: up to **7 background preparations** (the 8th media item — the current track version already playing — is loaded by the Player itself).
- **Priority order** (native executor is serial — 1 yt-dlp request at a time):
  1. opposite version of the current song (mode switch);
  2. for each next track: the version in the playing mode first (needed for automatic playback), then the opposite one.
- **Quality preserved:** audio `high`; video `720p` (min. 720p / max. 1440p rule kept in the Python backend — nothing was reduced to speed up prefetch).
- **Anti-duplication:** `type:videoId` key; already ready/being downloaded never starts a second download.
- **Anti-blocking:** after 2 consecutive yt-dlp errors the window pauses; any completed download resets it.
- **Window cleanup:** states of media that left the window (current track + next 3 + 2 previous for the Previous button) are removed from the record, keeping the storage ceiling (512 MB) faithful to what is still useful. Downloading/cancelled states are never deleted.
- **Previous regression preserved:** if a prefetch task is replaced by the Player (cancelled), the window **stops completely** — it never fires the next task that would cancel the current media download.
- **`[PREFETCH]` logs** by role: `ATUAL`, `FILA#1..3`, with type, song and result (already ready / preparing / ready / error / cancelled).

### Integration with the Player (`src/screens/Player.js`)
- The existing `schedulePrefetch({ queue, currentIndex, mediaType })` call was kept (same signature). The Player continues: plays the track → **only then** schedules the background window (`isLoading` blocks prefetch; `cancelPrefetch()` before any load continues protecting the current media).

---

## 2. Synchronized lyrics (LRCLIB)

### New service — `src/services/lyricsService.js`
- Queries **`https://lrclib.net/api/get`** (`artist_name` + `track_name` + `duration` in seconds when known) and, if it does not find usable lyrics, falls back to **`/api/search`** (fuzzy search), preferring a record with synchronized lyrics (within ±2 s of the duration) and then plain lyrics. Always with a `User-Agent` identifying the app (LRCLIB requirement).
- **Uses the identified artist/title** from the current system (MusicBrainz/local parse) — never the YouTube channel. If MusicBrainz confirms another name later, the Player re-queries with the official name.
- **Normalization:** `{ title, artist, synced, duration, lines: [{ time, text }], plainText }`. `synced: false` + `plainText` when the API only returns lyrics without timestamps (never invents timestamps).
- **Local cache** (AsyncStorage, 400 entries): valid results for 30 days; absence of lyrics (negative cache) for 24 h; simultaneous duplicate calls are de-duplicated in memory.
- **Never breaks the Player:** network/API failure returns a safe status (`error`/`unavailable`), without exception.
- **Lyrics prefetch:** `prefetchLyricsForTrack()` is triggered by prefetch for the **next 3 songs** in the queue (light HTTP, outside the native yt-dlp executor).

### New component — `src/components/LyricsView.js`
- **Synchronized** lyrics: calculates the active line from the **Player's real position** (milliseconds), never by an independent timer.
- Current line highlighted (larger, bright); past and future ones discreet.
- **Smooth automatic scrolling** only when the active line changes (never every frame), with measurement retry to center the line.
- **Seek/going back** update the line immediately (real position changes → active line changes → scrolling).
- **Pause freezes** the lyrics (position stops; highlight remains); resuming continues from the real position.
- Plain lyrics (`synced:false`) displayed as scrollable text; loading / unavailable / error states with "Try again".
- Imperative API (`scrollPage`) for the D-pad to scroll the list.

### Player (`src/screens/Player.js`)
- **`LETRAS` button** next to *Add to playlist* (audio and video), focusable by D-pad/OK and touch.
- **Lyrics mode**: opens over the Player, hides controls visually (like the current auto-hide) **without removing the focus system**; the song/video keeps playing.
- **BACK** closes the lyrics (the Player's `requestBack` now handles: playlist window → lyrics mode → leaving the screen). When closing, controls return with focus restored (play/pause).
- **Race protection:** each search has a request number; a late LRCLIB response for a previous song **never** replaces the current song's lyrics. Changing song clears the previous lyrics and loads the new ones.
- Lyrics search starts together with song loading, **without blocking playback start**; if the media is ready before the lyrics, playback starts and lyrics arrive in the background.

---

## 3. Control visibility in VIDEO mode

### Diagnosed problem
In video mode, the HUD (panel over the video) was anchored at the bottom with **free height**: title + progress bar + controls + queue (up to 5 items) stacked. On short screens (phone in landscape, for example) the content was taller than the viewport and the top controls were **outside the visible area** — still focusable by the D-pad, but invisible.

### What was done (`src/screens/Player.js` + `src/components/PlayerControls.js`)
- The video HUD now has **maximum height = screen − margin** (`maxHeight`), and its content is divided:
  - **Flexible area at the top** (shrinks and scrolls internally): "Next songs" (own ScrollView, with scroll refs connected to FocusManager) or the error panel;
  - **Fixed block at the bottom** (always inside the screen): title/artist, progress bar, controls and Add to playlist + LETRAS buttons.
- When the screen is short, the **queue shrinks/scrolls before** the controls leave; when it is very short, the title block is omitted (`screenHeight < 470`).
- `PlayerControls` gained the **`compact`** prop (fewer margins/gaps/slightly smaller buttons) used in the video HUD.
- **Focus and visibility synchronized:** video queue items use their own ScrollView as the target of FocusManager's `ensureVisible`/scroll-to-top — focusing an item outside the visible area brings it inside.
- **No control was removed from focus** (no `display:none`/`opacity:0`): they remain navigable and actionable by D-pad/OK/touch.

---

## 4. Changed/created files

| File | Type |
|---|---|
| `src/services/prefetchService.js` | changed — audio+video window (current + next 3), logs, cleanup |
| `src/services/lyricsService.js` | **created** — LRCLIB integration + cache + normalization |
| `src/components/LyricsView.js` | **created** — synchronized lyrics with auto-scroll and D-pad |
| `src/components/PlayerControls.js` | changed — `compact` prop (video HUD) |
| `src/screens/Player.js` | changed — LETRAS button/mode, video HUD with controlled height, lyrics integration in the track lifecycle |

Not touched: `android/`, `src/native/`, yt-dlp Python files, queue/recommendations, playlists, MusicBrainz, media cache, audio/video.

---

## 5. Validation

- **Syntax:** Babel (React Native preset) on all 31 files in `src/` — **0 failures**.
- **LRC parser:** unit test of the `[mm:ss.xx]` format, multiple timestamps and dedupe — **PASS**.
- **LRCLIB API confirmed live:** `GET /api/get?artist_name=ILLIT&track_name=Magnetic` returned `syncedLyrics`/`plainLyrics` in the expected format (schema used by the service).
- **Prefetch priority/dedupe logic:** reviewed against the native 1-request-at-a-time executor and against the previous regression (window stops when replaced).

### Recommended manual tests on the device (Android TV / phone)
1. **Audio:** play a song → `[PREFETCH] ATUAL: preparando VIDEO` and `FILA#1..3` with audio **and** video in the logs.
2. **Video:** repeat — the current audio + audio/video of the next 3 are prepared even with the mode in VIDEO.
3. Switch AUDIO ↔ VIDEO mid-song: the other version should be ready or quickly available (cache).
4. Let the song end → next starts automatically (the current-mode version already preloaded).
5. Video mode on short/landscape screens: all controls visible inside the viewport; D-pad traverses everything without "disappearing" from the screen.
6. `LETRAS`: open in audio and in video; line follows real time; seek/pause/play synchronize; BACK closes and restores controls.
7. Dynamic queue continues without duplicates and without freezing (previous behavior preserved).

---

## 6. Final observation

Points 4, 5 and 7 of "preload in parallel when possible" respect a real limitation of the current architecture: the native yt-dlp module (Chaquopy) executes **one** request at a time and **replaces** the previous request. Therefore, "parallelism" among the 8 media items is done as a **serialized background queue with correct priority** (never competing with the current media), which is the safe parallelism the executor allows — the same approach already used in previous fixes to eliminate cascading cancellations. Lyrics (LRCLIB, pure HTTP) do not go through the executor and indeed run in parallel.
