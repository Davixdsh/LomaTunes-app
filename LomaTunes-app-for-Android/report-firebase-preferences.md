# LomaTunes — approved versions, Firebase, and preferences

Update dated 06/11/2026 on top of the last streaming ZIP. Prepared Android version: **1.0.57 / build 59**. This report describes the current delivery; previous reports document the earlier stages.

## Implemented

In the Player, open **VERSÕES / GOSTOS**. Listen to a song in Audio mode before approving its version. The screen uses the source that was effectively loaded by the player, avoiding approving a different candidate that has just entered the cache.

- **Aprovar estúdio:** stores the correct video's ID and stable link. Subsequent resolutions of that song consult the preference and reuse the approved version without repeating the automatic search.
- **Rejeitar estúdio:** excludes that ID from audio candidates for the same song and account. It removes a previous approval of that ID, invalidates audio/prefetch caches, and allows searching for another recording. The music-video resolver remains independent: the video rejected as studio can still be used as a music video. Rejecting while a music video is playing does not switch its playback to audio.
- **Desfazer:** it is possible to return to automatic selection and allow each rejected version again.
- **Gostei / não recomendar:** prioritizes or excludes the song from automatic recommendations. Manual search remains available. The future remainder of the queue is recalculated, preserving the current track and previous history.
- **Readiness:** the Player shows whether audio and music video have reusable URLs, are preparing, or failed. A ready URL does not mean the whole file is downloaded or guarantee instant buffering.
- **Optional data saver:** prepares only audio in the background; music videos are resolved when video is chosen. It comes disabled: the default continues preparing audio and music video for the current track and the next three.
- **Performance:** Perfil → Diagnóstico e Logs shows the last measurement and the median of up to 20 samples per step: remote search, studio identification, yt-dlp extraction, initial audio buffer, and total until audio starts. These are independent samples, which may belong to different tracks; they are not summed as a single playback. Failures do not enter the success samples.

**Without a shutdown timer**, as requested.

## Existing database

I reused the Auth/Firestore initialization from `src/config/firebase.js`, without creating another Firebase project or another login implementation. Documents are in:

```text
users/{uid}/MusicPreferences/{musica_normalizada}
users/{uid}/MusicPreferences/player_settings
```

The song key combines normalized artist and title. The document contains `approved`, `rejectedAudioIds`, `feedback`, `offsets`, `dataSaver`, and `updatedAt`. Approval stores `https://www.youtube.com/watch?v=VIDEO_ID`, never a temporary streaming URL with access parameters. yt-dlp continues extracting the playback URL when necessary.

Decisions are **personal, per account and song**. A rejection does not block the video for all users. In guest mode, preferences stay only on the device; they are not sent to a fictitious user or automatically transferred to another account.

Changes are stored locally before synchronization. Without a connection or with a permission error, they remain applied on the device and appear as pending. Pending actions survive restart and are reapplied on top of the most recent document in a Firebase transaction. New actions during a successful transaction go in another batch. Failures do not create a retry loop. There is an explicit action to try synchronizing again. Reads/actions wait a limited time for the cloud to avoid blocking the interface indefinitely.

**Rules:** I included `firebase/music-preferences.rules.txt` to merge inside `match /databases/{database}/documents` in the existing rules. The snippet restricts documents to the authenticated user themselves. It does not replace profile, history, or playlist rules. It was not published, nor validated with the Emulator or your real Firebase. If your current rules do not allow this subcollection, synchronization will remain pending until the corresponding permission is included. Local saving will continue working.

## Audio/music-video synchronization

I included only an **optional manual adjustment**, without depending on a recognition tool or a public alignment database. When both sources are identified, the ±1-second buttons allow saving the music-video intro offset. Positive means the song starts later in the music video; negative means earlier.

The value is saved for the **exact pair of audio + video IDs**, limited to ±120 seconds. A version switch does not inherit alignment from another pair. The default is zero, maintaining the 2-second backoff that already existed in switching. Asynchronous updates do not overwrite an adjustment still being edited. Without a saved adjustment, switching does not perform a new search of both sources just to calculate the seek.

This does not automatically identify editing differences, cuts, musical tempo, or versions with different durations. Those cases still require user testing and adjustment.

## Proven problems and fixes

1. The previous base selected sources automatically, without persisting personal decisions about versions. A single approval/rejection policy was integrated into the existing audio resolver.
2. A prefetch extraction response could finish after its window was canceled and write the `ready` state again. There is now a session check after extraction and before publishing the result. The test reproduces rejection during extraction and confirms that the old URL does not reappear.
3. When discarding late responses, preparing states also need to be released. Cancellation now marks them as canceled, allowing a subsequent window to prepare the track again.
4. Identification/prefetch caches did not separate decisions by account. Their keys now include the authenticated/guest scope. The most recent decision is checked again before creating the audio player, preventing use of a version rejected during extraction.
5. Already evaluated results are only reevaluated when the rejection list changes during a search. An approved preference skips the automatic search; automatic sources continue passing through the previous studio criteria.

It was not demonstrated here that all real recordings will be classified correctly. User approval offers a persistent, reversible choice; automatic recognition still depends on metadata and source availability.

## Files changed in this delivery

| File | Change |
|---|---|
| `src/services/musicPreferencesService.js` | New local storage, transactions in the existing Firebase, separation by account, version decisions, feedback, alignment, and data saver. |
| `src/components/MusicPreferencesModal.js` | Preferences screen with scrolling, remote-control focus, undo, and synchronization state. |
| `src/components/PlaybackReadiness.js` | Readiness indicators and URL validity updates. |
| `src/utils/playbackAlignment.js` | Bidirectional alignment calculation, preserving the existing backoff. |
| `src/screens/Player.js` | Integration of controls, data preference, alignment, and queue/rejected-audio updates. |
| `src/screens/Profile.js` | Performance summary inside the existing Diagnostics. |
| `src/services/audioSourceService.js` | Application of choices, audio-only exclusion, cache by account, validation against recent decisions, and identification times. |
| `src/services/mediaService.js` | Effectively loaded source, final rejection check, and extraction/buffer measurements. |
| `src/services/prefetchService.js` | URLs by account, data saver, invalidation, and protection against canceled responses. |
| `src/services/recommendationService.js` | Feedback applied to existing recommendation sources. |
| `src/services/diagnosticsService.js` | Summary of existing measurements, separated by step. |
| `src/services/searchService.js` | Explicit identification of the completed remote-search performance sample. |
| `firebase/music-preferences.rules.txt` | Rules snippet to merge, without automatic publication. |
| `android/app/build.gradle` | Version 1.0.57, versionCode 59. |
| `tests/preferences.test.cjs` | 16 new regression groups, including mounted React screen, persistence, concurrency, and performance. |
| `tests/regression.cjs` | Support for the new modules in controlled tests, without changing their previous checks. |
| `tests/package.json` | Includes the new suite in the existing test command. |
| `validation/` | Test results and this stage's patch. |
| `report-firebase-preferences.md` | This report and application instructions. |

No Python or Kotlin file was changed in this stage. The existing Chaquopy, yt-dlp, and ExoPlayer integration paths were preserved.

## Tests run

| Check | Result |
|---|---|
| Previous JS/React regressions | 12 groups passed; includes search without cache, cache, consecutive queries, and refresh. |
| Music, queue, and streaming | 21 groups passed; includes preparation of the current + next three pairs. |
| Focus | 9 groups passed; audit includes the new controls. |
| Preferences/Firebase/alignment/UI/performance | 16 groups passed. |
| Python | 4 tests passed. |
| JS/JSX syntax and relative imports | 42 files checked. |
| Static JS audit | Zero occurrences under the configured rules. |
| Python syntactic compilation and pyflakes | Passed. |
| `git diff --check` | Passed. |

Total: **58 JavaScript/React groups and 4 Python tests**. Outputs in `validation/`. The tests use controlled network, Firebase, and native-module responses. They do not replace tests of the real server, real Firestore, security rules, native buffer, or Android device.

## APK and limitations

`bash ./gradlew :app:assembleRelease --no-daemon` was attempted via the existing wrapper. Execution failed downloading Gradle 8.8 with `java.net.SocketException: Network is unreachable`, before compilation. The received package also does not contain the root `package.json`, the Expo entry point, or its complete configuration, needed to compile the complete app. I did not create another root package to work around this.

**No new APK was generated:** APK path, name, and size do not apply. The version prepared in the code is 1.0.57/build 59. ADB is not available; there was no installation or real test on TV/emulator. It was not possible to confirm final packaging of the Python files in a new APK.

## How to apply and validate in your project

1. Extract the ZIP at the root of your complete project, replacing the corresponding files. Keep your root `package.json`, lockfile, `.env`, entry point, and Expo configuration. `tests/package.json` is only the test environment and does not replace the app package.
2. Merge the Firebase snippet into the existing rules if the new subcollection is not yet authorized. Test with two accounts to verify that one does not access the other's preferences.
3. If running Expo Prebuild, also adjust the version in the Expo configuration to 1.0.57/build 59 beforehand, so as not to regenerate old metadata.
4. In the player, approve a heard version, close/reopen, and play again; check reuse. Reject another version, check its exclusion only in audio, and test undo.
5. Test offline/reconnection, account switching, synchronization on another device, audio/music video in the middle of the track, and the next three queue pairs.
6. Check the manual adjustment for a pair with a known intro and confirm that another pair does not inherit that value. Test data saver enabled and disabled.
7. Compile through your repository's usual flow and validate focus, queue, lyrics, Profile, and Diagnostics on the TV.

## Suggested next improvements

- A central list of all approved/rejected versions, with search and undo without opening each song.
- Recover queue and position after closing/reopening the app, asking the user whether they want to continue.
- Lyrics size, contrast, and distance settings for different TVs.
- Optional volume normalization between songs, with real player support and measurement before enabling by default.
- Navigation by album and year, when there is sufficient metadata, preserving the current search.

These additional suggestions were not implemented in this delivery.
