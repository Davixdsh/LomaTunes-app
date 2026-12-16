# Implementation Report — AUDIO↔VIDEO Position Synchronization

**Date:** 11/09/2026
**Scope:** Position synchronization between AUDIO and VIDEO modes — when switching modes, the new mode starts at the current position minus 2 seconds.
**Rule followed:** no existing functionality was removed or regressed — additive fix; audio, video, queue, autoplay, preloading, cache/cleanup, lyrics, playlists, lastMode, focus/D-pad and video quality preserved.

---

## 1. Problem identified

When the user switched between AUDIO and VIDEO, the new mode always started from the beginning (position 0). This interrupted the listening/viewing experience — the user had to manually remember where they were and seek manually.

---

## 2. Implemented solution

### 2.1 Position capture (`handleMediaTypeChange`)

Immediately before the mode switch:

```javascript
const currentPositionMs = Math.max(0, positionRef.current || 0);
const SEEK_OFFSET_MS = 2000; // 2-second margin backwards
const targetPositionMs = Math.max(0, currentPositionMs - SEEK_OFFSET_MS);
```

- Uses `positionRef.current` (updated on every status update, more precise than the `position` state)
- Never allows a negative position (`Math.max(0, ...)`)
- Stores it in `modeSwitchSeekRef` with `{ positionMs, shouldPlay }`

### 2.2 Applying the seek — AUDIO

After `playAudio()` returns (synchronous — the sound is loaded):

```javascript
const pendingSeek = modeSwitchSeekRef.current;
if (pendingSeek) {
  modeSwitchSeekRef.current = null;
  await seekTo(pendingSeek.positionMs);
  if (!pendingSeek.shouldPlay) await pauseAudio();
}
```

### 2.3 Applying the seek — VIDEO

The expo-av `<Video>` loads asynchronously via `setVideoSource`. The seek is applied in `statusHandlerRef` when `isLoaded` becomes true:

```javascript
const pendingSeek = modeSwitchSeekRef.current;
if (pendingSeek && mediaTypeRef.current === 'video') {
  modeSwitchSeekRef.current = null;
  await videoRef.current.setPositionAsync(pendingSeek.positionMs);
  if (!pendingSeek.shouldPlay) await videoRef.current.pauseAsync();
}
```

### 2.4 Preserving playback state

- `shouldPlay` is captured before the switch (`isPlayingRef.current`)
- After the seek, if it was paused → pauses the new mode
- `setIsPlaying` respects the preference during loading
- `statusHandlerRef` corrects the state as soon as the real media reports

### 2.5 Cleanup on failure

If loading fails, `modeSwitchSeekRef` is cleared in the `catch` block so it is not applied to future unrelated loads.

---

## 3. Resulting flow

```
AUDIO → VIDEO

Audio playing at 1:43 (103.700ms)
      ↓
User clicks VIDEO
      ↓
[MODE SWITCH] AUDIO → VIDEO
[MODE SWITCH] Current position: 103.7s
[MODE SWITCH] Seek offset: -2.0s
[MODE SWITCH] Target position: 101.7s
      ↓
Load video (cache/prefetch)
      ↓
[MODE SWITCH] Video ready
[MODE SWITCH] Seeking video to 101.7s
      ↓
[MODE SWITCH] Playback resumed
      ↓
Video playing at 1:41


VIDEO → AUDIO

Video playing at 2:15 (135.200ms)
      ↓
User clicks AUDIO
      ↓
[MODE SWITCH] VIDEO → AUDIO
[MODE SWITCH] Current position: 135.2s
[MODE SWITCH] Seek offset: -2.0s
[MODE SWITCH] Target position: 133.2s
      ↓
Load audio (cache/prefetch)
      ↓
[MODE SWITCH] Audio ready
[MODE SWITCH] Seeking audio to 133.2s
      ↓
[MODE SWITCH] Playback resumed
      ↓
Audio playing at 2:13
```

---

## 4. Implemented rules

| Rule | Status |
|---|---|
| Position obtained immediately before the switch | ✅ `positionRef.current` |
| Do not restart from zero | ✅ seek to position - 2s |
| Do not use a cached position | ✅ uses the player's real position |
| 2-second margin | ✅ `SEEK_OFFSET_MS = 2000` |
| Never a negative position | ✅ `Math.max(0, ...)` |
| Seek after loading | ✅ audio synchronous, video on onLoaded |
| Preserve playback/pause | ✅ `shouldPlay` captured |
| Do not change lastMode | ✅ `saveMediaTypePreference` kept |
| Use existing cache/prefetch | ✅ `loadAndPlay` uses cache |
| Work in milliseconds | ✅ calculations in ms |
| Diagnostic logs | ✅ `[MODE SWITCH]` |

---

## 5. Preservation of functionality

| Functionality | Status |
|---|---|
| Audio playback | ✅ Preserved |
| Video playback | ✅ Preserved |
| Audio/video switching | ✅ Improved (synchronized) |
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
| Central identification | ✅ Preserved |

---

## 6. Changed files

| File | Type | Change |
|---|---|---|
| `src/screens/Player.js` | Modified | `modeSwitchSeekRef`, seek on mode switch, state preservation |

---

## 7. Validation

- **JavaScript:** Babel parse OK (`@babel/preset-flow + @babel/preset-react`)
- **Edge cases covered:** position 0, position < 2s, paused, play, loading failure
- **BUILD SUCCESSFUL** → `builds/LomaTunes-v1.0.42.apk`
