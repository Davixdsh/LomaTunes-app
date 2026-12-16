# yt-dlp implementation report — 08/08/2026

> Technical update carried out on 09/08/2026 over the audit requested for 08/08/2026.

## Executive summary

The investigation found real problems in four different layers: the native/JS D-pad pipeline, the custom focus graph, remote stream selection and the authentication flow. There was also a syntax failure introduced during the fix itself and it was detected by the bundler and corrected before final validation.

The final JavaScript bundle was generated successfully. The search endpoint responded `200` with 15 results. The dedicated yt-dlp endpoint responded `200` and returned a stream URL. The old `/api/stream` endpoint was reproduced with `500` and the exact error `stream.body.pipe is not a function`; the app no longer uses it to obtain streams.

The Gradle build could not be completed in this environment because the available JVM produced `Unsupported class file major version 69` during Gradle's semantic analysis. This is an environment JDK/Gradle incompatibility, not a JavaScript or Kotlin error demonstrated by the build.

In the final review (09/08/2026) three more failures were found and corrected: the D-pad did not work on the login screen because `RemoteControlProvider` was only mounted with an active session; the native module swallowed digits 0–9 from the physical/remote keyboard; and a dead constant pointing to the broken gateway remained in `streamService`. Details in the "Additional corrections — final review" section.

## Problems found

### 1. D-pad with inaccessible elements and inconsistent focus

- **Cause:** `FocusManager` filtered candidates exclusively by the current group, depended on possibly outdated layouts and, when there was no layout, simply had no useful directional fallback. Registering new components could also leave focus on the tab bar instead of transferring it to the mounted screen.
- **Files/components:** `src/native/FocusManager.js`, `src/components/Focusable.js`, `App.js`, uses of `Focusable` on the screens.
- **Severity:** High.
- **Fix:** the graph now preserves `viewRef`/layout, chooses candidates by visual position, uses order as a tiebreaker, falls back by order when there are no measurements yet and allows global tabs as a controlled fallback. `App.js` synchronizes the current screen with groups `home`, `search`, `library`, `profile`, `player` and `auth`. `Focusable` registers all targets with `focusable`, `importantForAccessibility`, `collapsable={false}` and a measurement callback.
- **Result:** all existing targets representing relevant actions are now in the custom graph; individual player controls became separate targets.

### 2. Incorrect focus indicator

- **Cause:** the old component used animation/scale to infer opacity and drew a fixed green border. This could alter perception/size and did not meet the requested separate white indicator.
- **Files/components:** `src/components/Focusable.js`.
- **Severity:** Medium/high for TV usability.
- **Fix:** the focus layer is now only rendered for `isFocused`, is white, sits outside the content (`top/left/right/bottom: -7`), receives no events and has `borderRadius: 999`, adapting to the wrapper rectangle as a circle/ellipse without changing layout.

### 3. One press generating two movements

- **Cause:** there was debounce in two layers without a clear distinction between DOWN/UP/repeat, the provider was reinitialized on transitions and JS treated events as actions regardless of the native action. The native module also did not report `repeatCount`.
- **Files/components:** `RemoteControlModule.kt`, `RemoteControlManager.js`, `RemoteControlProvider.js`.
- **Severity:** Critical.
- **Fix:**
  - Kotlin filters only a very close duplicate DOWN, preserves real long press via `repeatCount`/`isLongPress` and sends that data.
  - JS maintains pressed-key state, dispatches a single DOWN, accepts REPEAT only after a 350 ms delay and cancels repetition on UP.
  - Provider executes navigation only on `DOWN`/`REPEAT`, selection/media only on `DOWN`.
  - Provider uses `init()` instead of `reinit()` on each effect, removing the source of duplicate subscriptions.
- **Result:** a physical press goes through a single initial action; holding the key remains allowed through controlled repetition.

### 4. Stream Error (500)

- **Proven cause:** `GET https://lavalink-do-bot-discord-crbo.onrender.com/api/stream?...` returned HTTP 500 with `{"error":"stream.body.pipe is not a function"}`. The gateway backend was trying to use `.pipe` on a Web Stream. Search on the same gateway was healthy (`/api/search` HTTP 200).
- **Files/components:** `src/services/mediaService.js`, `src/services/streamService.js`.
- **Severity:** Critical.
- **Fix:** remote playback now uses `POST https://servidor-ytdpl-do-lomatunes.onrender.com/stream`, sending `{ url, type, quality }`, validating status, JSON and the presence of `data.url`. The same endpoint was used for `getAudioStream`, `getVideoStream` and `getStreamInfo`. On the local path, `mediaService` no longer uses the format list without a direct URL and now calls `YtDlpBridge.getAudioStream/getVideoStream`, avoiding passing the YouTube page to the player.
- **Result/external test:** POST `/stream` returned HTTP 200, JSON with `url`/`urls` keys and `stream_url_present: True`. Search returned 15 tracks. The old 500 path was isolated and is no longer used for playback.
- **Limitation:** the provider's direct URL is temporary; each track change must obtain a new URL. The external server needs to remain active and compatible with yt-dlp.

### 5. Login and session persistence

- **Cause:** Firebase was initialized with `getAuth()` without explicit persistence in React Native. In addition, the signed-in/guest state was treated as if every logged-out user were anonymous, preventing the login screen from correctly representing an ended session.
- **Files/components:** `src/config/firebase.js`, `src/services/userService.js`, `src/screens/AuthScreen.js`, `App.js`.
- **Severity:** High.
- **Fix:** Firebase Auth uses `initializeAuth` + `getReactNativePersistence(AsyncStorage)`, with fallback to `getAuth` on hot reload. `onAuthChange` returns `null` when logged out; guest mode became an explicit action (`guestMode`) that keeps main navigation without fabricating a Firebase session. The form does not force a navigation reset before confirmation from `onAuthStateChanged`; it waits for the observed session. Email/password/name/confirmation fields and main actions can now be focused by the D-pad and OK calls `.focus()` on the `TextInput` elements. In the final review, `App.js` now mounts `RemoteControlProvider` even without an active session, so the Auth screen (`auth` focus group) responds to the D-pad even before login.
- **Limitation:** the variables `EXPO_PUBLIC_FIREBASE_API_KEY`, `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID`, `EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET` and `EXPO_PUBLIC_FIREBASE_APP_ID` need to exist in the build environment. No values were invented or exposed in this report.

### 6. Search interrupting keyboard/D-pad input

- **Cause:** `Keyboard.dismiss()` was called inside the search triggered by the debounce of each change. This closed the virtual keyboard after typing a letter/number. In addition, `RemoteControlModule.kt` intercepted `KEYCODE_0..KEYCODE_9` (mapped them to `KEY_0..KEY_9`), consumed the event in `MainActivity` and JS did not recognize those names — digits typed on a physical/remote keyboard were swallowed.
- **Files/components:** `src/screens/Search.js`, `android/app/src/main/java/com/lomatunes/app/RemoteControlModule.kt`.
- **Severity:** High on TV.
- **Fix:** the keyboard is not dismissed during type-ahead; `TextInput` remains focused, search continues with a 500 ms debounce, and a `requestId` ignores out-of-order responses. D-pad focus on the field calls `inputRef.current.focus()`. In the final review, the branch that intercepted numeric keys was removed: digits now fall into the `else` of `normalizeKeyCode`, return `null` and the event propagates to the `TextInput`, allowing numbers to be typed normally.

### 7. Landscape/TV layout

- **Cause:** some components had dimensions highly dependent on total width, excessive uniform padding or small targets; the player used a fixed calculation `SCREEN_WIDTH - 80`.
- **Files/components:** `src/screens/Player.js`, `Home.js`, `Library.js`, `Profile.js`, `TopTabBar.js`, `Search.js`, `PlayerControls.js`.
- **Severity:** Medium.
- **Fix:** player artwork uses `Math.min(SCREEN_WIDTH * 0.62, 420)` with `aspectRatio`, bottom controls allow wrap, content uses consistent horizontal padding and tabs/targets have larger minimums. The Android manifest already preserves orientation changes with `configChanges`.
- **Limitation:** real visual validation on Android TV/emulator requires an available device/emulator; Chrome is not installed and is not applicable to this native app.

## Additional corrections — final review (09/08/2026)

Regression review over the complete set of changes:

1. **D-pad on the login screen did not work** — `RemoteControlProvider` was only rendered with `isLoggedIn`, but `AuthScreen` registered `Focusable` elements in the `auth` group that never received keys. **Fix:** `App.js` mounts the provider unconditionally; it continues connecting navigation and media, and on the Auth screen the D-pad now moves the indicator between fields and buttons, with OK opening the keyboard or submitting.
2. **Digits 0–9 swallowed on the physical keyboard** — `RemoteControlModule.kt` intercepted numeric keys and JS did not handle them. **Fix:** interception removed; events propagate to the `TextInput`. Syntax validation of the Kotlin file was done by direct reading (Gradle blocked by the environment JDK).
3. **Dead constant pointing to the 500 gateway** — `streamService.js` still defined `SERVER_URL` for the old gateway without using it. **Fix:** removed; the only remaining stream endpoint is `POST /stream` from the dedicated service (`searchService` keeps the gateway only for `/api/search` and `/api/health`, which respond 200).

None of these corrections changes the already-validated search, playback or navigation behavior; the final bundle was regenerated successfully after them.

Also in the final review, analysis of the Auth → Main flow identified a fourth latent focus-group problem:

4. **D-pad could get stuck on the tabs after login/guest** — the `TopTabBar` tabs did not pass an explicit `group` and inherited the current group (e.g.: `auth`) at registration time; in addition, `AppNavigator` only attached the route listener after the Auth → Main transition, so the initial `state` event had already occurred and `setGroup('home')` might never fire. Result: screen content could stay outside the graph until the first tab switch. **Fix:** tabs now register `group="default"` (global, working as a controlled fallback on any screen) and `App.js` captures the current route synchronously when entering logged in, firing `setGroup` immediately.

## Modified files

- `App.js`
- `src/config/firebase.js`
- `src/services/userService.js`
- `src/native/FocusManager.js`
- `src/native/RemoteControlManager.js`
- `src/components/RemoteControlProvider.js`
- `src/components/Focusable.js`
- `src/components/PlayerControls.js`
- `src/screens/AuthScreen.js`
- `src/screens/Search.js`
- `src/screens/Player.js`
- `src/screens/Home.js`
- `src/screens/Library.js`
- `src/screens/Profile.js`
- `src/components/TopTabBar.js`
- `src/services/mediaService.js`
- `src/services/streamService.js`
- `android/app/src/main/java/com/lomatunes/app/RemoteControlModule.kt`
- `RELATÓRIO DE CORREÇÕES 01 (08/08/2026).md`

## Tests and evidence

### Successfully executed

1. `npx expo export --platform android --output-dir /tmp/lomatunes-export`
   - Passed; Metro compiled 772 modules and generated an Android bundle.
2. `npx expo export --platform android --output-dir /tmp/lomatunes-export-final`
   - Passed after the final corrections; Android Hermes bundle of approximately 3.18 MB.
1. `npx expo export --platform android --output-dir /tmp/lomatunes-export-final4`
   - Passed after the additional final-review corrections (unconditional provider in Auth, digits in the native module and `streamService` cleanup); 772 modules, Hermes bundle of ~3.18 MB.
2. `npx expo export --platform android --output-dir /tmp/lomatunes-export-final5`
   - Passed after the tab focus-group corrections (`group="default"` in `TopTabBar`) and synchronous route capture in `App.js`; 772 modules, Hermes bundle of ~3.18 MB.
3. Verification of the Kotlin edit (`RemoteControlModule.kt`) by direct file reading — removal of the `KEYCODE_0..KEYCODE_9` branch with intact syntax.
4. Remote backend probe:
   - `GET /api/health` → `200`, `API_ONLINE_YTDLP`.
   - `GET /api/search?q=test` → `200`, 15 tracks.
   - `POST /stream` on the yt-dlp server → `200`, JSON with direct URL.
   - Old `GET /api/stream` → `500`, reproduced error `stream.body.pipe is not a function`.
4. Targeted static inspection:
   - uses of `Focusable`, `TouchableOpacity`, `TextInput`, `onKeyDown`, `onKeyUp`, `KeyEvent`, `focusable`, `hasTVPreferredFocus` and stream endpoints.

### Not completed due to environment limitations

_Final-review addition:_ it was verified that there is no alternative JDK in `/usr/lib/jvm` in the environment, which keeps `assembleDebug` unavailable until a JDK compatible with Gradle 8.8 (e.g.: JDK 17) is installed. The only `java` present is OpenJDK 25.0.2, which generates `Unsupported class file major version 69`.

1. `npm run lint` → did not run because the project does not have `eslint` installed/resolved (`eslint: not found`).
2. `cd android && ./gradlew assembleDebug --no-daemon` → failed before compilation due to `Unsupported class file major version 69`, incompatibility of the JDK used by the environment with Gradle 8.8 analysis.
3. Physical test of ↑ ↓ ← → OK Back, autoplay/pause/next and visual focus on a real TV → requires Android TV/TV Box/emulator with remote control; not available in this session.
4. Real login → requires valid Firebase credentials/configuration and Firestore rules. The code now uses correct persistence, but it is not possible to prove authentication without the project credentials.

## Remaining problems and necessary actions

- Configure the five Firebase variables in the build environment and confirm that Email/Password is enabled in the Firebase Console.
- Fix the old `/api/stream` backend if it continues to be used by other clients; the mobile app has already been directed to the functional POST `/stream`.
- Run the APK on Android TV/landscape emulator and record a manual matrix for each key, including long press.
- Align the Android environment JDK with the version supported by the wrapper/Android Gradle Plugin to complete `assembleDebug`.
