# LomaTunes 1.0.60 — scrolling, lyrics in Profile, and video

## 1. Problems found and investigation limits

- Each focus change made all Focusable components measure their positions again. In addition to that native work, there was a second queue-scrolling attempt after 60 ms. Old asynchronous measurements could finish after focus changed and scroll to the previous button.
- Scroll tracking stored the offset, but did not update the buttons' cached positions. Simply removing global measurements would cause navigation errors; updating those positions now follows native scroll events.
- Profile received diagnostic events continuously, including when not in focus, and redrew the cards on each event. Changing the filter also restarted the user-data query.
- In synchronized lyrics, contrast-only changes could empty line metrics without generating new layout events. Automatic scrolling could also compete with manual scrolling. In the Player, the end of a drag gesture was treated as a tap to close the lyrics.
- In Python extraction, the message `Requested format is not available` first matched the generic `not available` marker and was classified as unavailable video. Automatic extraction did not try another client when a format with audio and image together was missing.
- JavaScript extraction ended local video failures with `remoteFallback: SKIPPED`. The Player then repeated the same extraction. A URL refused by the player also had no specific recovery through another route. Previous audio was discarded before confirming application of play/seek in the video.
- Applying the switch could also mark as playing media that should remain paused. There was a second seek path in the status callback, redundant with the main loading.

**Real external observation:** the default `/api/stream` endpoint responded HTTP 500 for the known music video `gdZLi9oWNZg`. The server code is not in this package. The address effectively used in your APK may be another, via `EXPO_PUBLIC_API_URL`.

No new exported Android TV logs were provided. The causes above were verified in code and tests; it is not possible to attribute all errors seen on the device to a single one of them. Real playback remains pending device validation.

## 2. Changes implemented

### Scrolling

- Consolidation of visibility requests into 16 ms windows, discarding old focus callbacks.
- Native animation only when the button leaves the visible area; repeated destinations do not restart the animation.
- Inner lists scroll first; the outer page follows only the list's visible region.
- Cached positions follow the native offset, without measuring all buttons again on each key.
- Diagnostics in the Profile interface are grouped every 200 ms and observed only while the screen is in focus. Log recording and persistence continue working.
- Binary search for the active lyrics line, stable line callbacks, preservation of layout metrics, and a four-second pause of automatic scrolling after manual intervention.

### Lyrics

- The complete window moved to **Perfil → Configurar letras**. It includes size, contrast, romanization, search, preview, and approval.
- Appearance can be configured without playback. For lyrics selection, the menu uses the current song or the last played in this session, including after leaving a video.
- In **Gerenciar letras e versões aprovadas**, each record can also open its lyrics configuration.
- The Player updates its preferences through the existing service. Approved lyrics and appearance keep the already implemented synchronization behavior.
- The 3.5 seconds were kept. The automatic area uses up to 68% of screen height, respecting margins, instead of the previous 340 px ceiling. On a 720 px logical screen, that is approximately 490 px.
- Dragging the lyrics does not close the panel; tapping or pressing OK continues returning to the controls.

### Video

- Format error is distinguished from removed/private video. Only when a compatible format is missing does Python try the public Android client once. If the first client works, there is no second extraction.
- Attempts continue seeking streaming URLs, with audio and image in the same source. They do not download the whole music video and do not turn Topic audio into a music video.
- If local extraction fails, video can use the already existing remote API. Cancellations do not trigger that alternative.
- If the player rejects the URL or exceeds loading time, there is an attempt through the remote route, ignoring the previous cache. Recovery is limited; there is no unlimited repetition.
- YouTube page URLs, error responses, and formats explicitly without audio or image are refused before entering the cache.
- A prefetch URL is only reused when it corresponds to the resolved music video's ID.
- The audio instance is preserved until the video accepts loading and application of play/seek. Position and pause state are maintained. Failures leave diagnostics, including previous attempts.
- Logs distinguish extraction, sending to the player, native loading, and use, with operation ID and duration. A received URL is not recorded as confirmed playback.

## 3. Files modified in this update

| File | Change |
|---|---|
| `src/native/FocusManager.js` | Consolidation, geometry during scrolling, nested lists, and protection against old callbacks. |
| `src/components/Focusable.js` | Removes global measurements on each focus change, keeping layout and focused-button measurement. |
| `src/screens/Home.js` | Tracks scrolling of the page and the two horizontal lists. |
| `src/screens/Search.js` | Tracks result scrolling without redoing global measurements. |
| `src/screens/Library.js` | Tracks library scrolling. |
| `src/screens/AuthScreen.js` | Tracks authentication-control scrolling. |
| `src/screens/Player.js` | Taller lyrics, drag gesture, moved configuration, video recovery, and pause/position preservation. |
| `src/screens/Profile.js` | Lyrics menu, catalog integration, grouped log updates, and displayed version. |
| `src/components/AddToPlaylistModal.js` | Integrates the list into scroll tracking. |
| `src/components/MusicPreferencesModal.js` | Integrates the window into scroll tracking. |
| `src/components/ApprovedChoicesModal.js` | Scrolling and opening a record's lyrics configuration. |
| `src/components/LyricsPickerModal.js` | Use in Profile, configuration without a song, focus return, and Back button. |
| `src/components/LyricsView.js` | Binary search, fewer renders, preserved metrics, and manual scrolling without competition. |
| `src/services/mediaService.js` | Source validation, remote alternative for video, and last-played-song context. |
| `src/services/streamService.js` | Keeps the compatibility entry point with the same validation and remote video alternative. |
| `src/utils/streamMetadata.js` | Rejects video sources explicitly without audio or image. |
| `python/ytdlp/stream.py` | Fixes error classification and adds one client attempt for a missing format, with timings. |
| `android/app/build.gradle` | Version 1.0.60 and versionCode 62; flow and dependencies preserved. |
| `tests/audit.cjs` | Fixes the auditor base directory for execution also via `npm --prefix tests`. |
| `tests/focus.test.cjs` | Updates the lyrics test environment. |
| `tests/playback-lyrics.test.cjs` | Tests height, gestures, video recovery, initial opening in video, and pause on switching. |
| `tests/shared-sources.test.cjs` | Updates the lyrics-menu test environment. |
| `tests/scroll-video.test.cjs` | New integrated tests for scrolling, URL recovery, lyrics, and Profile. |
| `tests/test_python_stream.py` | Format errors, alternative client, and absence of retry for real restrictions. |
| `tests/package.json` | Includes the new suite in the existing execution. |
| `validation/` | Current results, static checks, and record of the external failure. |

## 4. Tests and results

- **99 JavaScript groups passed**, including cold/cache/consecutive remote search, Studio/Topic, queue and prefetch, preferences/Firebase with simulators, focus, and lyrics. Among the new tests: fast keys, delayed measurement, geometry during scroll, nested lists, cancellation, remote alternative, invalid sources, and configuration in Profile.
- **18 Python tests passed**, including muxed/HLS media selection, absence of download, romanization, and the new format recovery.
- JavaScript/JSX syntax and relative imports: **47 files passed**. Static auditor without warnings.
- `compileall`, `pyflakes`, and syntactic analysis of **7 files for Python 3.10**: passed.
- `git diff --check`: passed.
- Chaquopy origin `../../python` and correspondence between Gradle/requirements dependencies: verified. The ZIP contains the updated `python/ytdlp/stream.py`.
- Real query to the default server: **HTTP 500**, per `validation/external-video-check.txt`.
- Player tests use simulated native callbacks. They are not real ExoPlayer decoding tests or smoothness/FPS measurements on the device.

Complete results are in `validation/all-javascript-tests.txt`, `validation/python-tests.txt`, and `validation/static-checks.txt`.

## 5. Delivery and application

- Code **1.0.60**, configured build **62**.
- **APK not generated**, as you requested. There is no new APK in this delivery.
- Extract the ZIP at the root of your complete project, replacing the corresponding files, and use your usual build tool.
- The received package does not contain root `package.json`, Expo entry point, or Expo configuration. No root `package.json` was created. The `tests/package.json` file belongs only to tests.
- The existing native set was preserved. If your tool regenerates the Android folder with Prebuild, your repository's Expo configuration must maintain the native integrations already used by the project; that complete flow could not be compiled here.

## 6. Verifiable pending items in your environment

1. Confirm which `EXPO_PUBLIC_API_URL` your build uses and the streaming endpoint's health. The default address's HTTP 500 failure depends on the external service, whose code did not come in the package.
2. Test music video and audio/video switching on Android TV, including paused playback, preserved position, and expired URL.
3. Check remote-control smoothness and lyrics height at the TV's real resolution, as well as return to Profile and Firebase synchronization.

There was no adb or emulator in this environment. Real video playback is not certified by this delivery; the code paths and automated contracts described above were fixed and validated.
