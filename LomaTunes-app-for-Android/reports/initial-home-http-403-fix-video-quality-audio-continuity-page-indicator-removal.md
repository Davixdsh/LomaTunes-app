# INITIAL HOME, INTERMITTENT HTTP 403 FIX, VIDEO QUALITY, AUDIO CONTINUITY, AND PAGE INDICATOR REMOVAL

**Review date:** 16/08/2026
**Final version generated:** 1.0.24
**Android versionCode:** 26
**Technology:** React Native 0.74.5 + Expo SDK 51 + Android/Kotlin + Chaquopy/yt-dlp + expo-av (ExoPlayer 2.18.1) + Firebase JS SDK

---

## 1. Executive summary

This review addresses a new opening-flow request (open directly on **Home**, not login) and four correction/investigation fronts: the **intermittent HTTP 403** in streaming, **low video quality**, **audio continuity when leaving the Player**, and **removal of the “Página atual” indicator**.

The 403 error was investigated in depth, including decompiling ExoPlayer's `OkHttpDataSource` (via `javap` on the `extension-okhttp-2.18.1` AAR) to confirm exactly which headers reach the server. The root cause is not a single defect: there are three controllable factors in the project (excessive re-extraction, a race condition that allowed two audio instances, and absence of re-extraction after a 403) and **one factor external to the project** (expo-av sends its own `User-Agent` **in duplicate** with yt-dlp's `User-Agent`, which Google may reject intermittently depending on the edge/CDN).

Fixes were applied without infinite retry, without arbitrary delays, and without hiding the error. The final build was run with the project script (`./apk-generate.sh`) and the 1.0.24 APK was generated and validated.

---

## 2. PROBLEMS FOUND

### 2.1 Opening on login instead of Home — high severity (new request)

**Exact cause:** `App.js` calculated `isLoggedIn = !!user || guest`. At boot, `user = null` and `guest = false`, so `isLoggedIn` was `false` and the Stack rendered only the `Auth` route. Home only appeared after the user chose “Continuar como visitante”.

**Affected file:** `App.js`.
**Affected component/function:** `App()` and `AppNavigator()`.

**Why it happened:** the initial authentication state was interpreted as “not authenticated → show login”, when the desired behavior is “guest by default → show Home; login only on demand”.

### 2.2 Intermittent HTTP 403 in streaming — critical severity

**Mapped flow (item 4 of the request):**

`Search` → `Result` → `Selection` → `Player.js` → `mediaService.getStreamUrl` → `YtDlpModule` (Chaquopy/Kotlin) → `yt-dlp` (Python) → signed `googlevideo.com` URL → `expo-av` (`Audio.Sound.createAsync` / `<Video>`) → ExoPlayer (`OkHttpDataSource`) → CDN → **HTTP 200/206 or 403**.

**Controllable causes found (with evidence):**

1. **Re-extraction on every playback.** Each play (or replay of the same track, or rapid track switching) ran yt-dlp again, hitting YouTube's player endpoint. Rapid extraction sequences are the classic trigger for temporary blocking/anti-bot (item 16 of the request). `mediaService.getStreamUrl` had no cache, unlike `streamService` (which is not used by the Player).
2. **Race condition allowing two audio instances.** `playAudio` did `stopAudio()` at the start, but between `await getStreamUrl(...)` and `Audio.Sound.createAsync(...)` a second call could create a second sound without unloading the first (two simultaneous songs and/or use of a URL from an already canceled extraction). `YtDlpModule` protection cancels the previous native extraction, but there was no equivalent protection in the JS sound lifecycle.
3. **No recovery after a 403.** When ExoPlayer returned 403 (via `status.error`), the Player only displayed the error; it did not try to obtain a new URL once. A freshly generated URL from a marked/rate-limited response was doomed to fail until the user switched tracks.
4. **Insufficient diagnostics.** There was no structured (masked) log comparing a playback that works with one that fails, so intermittency could not be correlated with domain/format/URL validity.

**External cause identified (expo-av limitation, with bytecode evidence):**

Decompiling `com.google.android.exoplayer2.ext.okhttp.OkHttpDataSource` (ExoPlayer 2.18.1 used by expo-av 14), the `makeRequest` method does, in this order:

- applies `defaultRequestProperties` (which contain yt-dlp's `User-Agent`) via `Request.Builder.header(...)` (replaces);
- **then** does `builder.addHeader("User-Agent", userAgent)` with `userAgent = Util.getUserAgent(context, "yourApplicationName")`, which is **hardcoded** by expo-av in `SimpleExoPlayerData.java`.

In other words, the request goes to googlevideo with **two conflicting `User-Agent` headers** (yt-dlp's + `yourApplicationName/… ExoPlayerLib/…`). Handling of duplicate `User-Agent` is not deterministic across Google's edges/CDNs, which explains the **intermittent** behavior (the same URL works on one attempt and returns 403 on another). That part cannot be fixed in JS/Python without “forking” expo-av or registering a custom `DataSourceFactoryProvider` — out of scope for this review so as not to break compatibility.

**Affected files:** `src/services/mediaService.js`, `src/screens/Player.js`, `python/ytdlp/stream.py`.

### 2.3 Low video quality — medium/high severity

**Exact cause:** `mediaService.getStreamUrl` called `YtDlpBridge.getVideoStream(mediaUrl, '720p')` fixedly, and `python/ytdlp/stream.py` built the selector with a `720p` ceiling. Since YouTube practically only delivers **progressive** format (audio + video in the same file) up to 360p/720p — and this APK **does not include FFmpeg** to mux `bestvideo+bestaudio` (DASH) — the selector could fall to a low progressive resolution even when a higher progressive one was available.

**Affected files:** `python/ytdlp/stream.py`, `python/ytdlp/main.py`, `src/services/mediaService.js`.

### 2.4 Audio interrupted when leaving the Player — high severity

**Exact cause:** `Player.js` created the `Audio.Sound` locally (`Audio.Sound.createAsync`) and, in unmount cleanup, ran `soundRef.current?.unloadAsync()`. When leaving the screen, the song was unloaded; playback was not centralized in a global instance.

**Affected file:** `src/screens/Player.js` (and `src/services/mediaService.js`, which already had the global structure but was not used by the Player).

### 2.5 “Página atual” indicator in the footer — low severity

**Exact cause:** `TopTabBar.js` rendered an absolute `<View>` in the footer with the text “Página atual: …”, and `App.js` reserved that space with `paddingBottom: PAGE_INDICATOR_HEIGHT + 8` in `sceneContainerStyle`.

**Affected files:** `src/components/TopTabBar.js`, `App.js`.

---

## 3. FIXES MADE

### 3.1 Home as initial screen + login as route

- `App.js`: authentication gate removed. The Stack now always renders `Main` (tabs, opening on **Home**), `Player`, and `Auth`. `initializeFirebase()` runs synchronously on first render (`useState` initializer) before any screen mounts. `onAuthChange`, `user`, and `guest` imports/states removed.
- `src/screens/Profile.js`: the **“Fazer Login”** button now calls `navigation.navigate('Auth')`. The duplicated login modal was removed. `useFocusEffect` reloads profile data when gaining focus (covers return from login/registration and logout).
- `src/screens/AuthScreen.js`: `onGuest` became `navigation.goBack()`; successful login and registration also do `navigation.goBack()`.
- `src/components/TopTabBar.js`: subscribes to `onAuthChange` to update the Profile tab avatar/icon without remounting the bar.

**Reason/effect:** meets the new behavior “opens on Home; login only when clicking Fazer Login in Profile”, without breaking guest mode or D-pad (the `Auth` route remains mapped to the `auth` group).

### 3.2 Intermittent HTTP 403

- `src/services/mediaService.js`:
  - **Short URL cache** (`STREAM_CACHE_TTL_MS = 8 min`) by `type:url:quality`. Replays of the same track reuse the freshly extracted URL instead of re-running yt-dlp, reducing extraction volume (rate-limit trigger). TTL is much shorter than URLs' typical validity (~6h), so there is no expired-URL reuse.
  - **`invalidateStreamCache(mediaUrl, type)`** to discard the cache entry when the player reports 403.
  - **`playGeneration` + `SUPERSEDED`:** `playAudio` invalidates in-progress playbacks when another track is requested; the sound from a superseded extraction is unloaded before becoming an orphan instance. Eliminates the possibility of two simultaneous songs and use of a URL from a canceled extraction.
  - **Masked diagnostics:** `logStreamDiagnostics` records timestamp, domain, `formatId`, `ext`, `abr`, `acodec`, `vcodec`, `height`, `width`, `fps`, `protocol`, presence of expiration parameter, and the **masked URL** (`sig/signature/lsig/n/token/sp` → `********`). Never records complete cookies/tokens.
- `src/screens/Player.js`:
  - **Recovery limited to one attempt:** when `status.error` indicates 403 (`/403|Forbidden|InvalidResponseCode/i`), the Player invalidates the cache and re-extracts the URL **only once** (`hasRetriedRef`). There is no infinite retry or arbitrary delay.

**Documented limitation (external):** the duplicated expo-av/ExoPlayer `User-Agent` remains, as it would require replacing expo-av's `DataSource`. The real mitigation in the project is reducing extraction frequency and re-extracting once on failure, in addition to keeping yt-dlp headers (yt-dlp's `User-Agent` remains present in the request).

### 3.3 Video quality

- `python/ytdlp/stream.py` — `get_video_stream_url` now uses `quality="1080p"` by default and the selector:
  `best[ext=mp4][height<=1080][vcodec!=none][acodec!=none] / best[ext=mp4][vcodec!=none][acodec!=none] / best[vcodec!=none][acodec!=none]`.
  Keeps the rule of **not** using `bestvideo+bestaudio` (without FFmpeg) and prioritizes the best progressive (audio + video in the same file) actually available.
- `python/ytdlp/main.py`: `video_stream` payload default from `720p` → `1080p`.
- `src/services/mediaService.js`: `getStreamUrl` uses default quality `1080p` for video and records the selected format (`format_id`, resolution, codecs, fps) in masked diagnostics.

### 3.4 Audio continuity when leaving the Player

- `src/services/mediaService.js`: audio playback is centralized in the global instance (`currentSound`, `currentTrack`, `playbackStatus`), with existing `getCurrentTrack()`, `getCurrentSound()`, `getPlaybackStatus()`, and `onPlaybackStatusChange()` now effectively used.
- `src/screens/Player.js`: audio now uses MediaService's `playAudio/pauseAudio/resumeAudio/seekTo`. Unmount cleanup **no longer unloads audio** (only releases `<Video>`, which is tied to the screen). On mounting, the Player reattaches to the in-progress global state (track, position, duration, play/pause) when there is no new track/query in the route.
- `src/components/RemoteControlProvider.js`: `PLAY_PAUSE` and `STOP` now have a **global fallback** (`pauseAudio/resumeAudio/stopAudio`) when the Player screen is not mounted, keeping the remote control working with music in the background.

### 3.5 Removal of the “Página atual” indicator

- `src/components/TopTabBar.js`: removed the `pageIndicator` block (View + texts) and associated styles; the `PAGE_INDICATOR_HEIGHT` constant was removed.
- `App.js`: removed `paddingBottom: PAGE_INDICATOR_HEIGHT + 8` from `sceneContainerStyle` (there is no longer reserved footer space).

---

## 4. TESTS PERFORMED

| Command/test | Result |
|---|---|
| `python3 -m py_compile python/ytdlp/*.py` | Passed. |
| Babel parser for all changed JS/JSX | Passed (no syntax error). |
| `git diff --check` | Passed (no invalid whitespace). |
| `npx expo export --platform android` | Passed; bundle with **772 modules** (same total as the previous review). |
| `./apk-generate.sh` (Gradle build) | **BUILD SUCCESSFUL** — 1.0.24 APK generated. |
| `unzip -tq` of the APK | Passed (intact APK). |
| ABIs inside the APK | `arm64-v8a`, `armeabi-v7a`, `x86_64`. |
| APK SHA-256 | `136d1ed32cd8203b32d53b5c8672659bbad034adcde35ce6d4c9ba3c5106e2f5`. |
| `npm run lint` | Unavailable: the project does not install `eslint` (`eslint: not found`). |

### 4.1 Build result

- Final APK: `builds/LomaTunes-v1.0.24.apk` (≈ 92.6 MB).
- Version/versionCode updated by the script: `1.0.24` / `26`.
- Google Drive upload and notification email were **interrupted by the command timeout** (10 min) during the post-build step; Gradle had already finished and the APK had already been copied to `builds/`. There was no compilation failure.

### 4.2 What could NOT be tested in this environment

This host has no `adb`, emulator, Android TV/Google TV, physical remote control, or executable `yt-dlp` in host Python. Therefore, it is **not** possible to state by physical test that:

- playback was heard and 403 does not reappear (403 is intermittent and depends on YouTube/CDN);
- video reached the highest progressive resolution (the exact `height`/`format_id` value is only known at runtime, in the `[StreamDiagnostics]` log);
- audio continued after leaving the Player on real hardware;
- each D-pad key was exercised on the device.

These final validations require installing the 1.0.24 APK and testing with active network.

---

## 5. REMAINING PROBLEMS AND LIMITATIONS

1. **Build upload/email:** the `./apk-generate.sh` script completed the build, but Google Drive upload and email were cut by the environment's 10-minute timeout. Re-running the script generates a new version (1.0.25). The 1.0.24 APK is available locally in `builds/`.
2. **Duplicated `User-Agent` (expo-av/ExoPlayer):** external 403 cause documented with bytecode evidence. The definitive fix would be registering a custom `DataSourceFactoryProvider` in the native module or forking expo-av — out of scope for this review so as not to break compatibility. The project reduces impact with short cache and single re-extraction on failure.
3. **Hardware validation:** real playback (audio/video/repeated 403), audio continuity, remote control, and D-pad depend on real Android TV.
4. **Firebase:** real login depends on the `EXPO_PUBLIC_FIREBASE_*` variables in `.env` and Email/Password enabled in the Firebase project (already documented in previous reviews). No value was invented.

---

## 6. Summary record of changes

- `App.js` — Home as initial screen; Auth as route; removal of indicator space.
- `src/components/TopTabBar.js` — removal of the “Página atual” indicator; avatar updated by `onAuthChange`.
- `src/screens/Profile.js` — “Fazer Login” navigates to `Auth`; `useFocusEffect`.
- `src/screens/AuthScreen.js` — goes back (`goBack`) after login/registration/guest.
- `src/services/mediaService.js` — global audio playback, URL cache, invalidation, `playGeneration`, masked diagnostics, 1080p video quality.
- `src/screens/Player.js` — use of global audio, reattachment to state, single 403 retry, video remains tied to the screen.
- `src/components/RemoteControlProvider.js` — global `PLAY_PAUSE`/`STOP` fallback.
- `python/ytdlp/stream.py` / `main.py` — progressive video selector up to 1080p.
- `src/services/userService.js` — only a comment adjusted to the new flow.

Preserved: guest mode, login/registration, search, library, history, focus/D-pad, remote control, landscape UI, Player HUD, and the audio flow that already worked.
