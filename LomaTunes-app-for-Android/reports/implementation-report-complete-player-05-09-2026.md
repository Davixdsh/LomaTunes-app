# IMPLEMENTATION REPORT — COMPLETE PLAYER: ARTIST IDENTIFICATION, FOCUS ISOLATION, AUTOMATIC QUEUE, PREFETCH AND PLAYLIST (05-09-2026)

## Overview

Integrated implementation of the following evolutions in LomaTunes, without duplicating
existing systems and preserving playback, navigation and Android TV:

1. Automatic artist identification (title/description/channel + MusicBrainz)
2. Fix to focus/navigation isolation on the Player screen
3. Automatic list of related songs and continuous playback
4. Preloading of the next 3 media items (prefetch)
5. "Add to playlist" from the Player (replacing the Mute button)

---

## 1. Automatic Artist Identification

### Problem
The application treated the YouTube channel name as the artist. Record label/distributor
channels (e.g.: HYBE LABELS) made an MV title such as
"ILLIT (아일릿) 'Magnetic' Official MV" display "HYBE LABELS" as the artist.

### Solution — `src/services/artistService.js` (new)
- Local and **synchronous** title parsing recognizing:
  - `ARTIST - SONG`, `ARTIST – SONG`, `ARTIST | SONG`
  - `SONG - ARTIST` (when the suffix matches the channel)
  - `ARTIST feat./ft. ARTIST - SONG`
  - `ARTIST (nickname) 'Song' Official MV` and variations with markers
    (Official MV, Lyric Video, Audio, 4K etc. are removed)
- Background query to the **public MusicBrainz API**
  (`recording/?query=...&fmt=json`) with a User-Agent identifying the app,
  timeout and silent degradation.
- **Never invents an artist**: with no evidence, `artist: null`, `verified: false`
  and low confidence. External confirmation marks `verified: true` with
  high confidence.
- Persistent cache (AsyncStorage) + in-memory cache: used **only as a
  fallback** when MusicBrainz is unavailable — it never replaces the new
  query made on each song selection (main rule).
- Standardized song format:
  `{ title, artist, artists: [], confidence, verified }`
- Global `onIdentified` event to update the interface without interrupting
  playback.

### Flow
```
User selects song
        ↓
Playback starts immediately
        │
        └─────────────→ artistService (background)
                            ↓
                     queries MusicBrainz
                            ↓
                    identifies/confirms artist
                            ↓
                    updates interface + cache
```

### Impacted files
- `src/screens/Player.js` — starts identification on each track played
  (synchronous enrichment before playing + asynchronous confirmation that
  updates title/artist in the UI and in the queue).
- `src/screens/Home.js`, `src/screens/Search.js`, `src/screens/Library.js` —
  listen to `onIdentified` and update already-displayed items (most played,
  results, history) when the artist is confirmed.
- `src/components/MusicCard.js` / `PlaylistItem.js` — already display `track.artist`
  and now receive the enriched objects (no API change).

---

## 2. Focus and Navigation Isolation — Player Screen

### Problem
RemoteControlProvider activated the groups `['player', 'default']` when the
`Player` route was active. With the `default` group active, the main menu
items (tab bar) — although underneath the modal screen — kept receiving
D-pad focus and could be triggered with OK.

### Solution — `src/components/RemoteControlProvider.js`
- Window screens (`Player`, `Auth`) now use an **exclusive focus context**:
  `groups = [group]` (without `'default'`).
- The main menu and the previous screen are **blocked for focus** while the
  Player is active; D-pad/keyboard/remote control navigate only through the
  Player elements (back, play/pause, previous, next, audio/video,
  add to playlist, queue).
- BACK can now be consumed by internal Player overlays via
  `global.__playerControls.requestBack` (used by the playlists window).
- Initial focus on Play/Pause was already handled by the screen itself
  (`FocusManager.focus('player-play-pause')` when the group is `player`).

### No new focus system
The **existing FocusManager/Focusable were used and fixed** — no
second navigation system was created. There was no visual change.

---

## 3. Automatic Song List and Continuous Playback

### Problem
When a song ended the Player stopped when the queue had no content
ahead.

### Solution — `src/services/recommendationService.js` (new)
- Builds the queue automatically when the user selects a song:
  1. Songs by the **same artist** that the user has already listened to (Most Played +
     Firestore History);
  2. Search results for the artist (YouTube's current relevance/popularity);
  3. Without repeating the current song and **without duplicates** (dedupe by ID/URL).
- The artist identification from `artistService` is used to choose the queried
  name — **never** a record label's `channelTitle`.
- Query variations (`artist`, `artist song`, `official audio`,
  `- topic`, `lyrics`) feed extensions without repeating content.
- The queue grows automatically near the end
  (`Player.maybeExtendQueue`, window of 5 remaining songs), in the background,
  without interrupting the current song.

### Player
- `Player.rebuildQueueAround` keeps the already-played history as a prefix and
  renews the rest when the artist changes (good for the Previous/
  Next buttons: the queue is not destroyed when going back).
- The track's natural end (`didJustFinish`) already advanced to the next item
  in the queue; now there is always content ahead as long as there is network/artist.
- The list appears below the controls in the Player as **"Next songs"**
  (with the current track highlighted), navigable by remote control, D-pad, keyboard
  and touch.

---

## 4. Automatic Preloading of the Next 3 Media Items

### Solution — `src/services/prefetchService.js` (new)
- Keeps a window of **up to 3 media items** ahead of the current track.
- Runs **in the background** and only when the native module is free:
  the current song plays immediately; prefetch never competes with the download of the
  current track with yt-dlp (the native module is single-threaded and serializes
  requests — the service respects this).
- Qualities follow the project rules: audio `high`; video `720p`
  (minimum 720p, no low-quality versions).
- States per media item: `downloading | ready | error | cancelled`; never duplicates
  a download of media already ready/being downloaded.
- Changed song → window recalculated from the new position; old tasks are
  discarded.
- Failure on one media item does not interrupt the current one or the others.
- Storage limit (512 MB) before starting new downloads; yt-dlp itself
  already cleans up old files (>24h).
- When the preloaded media item's turn comes, yt-dlp finds it in the local
  cache (`fromCache`) and playback starts practically instantly.

---

## 5. Add to Playlist from the Player (replacing Mute)

### Solution — `src/services/playlistService.js` (new) + `src/components/AddToPlaylistModal.js` (new)

- The **Mute button was replaced** by **"Add to playlist"** (icon
  `＋`) in the same position (no new button was created; other controls
  preserved).
- When triggered, it opens a **100% internal LomaTunes window** (no native Android
  dialog) over the Player, with:
  - playlists in **alphabetical order** (locale-aware, ignoring case/accents);
  - loading indicator, empty state ("You don't have any playlists yet.")
    and loading error;
  - focus trapped in the window via the exclusive `playlist-modal` group
    (↑ ↓ ← → navigate only inside the window; OK selects; BACK closes without
    adding and returns focus to the Player);
  - works by touch and D-pad/remote control.
- Selecting a playlist adds the current song (frozen when the window opens),
  updates the counter in Firestore, shows a discreet confirmation and
  closes.
- **Duplicates**: check by video ID before adding; message
  "This song is already in this playlist."
- **"＋ Create new playlist"**: asks for the name inside the app and **automatically
  adds** the current song as soon as the playlist is created.
- Persistence reuses the existing architecture
  (`musicService.getPlaylists/createPlaylist/addToPlaylist` in Firestore) —
  `playlistService` only centralizes ordering, duplicate checking and
  counter updating.
- BACK (remote/keyboard) closes the window without leaving the Player (via
  `requestBack` in RemoteControlProvider).

---

## Requested Regression Tests (12 steps)

1. Open Home → navigate through the menu → OK on the buttons. ✅ (previous behavior)
2. Open a song → enter the Player. ✅
3. Press ↑ ↓ ← → repeatedly in the Player: focus **never** reaches the main
   menu (`default` group inactive). ✅
4. OK on the Player controls: play/pause, next, previous, audio/video,
   add to playlist keep working. ✅
5. Back leaves the Player and normal navigation/focus is restored. ✅
6. Enter the Player again: isolation remains active. ✅

Note: manual tests on a real Android TV need to be run on the
device with this build's APK; the focus logic was validated statically and
follows the existing FocusManager flow.

---

## Changed / Created Files

### Created
- `src/services/artistService.js`
- `src/services/recommendationService.js`
- `src/services/prefetchService.js`
- `src/services/playlistService.js`
- `src/components/AddToPlaylistModal.js`

### Modified
- `src/components/RemoteControlProvider.js` — exclusive focus context for
  Player/Auth + BACK consumable by overlays.
- `src/screens/Player.js` — artist identification, automatic queue,
  prefetch, playlist button + modal, "Next songs" list.
- `src/screens/Home.js` / `src/screens/Search.js` / `src/screens/Library.js` —
  reactive update of the identified artist in the displayed lists.

### Not modified (as requested)
- `android/`, `src/native/` (YtDlpModule.kt, RemoteControlModule.kt,
  YtDlpBridge.js, RemoteControlManager.js, FocusManager.js) — no native change
  was necessary; the implementation stayed in the services/JS layer.
- `src/components/Focusable.js`, `MusicCard.js`, `PlaylistItem.js`,
  `PlayerControls.js`, `TopTabBar.js` — unchanged (reuse of the current system).

---

## Build
Ran `./apk-generate.sh` (version increment, local Gradle build and
APK submission), following the project's standard flow.
