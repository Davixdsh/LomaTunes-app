# LomaTunes — fixes and validation

Date: 05/11/2026. The code was fixed and validated in controlled tests. The delivery **is not equivalent to final approval on Android**: it was not possible to generate the APK or test with the real server/device.

## 1. Problems proven in the analysis

- **Discarded metadata:** `normalizeTrack` produced another object without `channel`, `channelTitle`, and `uploader`; source classification looks for these fields. Search could find Topic and lose the evidence before validation.
- **Incomplete contracts:** normalization ignored `url` and nested `info`/`data.tracks` metadata. These formats now have tests. Without a capture from the real server, it is not possible to state which format it delivered in previous tests.
- **Artist confused with channel:** Python uses the channel in the `artist` field. A name such as `BTS – Topic` could become the entire expected artist and not match `BTS`. Resolution removes the Topic suffix from the query.
- **Topic/formatting:** classification only recognized ASCII hyphen; searches with em dashes or without a hyphen did not receive the same treatment.
- **Local search before remote:** it occurred whenever the native module was available. Kotlin uses a single executor and new operations can cancel the previous one. This was confirmed in code, but the cause of the reported local errors **was not proven**, because there are no device logs in the ZIP.
- **Typing race:** `requestId` only changed when debounce started the next search. A previous response could be accepted after the user had already changed the term.
- **Incomplete clearing:** clear buttons did not clear `queryRef`/`latestResultRef`, allowing old reapplications when regaining focus.
- **Renewal ignored by prefetch:** audio and video consulted prefetch even with `cacheInvalidated=true`. They also used the boolean “some entry was removed” as intent to renew, although the resolved URL may have another key.
- **Refresh/cache:** the streams service did not update its cache when `useCache=false`; search also did not store a bypass result. A refresh should ignore the old read and replace the stored value.
- **Diagnostics:** the screen recorded “resultados exibidos” immediately after `setResults`, without list confirmation. There were no CACHE/REFRESH categories or automatic ID per operation. `reloadLogs` discarded entries not yet persisted; Python measured steps with a wall clock.
- **Home:** Firestore failures were returned as empty lists without error, preventing distinguishing an update failure from a valid empty response.

**Visual investigation limit:** there are no exported logs, remote-response capture, or root navigation code. Therefore, the exact cause of the “only appears after going back” symptom was not reproduced with the real backend/device. The proven defects were fixed and the remote → normalization → screen state path was tested. This does not prove that another native or navigation cause does not exist.

## 2. Files modified

| File | Change |
|---|---|
| `src/services/searchService.js` | Remote by default; local only when explicit; URL/metadata and nested-format normalization; rejection of invalid envelopes/errors; timeout includes body reading; uniform cache and remote presentation; refresh replaces cache; correlated instrumentation. |
| `src/screens/Search.js` | Invalidation when typing; complete reference clearing; result copies; preservation during loading; focus/discard logs; confirmation via FlatList visibility; refresh button accessible to D-pad and pull-to-refresh. |
| `src/services/audioSourceService.js` | Preserves channel evidence; Topic variations; artist cleanup; common validation of its own origin; tolerance for title markers; deduplicated evaluation by candidate/metadata; safe reuse of query cache; times and reasons by candidate/strategy. |
| `src/services/diagnosticsService.js` | CACHE/REFRESH; propagated IDs; partial times; preservation of pending logs on reload; persistence-failure warnings; additional credential redaction in URLs/texts. |
| `src/services/mediaService.js` | Ignores prefetch when the URL must be renewed; excludes old entry before renewing; tracks storage and player use; distinguishes cancellation from retry; monotonic time/sanitized URL logs. |
| `src/services/streamService.js` | Identified cache hit; bypass invalidates old entry and successful extraction updates the cache. |
| `src/screens/Player.js` | Retry forces renewal regardless of removal return; prefetch ignored in that case; renewed video load confirmation and sanitized logs. |
| `src/services/musicService.js` | Propagates song/mix loading failures so Home does not record an empty update as success. |
| `src/screens/Home.js` | Home's own update events, including failure and confirmation of applying both data sets to state. |
| `src/screens/Profile.js` | Separately identifies the diagnostics snapshot update. |
| `python/ytdlp/main.py` | Times measured with `time.monotonic()`. |
| `python/ytdlp/search.py` | Playlist limit in extraction; enrichment time; enrichment failures without potentially sensitive raw message. |
| `python/ytdlp/stream.py` | Monotonic measurement of video file acquisition time. |
| `android/app/build.gradle` | Next version configured as `1.0.53`, `versionCode 55`; build flow and sourceSets preserved. |

Added `tests/regression.cjs`, `tests/test_python_search.py`, `tests/package.json`, `tests/package-lock.json`, this report, and the results in `validation/`. The ZIP omits generated Python caches and the temporary comparison repository.

## 3. Implemented behavior

### Studio and performance

Approval uses preserved metadata and combines channel, artist, title, duration, and variation. Score thresholds and blocks on unrequested alternative versions were maintained. Channel matching does not accept merely containing the artist's name: channels such as `BTS fans - Topic` are rejected.

The Topic track itself goes through the common evaluator, without automatic rejection for having the same original ID or artificial fixed confidence of 100. A strong Topic source ends the strategy early. Valid queries can be reused; the same candidate with the same metadata is not scored again across strategies. Duration uses seconds for yt-dlp results; Lavalink's `info.length` is explicitly converted from milliseconds.

### Search and interface

`searchTracks()` uses remote directly; `forceLocal:true` or `engine:'local'` preserve manual diagnostics. There is no automatic local fallback. Cache and new response return the same contract, with new arrays/items, channel, and URL preserved. An old response is discarded as soon as the term changes, including during debounce.

The service records delivery; the screen records updated state; FlatList records visible items. These three milestones are not treated as equivalent. Valid empty search also has its own confirmation. Previous results remain during the next request.

### Separate updates

- **Search:** ↻ button and gesture query again, ignore cache reading, replace its content, and apply the response on screen.
- **Media URL:** bypass invalidates the previous entry and prevents prefetch reuse in that attempt. The ID follows the URL until player load confirmation. Storing a URL is not recorded as completed playback.
- **Home/Firestore:** response is validated; failure keeps error evidence; confirmation happens after both states are applied.
- **Diagnostics:** updating the snapshot does not trigger search/download; reloading persistence preserves records still in memory.
- **Identified sources:** `force` remains available to ignore the identification cache and the cache of queries used in that identification.

## 4. Tests and results

### Automated JavaScript/React: 12 groups passed

1. Parsing of all 35 JS/JSX files and existence of static relative imports.
2. Direct remote; metadata; cold search, cache, second cold search, and refresh replacing cache.
3. Invalid errors/envelopes and Lavalink nested contract.
4. Manual local, without reusing another mechanism's cache.
5. Five Topic name variations, exit after first strong search, and positive cache.
6. Origin with `artist: 'BTS – Topic'` accepted without any additional search.
7. Rejection of live, cover, remix, instrumental, improper channel, distant duration, and incompatible title.
8. Video resolution searches regular YouTube, separately from audio.
9. **Search screen mounted in React:** cold search → cache → another cold term → refresh, without remounting/navigating; FlatList `data` receives each response.
10. Concurrent responses: discard during debounce and out-of-order arrival; previous list preserved while another search loads.
11. URL renewal replaces cache and is delivered to the simulated audio instance, ignoring old prefetch.
12. Log IDs and persistence; reload keeps pending entries; sensitive parameters hidden.

Network, native modules, and React Native host components are simulated. Mounting uses real React and react-test-renderer. The list visibility callback is controlled by the test: **it is not visual proof on Android**.

### Automated Python: 4 tests passed

Flat metadata avoids redundant extraction; enrichment only when channel is missing; query with accents/`&` is encoded and limited; empty query is rejected. yt-dlp is simulated in these tests; there is no real search for known songs.

### Static checks

- JS/JSX syntax: 35 files passed by Babel.
- `python3 -m compileall -q python`: passed on the environment's Python 3.12. The runtime configured in the APK is Python 3.10; it was not run here.
- `git diff --check`: passed.
- Static relative imports: existing. Complete installation of app dependencies was not verifiable without root `package.json`/lock; isolated test dependencies were installed.
- The Chaquopy path `../../python`, relative to `android/app`, points to the delivered Python folder. No public Kotlin bridge signature was changed. This is code inspection, not proof of APK packaging.

### Repeating the tests

At the project root, with Node compatible with Babel 8 (Node 24 was used):

```bash
npm ci --prefix tests
node tests/regression.cjs
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
python3 -m compileall -q python
git diff --check
```

Tests are isolated in `tests/`: its package.json does not replace the app's missing package.json. Outputs recorded in `validation/javascript-tests.txt` and `validation/python-tests.txt`.

## 5. APK and compatibility

- **Build not completed.** The existing `./gradlew assembleRelease --console=plain` flow was run, without replacing scripts.
- The wrapper failed obtaining `https://services.gradle.org/distributions/gradle-8.8-all.zip` with `java.net.SocketException: Network is unreachable`. Output in `validation/build-release.txt`.
- The received ZIP contains `src/`, `python/`, and `android/`, but not `package.json`, root lock, app entry point, or Expo/Metro configuration. No dependency versions were invented to try to reconstruct a different project.
- No usable Android SDK/adb/emulator was located. Kotlin/Chaquopy/ExoPlayer/Expo Prebuild had no real compilation or execution in this session.
- **APK:** there is no produced file; binary name/path/size do not apply.
- **Metadata prepared in code:** version `1.0.53`, build `55`. Before running Expo Prebuild in the complete project, sync these values with its Expo configuration, absent from this package, to avoid overwriting.
- Expected path after a successful build in the complete project: `android/app/build/outputs/apk/release/app-release.apk`. That file does not exist in this delivery.
- Effective inclusion of Python modules can only be confirmed by inspecting the APK after a successful build. Original sourceSets were preserved.

## 6. Pending items for final approval

1. Integrate the delivered folders into the complete project, provide the original dependencies and an Android environment with Gradle access.
2. Capture logs and real server responses; confirm the source and contracts it actually returns. The local error's cause remains pending, although it no longer participates in default search.
3. Repeat on device tests A–G: known official songs, cold search/cache/consecutive terms, refresh, expired URL, and real playback.
4. Check audio/video switching and preserved position, 720p–2K video, prefetch of the next three tracks, queue/D-pad, and Profile scrolling. These mechanisms were preserved and inspected, but did not receive device approval.
5. Confirm persistence after closing/reopening the Android process, Python packaging, and cancellation behavior under native concurrency.
6. Generate and install the release, inspect its contents, and record the binary's real name, size, and version.

The complete criterion requested by the user remains pending until these validations and the build. Controlled tests confirm the described code fixes, without certifying unexecuted external or native behavior.
