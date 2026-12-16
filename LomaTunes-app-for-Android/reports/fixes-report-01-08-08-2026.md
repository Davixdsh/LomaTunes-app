# Fixes Report 01 — LomaTunes

**Requested date:** 08/08/2026  
**Execution of this review:** 15/08/2026  
**Final version generated:** 1.0.21  
**Android versionCode:** 23  
**Technology:** React Native 0.74.5 + Expo SDK 51 + Android/Kotlin + Chaquopy/yt-dlp + expo-av + Firebase JS SDK

## 1. Executive summary

The investigation found real problems in four different layers:

1. JavaScript focus was split into groups, but there was no scope switching between the tab bar, the screens, and the Player. On top of that, some controls were registered as a single block or not registered at all.
2. The visual indicator depended on an `Animated.Value` that was never changed. Therefore, the opacity stayed at zero and the indicator did not appear.
3. The Android path handled `DOWN` and `UP` `KeyEvent`s without adequately separating Android repetition from a new press. The provider also called `reinit()` unnecessarily on mount.
4. Login was practically inaccessible: the authentication callback turned the absence of a session into an anonymous user, and `AuthScreen` tried to reset to `Main` before that route existed in the current tree.
5. The stream had two paths: local yt-dlp in the APK and a fixed fallback to `lavalink-do-bot-discord-crbo.onrender.com`. The 500 error came from the remote path/external server when the native module was not used; the local path also needed to select a single format compatible with `expo-av` and forward headers.
6. The Player used a static `Dimensions.get('window')` for the cover art, which did not react to rotation and could produce a disproportionate cover in landscape.

The fixes were applied without hiding the 500 error, without removing guest mode, and without introducing a large delay to mask repetition.

## 2. Problems found

### 2.1 D-pad and focus — high severity

**Cause:**

- `FocusManager` filtered candidates only by the current element's group. The top bar used the implicit `default` group, while the screens used `home`, `search`, `library`, `player`, and `profile`.
- There was no scope transition when changing routes. Thus, after selecting a tab, the content controls could fall outside the navigable set.
- `PlayerControls` was a single `Focusable`, despite containing three distinct actions.
- `AuthScreen` had no `Focusable` at all.
- The search field, clear search, playlist field, and modal login fields were not all registered with an OK action.
- Inactive tab elements kept their registrations because the bottom navigator screens stay mounted.
- `order || 0` destroyed negative values, such as the search field's `order={-1}`.
- The measurement was stored as `viewRef.current`, which could go stale during re-rendering/rotation.

**Affected files/components:**

- `src/native/FocusManager.js` — registration, groups, and `moveFocus`.
- `src/components/Focusable.js` — registration and measurement.
- `src/components/RemoteControlProvider.js` — route integration and commands.
- `src/components/TopTabBar.js` — tab bar.
- `src/components/PlayerControls.js` — media actions.
- `src/screens/AuthScreen.js`, `Search.js`, `Library.js`, `Profile.js`, `Player.js`, `Home.js`.

**Why it happened:**

The system had geometric navigation, but no active screen scope. In practice, the implementation was partially manual and not equivalent to native Android TV navigation. Some items were visually clickable, but did not exist for `FocusManager`.

### 2.2 Visual indicator — high severity

**Cause:**

- `Focusable` used `animatedScale` starting at `1` to calculate opacity between `1` and `1.03`.
- The value was never changed to `1.03`; therefore, the interpolation resulted in opacity `0` permanently.
- The previous indicator was green and described as a border, not as a separate white layer.
- The scale was applied to the entire container, which could change the button's size/position.

**Affected file:** `src/components/Focusable.js`.

### 2.3 One press generating two movements — high severity

**Cause:**

- `MainActivity` forwards `onKeyDown` and `onKeyUp` to the native module.
- The native module did not differentiate Android repetition (`repeatCount`) from a new initial press.
- The previous timestamp was also updated by `UP` events.
- The provider called `RemoteControlManager.reinit()` on mount, instead of merely ensuring initialization. This increased the risk of a confusing lifecycle if the effect was remounted.
- JS also emitted specific events for `UP`; although the current provider did not react to `UP`, that design allowed duplication in future consumers.

**Affected files:**

- `android/app/src/main/java/com/lomatunes/app/RemoteControlModule.kt`.
- `src/native/RemoteControlManager.js`.
- `src/components/RemoteControlProvider.js`.
- `src/native/FocusManager.js`.

### 2.4 Stream Error (500) — critical severity

**Confirmed flow:**

`Search.js` → `searchService.js` → local yt-dlp in `YtDlpModule` when available; otherwise, the remote `/api/search` endpoint. When selecting a track: `Player.js` → `mediaService.getStreamUrl` → local yt-dlp (`getAudioStream`) or the remote `/api/stream` endpoint → `expo-av` (`Audio.Sound.createAsync`).

**Controllable cause found:**

- The APK depends on the local Chaquopy module to eliminate the remote backend. The default fallback is an external service that can respond HTTP 500; the previous client discarded the response body and showed only the status.
- The local selector prioritized audio formats without clearly limiting to a single file compatible with Android's `MediaPlayer`.
- The player must not request `bestvideo+bestaudio`, as this APK does not package ffmpeg to mux DASH streams.
- Headers returned by yt-dlp needed to be forwarded to `expo-av` for protected/temporary URLs.

**Affected files:**

- `python/ytdlp/stream.py` — format, retries, `check_formats`, headers, and fallback User-Agent.
- `src/services/mediaService.js` — detailed reading of the remote response and headers.
- `src/services/streamService.js` — same improvement in the shared stream service.

**Severity:** critical, because it prevents playback from starting. The 500 status of an external remote server cannot be fixed inside the APK without access to that server's code/infrastructure; the local path was fixed and included in the build.

### 2.5 Login — critical severity

**Causes found:**

- `onAuthChange()` returned an anonymous user when there was no session. `App.js` interpreted `!!user` as authenticated, making the login screen not the initial screen.
- `AuthScreen` called `navigation.reset({ routes: [{ name: 'Main' }] })` right after the login result. When the tree was still the `Auth` one, `Main` was not yet registered.
- Login and registration failed visually if the additional profile read/write in Firestore failed, even when Firebase Auth had already created/authenticated the user.
- The Firebase Auth instance did not explicitly configure native persistence for React Native.
- Logout preserved the authenticated UID in `@loma_user_id`, allowing a guest session to reuse the wrong identity.

**Affected files:**

- `App.js`.
- `src/screens/AuthScreen.js`.
- `src/config/firebase.js`.
- `src/services/userService.js`.

### 2.6 Landscape/Android TV — medium/high severity

**Cause:** `Player.js` calculated the cover art once with `Dimensions.get('window')`. On rotation, the dimension was not recalculated. The authentication screen also had no horizontal limit for large screens.

**Affected files:** `src/screens/Player.js` and `src/screens/AuthScreen.js`.

## 3. Fixes made

### 3.1 Focus and navigation

- Rewrote `FocusManager` to use `setActiveGroups(groups, preferredGroup)`.
- The active route uses the screen's group plus the top bar's `default` group; inactive screen groups stop being candidates.
- Route changes force preferential focus on the new content, without losing the way back to the top bar.
- The directional calculation now prioritizes distance on the main axis, perpendicular alignment, and order only as a tiebreaker.
- There is a deterministic fallback by `order` when measurement is not yet available.
- Layouts are updated with valid `pageX/pageY`, width, and height; refs are kept as objects for re-measurement after re-render.
- Fixed `order ?? 0`, preserving negative values.
- `Focusable` now registers the fields and actions and exposes `focusable`, `accessible`, `collapsable={false}`, and accessibility state.
- `PlayerControls` registers previous, play/pause, and next separately.
- Authentication, search, playlist creation, and modal login fields received focus and OK callbacks.
- Inner Touchables were marked as non-focusable so that the single wrapper is the manager's target, avoiding competing focuses.
- `BACK` stopped traversing focus history and now navigates via the React Navigation reference.

### 3.2 White indicator

`src/components/Focusable.js` now has an independent absolute layer:

- `#FFFFFF` border of 3 px;
- 7 px expansion around the content;
- `borderRadius: 999`, forming a circle on square controls and an ellipse/pill on rectangular controls;
- soft white shadow;
- opacity animated only on the indicator layer;
- no transformation on the original button/container;
- only the current focus receives opacity 1.

### 3.3 D-pad deduplication

- `RemoteControlModule.kt` now separates the `DOWN` timestamp, previous code, and `repeatCount`.
- Duplicated initial presses within 140 ms are discarded.
- Held-button auto-repeat remains allowed, with a minimum interval of 90 ms.
- `UP` events remain available on the `raw` channel, but no longer generate specific directional/OK events again.
- The provider calls `RemoteControlManager.init()` and does not `reinit()` on every mount.
- JS keeps a second 90 ms protection for identical DOWN events.
- The `reinit()` method was kept compatible for old calls, without erasing JS listeners.

### 3.4 Playback

- `python/ytdlp/stream.py` selects single audio, prioritizing `m4a/mp4`, with a fallback to the best available audio.
- There is no attempt to mux video and audio without ffmpeg.
- Retries went from 2 to 3, and `check_formats` was disabled to avoid an additional temporary-URL check.
- yt-dlp headers are returned; if absent, a compatible Android User-Agent is provided.
- `mediaService` and `streamService` forward headers to the player and preserve details of remote error bodies, instead of hiding a 500 as a generic message.
- The `Player` remains the sole owner of `Audio.Sound`, avoiding two simultaneous playbacks.

### 3.5 Authentication

- A session with no user now leaves `App` on `AuthScreen`; a guest only enters after explicitly choosing “Continuar como visitante”.
- Login/registration wait for the global Firebase Auth change; they do not try to reset to a route that is not yet mounted.
- `initializeAuth` uses React Native persistence when available, with a safe fallback to `getAuth` on fast refresh.
- Firestore profile errors do not turn a successful Auth into a login failure.
- Logout removes the stored UID along with sensitive data.
- The authentication screen is navigable by D-pad, and its fields can receive physical focus to open the keyboard.

### 3.6 Landscape

- `Player` uses `useWindowDimensions()` and calculates the cover art within width/height limits, with a maximum of 520 px.
- The authentication form was centered and limited to 560 px, avoiding excessively wide fields on TV.
- Media controls were enlarged to 64/80 px, suitable for a remote control.
- Lists remain in `ScrollView`/`FlatList` with flexible dimensions, and focus is re-measured after layout.

## 4. Tests performed

| Command/action | Result |
|---|---|
| `npm run lint` | Not run successfully: the project does not declare/install the `eslint` binary (`eslint: not found`). It was not masked as success. |
| Babel check of all JS/JSX (24 files) | Passed. |
| `python3 -m py_compile python/ytdlp/*.py` | Passed. |
| `npx expo export --platform android` | Passed; Android bundle generated with 772 modules. |
| `FocusManager` smoke test | Passed: initial focus → RIGHT → DOWN → OK once. |
| `RemoteControlManager` smoke test with a `react-native` mock | Passed: a DOWN → UP → immediate DOWN sequence produced exactly one DOWN. |
| `./gradlew :app:assembleRelease` with default Java 25 | Failed before compilation due to Kotlin/Java 25 incompatibility (`IllegalArgumentException: 25.0.2`). |
| `./gradlew :app:assembleRelease` with JDK 21 | Reached Kotlin compilation, but failed because Python 3.10 was not in the direct command's PATH. |
| `./apk-generate.sh` (second run) | Passed entirely. Prepared JDK 21, portable Python 3.10.15, Android SDK, Gradle, Chaquopy/yt-dlp 2026.7.4, APK 1.0.20, and upload. |
| `unzip -tq builds/LomaTunes-v1.0.20.apk` | Passed: no errors in the APK file. |
| APK SHA-256 | `3df2881414796d23457e6365b75ee85c2109eec3c690b71d5a1d6e1ba70d9ecf`. |

### Build/script result

- Final APK: `builds/LomaTunes-v1.0.20.apk`
- Size: approximately 89 MB
- Drive: `https://drive.google.com/file/d/1nE65-g9HwEmUQVlgf8WFEK0o5KKn0JiS/view`
- The script also confirmed the file's public permission and the sending of the configured email, without recording tokens or secrets.

## 5. Tests not yet possible in this environment

There was no `adb`, Android emulator, Android TV/Google TV, or physical remote control available. Therefore, it is not possible to state by local physical test that each `↑ ↓ ← → OK BACK` key was exercised on the final device.

There was also no `yt-dlp` installed in the host Python to run a real YouTube extraction outside the APK. The build confirmed the installation of `yt-dlp 2026.7.4` in the Chaquopy `arm64-v8a`, `armeabi-v7a`, and `x86_64` variants, but real playback requires installing the APK and accessing the network/YouTube.

## 6. Remaining problems and external dependencies

1. **Firebase:** real login requires the six variables `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID`, `EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET`, `EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`, and `EXPO_PUBLIC_FIREBASE_APP_ID` in the build environment. No value was invented. Firebase Auth and the Firestore rules need to be enabled in the correct project.
2. **Remote stream:** in Expo Go or builds without `YtDlpModule`, the app still depends on `EXPO_PUBLIC_API_URL` or the historical fallback `https://lavalink-do-bot-discord-crbo.onrender.com`. If that service returns 500, only the service's infrastructure can fix its cause. The generated APK uses the local Chaquopy path, which is this implementation's recommended path.
3. **YouTube:** direct yt-dlp URLs are temporary and can expire; that is why each song switch obtains a new URL. Provider blocks, CAPTCHA, authentication, or unavailable formats cannot be eliminated without cookies/credentials, which the project deliberately does not use.
4. **User testing:** APK 1.0.20 needs to be installed on Android TV/TV Box and the D-pad matrix repeated, along with login with a valid Firebase account and playback with an active network. The APK compiles and contains the modules, but that final validation depends on the hardware and real credentials.

## 7. Final review

- No large delay was used to mask the D-pad; the filters are based on `repeatCount` and short intervals.
- The 500 error was not hidden; remote responses now expose status and detail, and the local path was reinforced.
- The indicator does not change the button's layout.
- The Player remains responsible for a single audio instance.
- The final APK was recompiled after the changes and passed file integrity.

## 8. Later update — additional remote control fix

After installation/use, a case was identified that the previous analysis had not covered: `App.js` rendered `RemoteControlProvider` only when `isLoggedIn` was true. Since the application allows guests, the initial authentication screen was left without the D-pad listener; therefore, the user could not navigate through login, registration, or “Continuar como visitante” using the remote control.

### New cause found

- `App.js`: the remote control provider did not mount on the `Auth` route.
- `MainActivity.kt`: capture was split between `onKeyDown` and `onKeyUp`, allowing the same event to travel through more than one Activity path.
- `RemoteControlManager.js`: the Kotlin module emitted via `RCTDeviceEventEmitter`, but JavaScript depended on the `NativeEventEmitter` associated with the module. Although normally compatible, that dependency could fail during Activity recreation/orientation.

### New fix made

- `App.js`: `RemoteControlProvider` now stays mounted on `Auth` as well, using `routeName="Auth"` when there is no session. This keeps login mandatory only for authenticated features, without removing the existing guest access.
- `android/app/src/main/java/com/lomatunes/app/MainActivity.kt`: capture now uses a single `dispatchKeyEvent`, avoiding duplicated processing between dispatch, `onKeyDown`, and `onKeyUp`.
- `src/native/RemoteControlManager.js`: the subscription now uses `DeviceEventEmitter` directly, which matches the emitter used by Kotlin.
- Deduplication by `repeatCount` and the short 140/90 ms intervals were kept; no large delay was added.

### Additional verification

- The Android bundle was recompiled after this change.
- `./gradlew :app:assembleRelease` with JDK 21 and Python 3.10: **BUILD SUCCESSFUL**.
- The APK was validated again with `unzip -tq`.
- The manager smoke test still produces a single command for immediate DOWN/UP/DOWN.

Physical validation on Android TV still requires installing this new build and using the real remote, as the development environment has no `adb`, emulator, or TV hardware.

## 9. Review requested on 15/08/2026 — search, stream, login, landscape, and D-pad

This section records the second investigation and does not replace the previous findings.

### 9.1 Local search: additional cause and fix

**Root cause confirmed in the code:** `searchService.js` claimed to have a remote fallback, but when `YtDlpBridge.isAvailable()` was true and local yt-dlp failed, the function immediately returned a `local-ytdlp` error; the remote backend was never tried. This makes search fragile exactly in Android builds, where the local module is available but can fail due to network, timeout, or provider block.

There was also a race on the `Search.js` screen: a slow response from the previous query could run `setResults`/`setLoading` after a newer query and erase its results. The debounce did not cancel the native request already in progress.

**Fixes:**

- `src/services/searchService.js`: single local → remote fallback only on failure; an empty local result remains a valid result; 25 s timeout; reading of HTTP error bodies; normalization of `uri`, `id`, title, artist, and duration; cache separated by result count; filtering of items without a playable URL.
- `src/screens/Search.js`: a request counter and mount check prevent old responses from overwriting the current search; clearing/repeating the search invalidates the previous request; keyboard Enter runs the search; empty and error states remain distinct.

**External evidence:** three consecutive queries to the remote endpoint returned: Daft Punk (**HTTP 200, 15 results**), Mozart (**HTTP 200, 15 results**), and a nonexistent term (**HTTP 200, 0 results**). This proves the remote contract and empty handling, but does not replace testing local yt-dlp inside a TV.

### 9.2 Stream: 500 error reproduced and handling fixed

**Proven root cause:** the real call to `https://lavalink-do-bot-discord-crbo.onrender.com/api/stream` with `https://www.youtube.com/watch?v=5NV6Rdv1a3I` returned **HTTP 500** with the body `{"error":"yt-dlp server error: 500"}`. The gateway health returned 200, but reported an external yt-dlp server; that delegated server's health endpoints returned 404. Therefore, the 500 was not caused by the Player's visual component and could not be definitively fixed in the external infrastructure from this repository.

**Controllable fixes made:**

- `src/services/mediaService.js`: if local yt-dlp fails, runs exactly one remote fallback; 30 s timeout; preserves the error status and body; returns `details.local` and `details.remote`; does not convert failure into success nor hide the 500.
- `src/services/streamService.js`: received the same fallback contract, timeout, success-only cache, and detailed diagnostics.
- `python/ytdlp/stream.py`: keeps single-file m4a/mp4 audio selection, retries, and headers returned by yt-dlp; does not request `bestvideo+bestaudio` without ffmpeg.

The simulated smoke test confirmed that a local error followed by a remote HTTP 500 produces `STREAM_PROVIDER_ERROR` containing both causes. Thus, the message does not mask the failure. The APK uses the local Chaquopy path as the primary path; real extraction and audio could not be run on this host without an Android device/local yt-dlp.

### 9.3 Login: configuration cause and fix

**Confirmed root cause:** inspection without revealing values showed that `.env` had `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, and `EXPO_PUBLIC_FIREBASE_APP_ID`, but used `EXPO_PUBLIC_FIREBASE_STOREGE_BUCKET` (typo) and had neither `EXPO_PUBLIC_FIREBASE_PROJECT_ID` nor `EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`. The previous configuration treated `storageBucket` as mandatory and aborted Auth/Firestore initialization before login.

**Fixes:**

- `src/config/firebase.js`: imports `getReactNativePersistence` through the public `firebase/auth` entrypoint; uses AsyncStorage to persist the session; temporarily accepts the legacy `STOREGE_BUCKET` name; derives `projectId` only when the already-configured `authDomain` ends in `.firebaseapp.com`; `storageBucket` and `messagingSenderId`, which are not needed for login/Firestore, do not block Auth.
- The previous flow of `App.js`, `AuthScreen.js`, and `userService.js` was preserved: guest remains available, login/registration depend on the global Auth callback, the Firestore profile does not turn a successful Auth into an error, and logout removes the local UID.

The test with the real RN entrypoint of `@firebase/auth/dist/rn/index.js` confirmed `getReactNativePersistence` and `initializeAuth` as functions. A mocked configuration test confirmed `projectId` derivation, typo acceptance, and persistent initialization. Valid login, invalid login, logout, and reopening with a real account were not simulated with invented credentials; for final proof, configure `EXPO_PUBLIC_FIREBASE_PROJECT_ID` explicitly and confirm Email/Password is enabled in the Firebase project.

### 9.4 Landscape and focus after the review

- `src/screens/Player.js` still uses `useWindowDimensions()`, recalculating the cover art when rotating and limiting it simultaneously by width, height, and a 520 px maximum.
- Auth has a form limited to 560 px; lists, cards, modal, and top bar use flex/percentages and remain scrollable.
- The second review found no static `Dimensions.get('window')` in `src/screens`.
- `Focusable` measures `pageX/pageY`, width, and height again in `onLayout`; this allows the geometry to be updated after rotation.
- It was not possible to validate pixels, cropping, or audio at real resolutions without an emulator/TV; the bundle and build passed.

### 9.5 D-pad: definitive fix of the event model

**Cause:** the code used temporal debounce for the initial press. That could suppress a legitimate fast second press and still did not correctly distinguish duplicated DOWN, UP, and auto-repeat.

**Fix:**

- `android/.../RemoteControlModule.kt`: single capture via `MainActivity.dispatchKeyEvent`; a `pressedKeys` set blocks a second DOWN without UP; `repeatCount` identifies a held key; only auto-repeat receives a 90 ms interval; UP releases the key.
- `src/native/RemoteControlManager.js`: same DOWN/UP/repeatCount machine in JS; specific events are emitted only on DOWN; UP stays only on the `raw` channel.
- `src/native/FocusManager.js`: movement debounce removed. The bridge is responsible for deduplicating events, allowing two distinct fast physical presses; geometric navigation still uses active groups and `pageX/pageY`.

A mock smoke test produced two actions for `DOWN → UP → DOWN` (two physical presses) and one action for `DOWN → DOWN` without UP (duplicate). Focus also accepted consecutive fast movements. The physical `↑ ↓ ← → OK BACK` matrix, including in landscape, still depends on Android TV/a real remote.

## 10. Tests from this review and result

| Command/test | Result |
|---|---|
| `npx expo export --platform android` | Passed; Android bundle with 772 modules. |
| Babel parser of the 24 JS + `python3 -m py_compile python/ytdlp/*.py` | Passed. |
| `git diff --check` | Passed. |
| Local search failure → remote and empty result smoke | Passed; fallback happened once and empty did not call remote. |
| `RemoteControlManager` smoke | Passed; duplicated DOWN was discarded and two separate presses were preserved. |
| `FocusManager` smoke | Passed; consecutive fast movements were not discarded. |
| Stream diagnostics smoke | Passed; local error + remote HTTP 500 kept both causes. |
| Mocked Firebase configuration + RN entrypoint | Passed; persistence, derived projectId, and legacy bucket recognized. |
| HTTP search tests (3 queries) | Passed: 200/15, 200/15, and 200/0 results. |
| Real HTTP stream test | Reproduced the external service's 500; it was not hidden. |
| `./apk-generate.sh` | Passed entirely; JDK 21, Python 3.10.15, Gradle/Chaquopy, upload, and public permission. |
| `unzip -tq builds/LomaTunes-v1.0.21.apk` | Passed; no errors in the APK. |
| SHA-256 | `4a66b04221b1fe3e60cc56238fa078580b24e63c669ac24c3570e5e2b1e10cae`. |
| `npm run lint` | Still unavailable: the project does not install `eslint` (`eslint: not found`). |

## 11. Final artifact and limitations

- APK: `builds/LomaTunes-v1.0.21.apk`
- Download: `https://drive.google.com/file/d/1qK7QUth0U-AHBoUwqBFz7412jGMS-H4O/view`
- Version: 1.0.21; Android versionCode 23.
- The script confirmed the Google Drive upload, public access, and sending of the configured email.

It is still not technically correct to state that the audio was heard or that each key was exercised on hardware: this environment has no `adb`, emulator, Android TV/Google TV, physical remote, or `yt-dlp` available in the host Python. Final validation must install this APK, test a short/long song, play/pause/switching/end of queue, fill in login by D-pad, and check portrait/landscape. If the APK falls back to remote, the infrastructure that responded `yt-dlp server error: 500` will need to be fixed; the external cause is not in this project.

## 12. Review requested on 16/08/2026 — initial Home, intermittent 403, video, continuous audio, and indicator removal

This section records the third investigation and **does not replace** the previous findings. The detailed report of this review is in `reports/initial-home-http-403-fix-video-quality-audio-continuity-page-indicator-removal.md`.

### 12.1 Symptoms

- The application opened on the login screen instead of Home.
- `com.google.android.exoplayer2.upstream.HttpDataSource$InvalidResponseCodeException: Response code: 403` appeared intermittently (the same track worked on one attempt and failed on another).
- The video showed low quality (visible pixels) even with higher quality available.
- The music stopped when leaving the Player screen.
- The footer showed “Página atual: Home/Pesquisa/...”.

### 12.2 Investigation and causes

- **Opening:** `App.js` interpreted the absence of a session as “show Auth” (`isLoggedIn = !!user || guest`).
- **403:** flow mapped from the Player to the CDN. Three controllable factors were found — yt-dlp re-extraction on every replay (rate-limit trigger), a race condition that could create two audio instances, and no re-extraction after a 403 — plus an **external cause**: expo-av sends yt-dlp's `User-Agent` **duplicated** with `Util.getUserAgent(context, "yourApplicationName")` (confirmed by decompiling ExoPlayer 2.18.1's `OkHttpDataSource`). A duplicated `User-Agent` is handled non-deterministically by Google, which explains the intermittency.
- **Video:** `mediaService` requested a fixed `720p` and the selector had a 720p ceiling; without FFmpeg in the APK, the best progressive format (audio + video in the same file) must be used.
- **Audio:** `Player.js` created a local `Audio.Sound` and called `unloadAsync()` in the cleanup when leaving the screen.
- **Indicator:** `TopTabBar` rendered a fixed `View` in the footer and `App.js` reserved the space via `PAGE_INDICATOR_HEIGHT`.

### 12.3 Fixes

- `App.js`, `src/screens/Profile.js`, `src/screens/AuthScreen.js`, `src/components/TopTabBar.js`: initial Home; `Auth` became a route; “Fazer Login” navigates to `Auth`; `useFocusEffect` updates Profile; the avatar updates via `onAuthChange`.
- `src/services/mediaService.js`, `src/screens/Player.js`: audio playback centralized in a global instance (survives unmounting), `playGeneration` against races, an 8 min URL cache with invalidation, single re-extraction on 403, and masked diagnostic logs.
- `src/components/RemoteControlProvider.js`: `PLAY_PAUSE`/`STOP` with a global fallback when the Player is unmounted.
- `python/ytdlp/stream.py` + `main.py`: progressive video selector up to 1080p (`best[ext=mp4][height<=1080][vcodec!=none][acodec!=none]/...`).
- `TopTabBar` + `App.js`: complete removal of the indicator and the reserved space.

### 12.4 Tests and result

- `python3 -m py_compile python/ytdlp/*.py`, Babel parser, and `git diff --check`: passed.
- `npx expo export --platform android`: passed (772 modules).
- `./apk-generate.sh`: **BUILD SUCCESSFUL**; APK `builds/LomaTunes-v1.0.24.apk` (versionCode 26), ABIs `arm64-v8a`/`armeabi-v7a`/`x86_64`, integrity OK.
- SHA-256: `136d1ed32cd8203b32d53b5c8672659bbad034adcde35ce6d4c9ba3c5106e2f5`.
- Google Drive upload and email were interrupted by the command timeout (post-build); the APK was generated and copied normally.

### 12.5 Limitations

- Physical validation on Android TV (audio/video, repeated 403, D-pad, audio continuity) still depends on real hardware.
- expo-av's duplicated `User-Agent` is external to the project; the applied mitigation reduces the trigger (fewer extractions) and recovers from a 403 with a new URL only once.
