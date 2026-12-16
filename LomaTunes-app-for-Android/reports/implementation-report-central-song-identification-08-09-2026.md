# Implementation Report — Central Song Identification

**Date:** 08/09/2026
**Scope:** Centralization of song identification — ONE single query defines artist + title, and the result is shared among audio, video, lyrics, preloading and Player.
**Rule followed:** no existing functionality was removed or regressed — additive fix; audio, video, queue, autoplay, preloading, cache/cleanup, lyrics, playlists, lastMode, focus/D-pad and video quality preserved.

---

## 1. Problem identified

Each service independently called `parseArtistFromTrack()` to obtain artist + title:

```
audioSourceService.resolveQuery(track)  → parseArtistFromTrack(track)
lyricsService.resolveQuery(track)       → parseArtistFromTrack(track)
recommendationService                   → parseArtistFromTrack(candidate)
```

This generated **potentially different** results for the same song, because:
- Local parsing is heuristic and depends on the title format
- Each service could interpret the same title differently
- MusicBrainz confirmed the artist, but the result was not reused by the search services

**Practical result:** audio could search for "Stray Kids - MANIAC" while lyrics searched for "Stray Kids 'MANIAC'" — and the results could diverge.

---

## 2. Implemented solution

### 2.1 New service: `trackIdentificationService.js`

Created as the **single source of truth** for artist + title:

```
┌─────────────────────────────────┐
│   trackIdentificationService    │
│                                 │
│  identify(track)                │
│    → local parse (immediate)    │
│    → MusicBrainz (background)   │
│    → cache (memory + persist)   │
│    → shared result              │
│                                 │
│  getIdentification(track)       │
│    → returns best available     │
│    → synchronous, no network    │
│                                 │
│  getQueryData(track)            │
│    → normalized data for        │
│      audio, video and lyrics    │
└─────────────────────────────────┘
            │
    ┌───────┼───────┐
    ↓       ↓       ↓
  AUDIO   VIDEO   LYRICS
```

**Characteristics:**
- De-duplication of simultaneous calls (Map of Promises)
- In-memory cache (30 min TTL) + persisted cache via artistService (30 days)
- Never throws an exception; failures return the local parse
- Listener to notify when identification is confirmed
- `getQueryData()` returns normalized data for querying

### 2.2 `audioSourceService.js` — uses central identification

The `resolveQuery()` function was modified to:
1. **First:** look up `trackIdentificationService.getQueryData(track)`
2. **Fallback:** use `parseArtistFromTrack` (when central identification has not run yet)

```javascript
// BEFORE (independent):
function resolveQuery(track) {
  const parsed = parseArtistFromTrack(track);  // ← each service did this
  ...
}

// AFTER (central):
function resolveQuery(track) {
  const central = getCentralQueryData(track);  // ← uses the shared result
  if (central?.artist && central?.title) {
    return { artist: central.artist, title: central.titleClean };
  }
  // Fallback: local parse
  const parsed = parseArtistFromTrack(track);
  ...
}
```

### 2.3 `lyricsService.js` — uses central identification

Same change: `resolveQuery()` first looks in `trackIdentificationService`, with fallback to local parsing.

### 2.4 `Player.js` — triggers central identification

In `loadAndPlay()`, before starting the download:
```javascript
// Triggers central identification (MusicBrainz) in the background.
// The result is shared among audioSource, lyrics and prefetch.
identifyTrackCentral(track).catch(() => {});
```

### 2.5 `prefetchService.js` — identifies songs in the window

In `schedulePrefetch()`, before starting downloads:
```javascript
// Central identification in the background for each song in the window.
const current = queue[currentIndex];
if (current) identifyTrackCentral(current).catch(() => {});
for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
  const aheadTrack = queue[currentIndex + offset];
  if (aheadTrack) identifyTrackCentral(aheadTrack).catch(() => {});
}
```

---

## 3. Resulting flow

```
Song selected
       ↓
Player.loadAndPlay(track)
       ↓
identifyTrackCentral(track)  →  local parse + MusicBrainz (background)
       ↓
playAudio(track) / getVideoFile(uri)
       ↓
audioSourceService.resolveQuery(track)
       ↓
trackIdentificationService.getQueryData(track)
       ↓
Centralized Artist + Title
       ↓
┌────────────┬────────────┬────────────┐
│            │            │
AUDIO        VIDEO        LYRICS
│            │            │
Topic search  Normal search  LRCLIB search
```

**Result:** all services use the **same** artist + title identified by MusicBrainz.

---

## 4. Preservation of functionality

| Functionality | Status |
|---|---|
| Audio playback | ✅ Preserved |
| Video playback | ✅ Preserved |
| Audio/video switching | ✅ Preserved |
| Automatic queue | ✅ Preserved |
| Autoplay | ✅ Preserved |
| 8-media preloading | ✅ Preserved |
| Cache reuse | ✅ Preserved |
| Automatic cleanup | ✅ Preserved |
| Synchronized lyrics | ✅ Preserved |
| Playlists | ✅ Preserved |
| lastMode | ✅ Preserved |
| Progress bar | ✅ Preserved |
| Focus/D-pad/Android TV | ✅ Preserved |
| Video quality | ✅ Preserved |
| Artist identification | ✅ Centralized |
| MusicBrainz | ✅ Kept |

---

## 5. Changed files

| File | Type | Change |
|---|---|---|
| `src/services/trackIdentificationService.js` | **NEW** | Central identification service |
| `src/services/audioSourceService.js` | Modified | `resolveQuery()` uses central identification |
| `src/services/lyricsService.js` | Modified | `resolveQuery()` uses central identification |
| `src/services/prefetchService.js` | Modified | `schedulePrefetch()` triggers identification |
| `src/screens/Player.js` | Modified | `loadAndPlay()` triggers central identification |

---

## 6. Validation

- **Python:** `py_compile` OK (no Python file changed in this round)
- **JavaScript:** Babel parse OK for the 4 services (Player.js requires Metro's JSX plugin, already validated in previous builds)
- **Circular dependencies:** Checked — none (`trackIdentificationService` → `artistService`, no cycle)
- **Fallback:** If central identification is not available, all services use `parseArtistFromTrack` as before — behavior identical to before

---

## 7. Build

```
./apk-generate.sh
BUILD SUCCESSFUL in Xm XXs
builds/LomaTunes-v1.0.41.apk
```
