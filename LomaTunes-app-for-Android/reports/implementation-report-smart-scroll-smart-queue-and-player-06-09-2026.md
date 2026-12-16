# IMPLEMENTATION REPORT — SMART SCROLL, SMART QUEUE, CONTROLS DURING LOADING, PROGRESS BAR AND COVER ART (06-09-2026)

## Overview

Evolution of LomaTunes over the already-existing systems (without creating
duplicate systems), covering:

1. Smart scrolling when navigating through the top of the page (Android TV / D-pad)
2. Dynamic and smart queue — never repeat songs in the current queue
3. Focusable controls during loading + remember the last Audio/Video
   choice
4. Interactive progress bar (seek by D-pad and touch)
5. Fix to cover art loading (any format fills the space)

All changes were made in the JavaScript/React Native layer. No
`android/` file or native Kotlin module was changed.

---

## 1. Smart Scrolling When Navigating Through the Top

### Problem
When navigating with ↑ through scrolled content, focus reached the first element of the
page without the screen following to `scrollY = 0`: the first button could
be partially hidden and the next navigation jumped to another group
with the page misaligned.

### Solution — `src/native/FocusManager.js`
The logic was implemented **inside the existing focus system** (no
second navigation/scroll system was created) and applies to any screen that
uses `ScrollView`/`FlatList` with `Focusable` + `scrollRef`/`scrollOffsetRef`
(Home, Library, Profile, Search, Player, queue and playlists window):

- **Top edge (consume):** when pressing ↑ starting from the topmost
  element of the current group with the page scrolled (`offset > 0`), the page is scrolled
  to the top (`y = 0`) and the key is consumed — focus only leaves to the menu on the
  next press, with the page already aligned.
- **Arrival at the first element:** when ↑ navigation chooses an element
  that is the **topmost in its own group** (smallest vertical position among the
  registered elements of the same group), the content is aligned to the top before
  setting focus; `ensureVisible` remains responsible for ensuring the
  element is fully visible.
- **Only when it makes sense:** scrolling to the top happens only in **vertical**
  scroll, only when the real offset is greater than zero and only when
  focus reaches the real top edge — navigation among intermediate
  elements keeps the normal behavior (no jumps or jitter).

Detection criteria used (group, `pageY` layout with row tolerance,
shared vertical target) make the movement natural and without
conflict with `scrollTo`/`scrollToOffset`.

---

## 2. Dynamic and Smart Queue (no repetition)

### Problem
The same song could appear several times in the queue recommendations and, at the
end of the queue, the Player had no way to continue on its own.

### Solution — `src/services/recommendationService.js`
- **Dedupe at TWO levels** (strict rule of the current queue):
  - video: `videoId`/URI (`vid:...`, `uri:...`, `title:...`);
  - song: normalized `artist + title` (`musicIdentityKey`) — prevents the
    same song from entering the queue in several versions (Official, audio, lyric).
- **Never reuse session IDs:** the Player keeps `playedKeysRef` (IDs already
  played in the session) and passes `blockedKeys` to builds/extensions.
  A song that has already played or is already in the current queue is rejected before entering
  (current queue ≠ history: history may repeat, the queue may not).
- **Dynamic queue:** near the end, the Player extends the queue in the background
  (window of 5 remaining) and also after each completed load
  (`isLoading` false), so there is always content ahead as long as there is a
  source.
- **Gradual expansion when the artist has few songs:**
  1. same artist from the user's history;
  2. artist search variations (relevance/popularity);
  3. other artists from the user's taste (history/most played outside the
     current artist);
  4. expanded searches/similar songs.
  Each level respects the current queue's dedupe.
- **End of queue ≠ frozen Player:** the Next button and the track's natural
  end (`didJustFinish`) now, when the queue has ended, **generate new
  recommendations before continuing** (two extension attempts; only with
  the source truly exhausted does it show a notice). The search happens in the background
  and the interface remains responsive.

### Player (integration)
- `markTrackPlayed` records each track actually started.
- `computeBlockedKeys` turns "played and outside the current queue" into
  blocked for recommendations.
- `maybeExtendQueue` was serialized (single promise) and accepts `force`,
  returning the number added — used by `next()` without freezing.
- Audio and video use **the same queue** (no separate queue per mode).

---

## 3. Focusable Controls During Loading + Last Audio/Video Mode

### `src/components/PlayerControls.js`
- The **loading state no longer removes the controls from the focus tree**:
  `focusable` and the `TouchableOpacity` elements now depend only on `disabled`
  (modal/window open), never on `isLoading`.
- During loading the user can navigate to any control
  (back, previous, play/pause, next, audio/video) with D-pad/remote
  control; each action internally handles media not yet ready:
  - play/pause safely ignores while `isLoading`;
  - next/previous/audio-video work normally (switching cancels the
    ongoing request and prepares the new media).

### `src/services/mediaService.js`
- Persistence of the last choice between **AUDIO and VIDEO** in AsyncStorage:
  `getLastMediaTypePreference()` / `saveMediaTypePreference()`.
- The Player queries the preference when opening a song/search (does not ask
  again) and saves on each manual mode change.
- The preference also applies to automatic queue songs (the next
  media loads in the same mode as the current one — the mode does not change on its own).

---

## 4. Interactive Progress Bar (audio and video)

### `src/screens/Player.js`
- The bar became a **focusable** element of the `player` group
  (`id="player-seek-bar"`), navigable by D-pad and by touch, working
  the same in audio and video:
  - `←` / `→` on the focused bar: **adjust the position** (preview with a
    step proportional to the duration, minimum 5 s);
  - `OK`: **confirms** the seek at the previewed position;
  - touch at any point on the bar: converts the X coordinate into time and
    applies the seek immediately;
  - the displayed time and the fill follow the preview without
    losing focus or going back to another control;
  - while the duration is not known the bar remains in a neutral state
    (loading) and becomes usable as soon as the duration arrives.
- The seek is applied to the correct player: local video
  (`videoRef.setPositionAsync`) or global audio (`mediaService.seekTo`).

---

## 5. Fix to Cover Art Loading

### `src/components/TrackArtwork.js` (new shared component)
- **Any original format** (16:9, 4:3, 1:1, vertical, horizontal, very
  wide/tall) is displayed **completely inside the reserved space**, without
  cropping (`cover`) or overflow: it uses behavior equivalent to
  `resizeMode: "stretch"`, compressing/stretching when necessary.
- **Robust URL fallback:** if the cover fails, it tries other candidates
  (normalized YouTube thumbnail from the `videoId` etc.) and, if none
  load, shows the placeholder — the component never breaks or disappears.
- Applied at the points that display cover art: `Player.js` (large art),
  `MusicCard.js`, `PlaylistItem.js`, `Search.js` (results) and `Home.js`
  (My Mix). No parallel image systems were created.

---

## Tests / Verification

- Syntax of all changed files validated with Babel (React +
  Flow preset): 30 files OK.
- Flows reviewed statically:
  1. Home → navigate through the menu → ↑ several times to the top → page aligned
     at `scrollY = 0` and first element fully visible. ✅ (logic)
  2. Queue: song ends → next item plays; end of queue → new
     recommendations are generated automatically before continuing. ✅ (logic)
  3. No repeated song in the same queue (dedupe by video and by song). ✅
  4. Focusable controls with media loading; audio/video choice remembered. ✅
  5. Focusable progress bar: ← → adjusts, OK confirms, touch applies. ✅
  6. Cover art of any format fills the space; failure falls back. ✅

Note: D-pad/remote control flows should be checked on the
Android TV device with this build's APK (focus + scroll + continuous queue).

---

## Changed / Created Files

### Created
- `src/components/TrackArtwork.js`

### Modified
- `src/native/FocusManager.js` — smart scrolling to the top (top edge
  + arrival at the group's first element), using the current focus system.
- `src/services/recommendationService.js` — dedupe by video AND by song,
  `blockedKeys`, gradual expansion in 4 levels.
- `src/services/mediaService.js` — persistence of the last audio/video
  choice (AsyncStorage).
- `src/screens/Player.js` — dynamic queue without freezing at the end, marking of
  played tracks, prefetch after loading, interactive progress bar
  (D-pad + touch), media preference, cover art with TrackArtwork.
- `src/components/PlayerControls.js` — controls remain focusable during
  loading (safe actions).
- `src/components/MusicCard.js` / `src/components/PlaylistItem.js` /
  `src/screens/Search.js` / `src/screens/Home.js` — cover art with TrackArtwork
  (stretch + fallback).
- `src/components/RemoteControlProvider.js` — asynchronous next/previous
  calls protected (no unhandled rejection).

### Not modified
- `android/` (YtDlpModule.kt, RemoteControlModule.kt etc.) — no native
  change.
- Existing queue/preload systems were **improved**, not duplicated
  (`prefetchService.js` continues managing the next 3 media items; the queue may
  be larger than the preload window).

---

## Build
Ran `./apk-generate.sh` (version increment, local Gradle build and
APK submission), following the project's standard flow.
