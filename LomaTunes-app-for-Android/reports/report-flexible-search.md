# LomaTunes — flexible search and code review

Prepared version: **1.0.55 / build 57**. This update replaces the restrictive policy described in `report-music-queue.md`. The previous focus, queue, prefetch, concurrency, and studio-resolution fixes were preserved.

## Why results could disappear

The previous code required explicit musical evidence before presenting any result. Valid videos that arrived with only title, artist, ID, and URL were discarded. This is a proven defect in the presentation flow; no server/device capture was received to confirm that it was the only cause of the reported case.

## New behavior

- Public search **orders by musical preference**, instead of requiring musical proof as a condition to appear.
- Topic, musical category, and other explicit metadata have priority; markers such as official audio, official video, lyrics, and VEVO help order candidates without complete proof.
- Results with incomplete metadata continue to appear. Interviews, podcasts, gameplay, and other identifiable content stay below musical and unknown candidates, but are not eliminated from search.
- If the provider only returns regular videos, they can still appear. There is no longer a barrier that turns an entire valid response into an empty list for lack of classification.
- Ordering is stable: results with the same score keep the provider's order.
- Cache and new response go through the same routine. The remote response considers up to 50 results before ordering and applying the screen limit, so as not to cut a song before promoting it.
- Merely probable results **do not automatically receive `isMusicTrack: true`**. Uncertainty does not become false confirmation in persistence.
- Recommendations also accept incomplete metadata, preserving exclusion of clearly non-musical markers and queue deduplication.

Studio identification remains an independent, more demanding step. Loosening presentation does not turn any found video into a studio audio source. The internal ordering bypass used by resolvers remains available.

## Errors and dead code fixed

The audit went through the **38 JS/JSX files** in `src/`:

- Removed unreachable `return` after the player recovery attempt's return.
- Removed unused timers/instants in Player and MediaService.
- Removed `cacheInvalidated` variables whose value was not used, **keeping the invalidation calls and their effects**.
- Removed the Home user state that was never read; the user query used to load data continues to exist.
- Removed the private `joinCredits` function and the unused locals `pool`, `joined`, and `artistConfirmed` in MusicBrainz identification. The returned `artistConfirmed` property was preserved.
- Removed `runningTask`, which was only written, with no consumers.
- Removed unused imports in RemoteControlProvider, MediaService, and TrackIdentificationService.
- Removed three unused Python imports (`os`, `sys`, `json`) in `python/ytdlp/download.py`.
- Removed the negative TTL branch that was no longer used, since fallbacks are no longer stored in the source cache.
- Fixed comments/logs that still claimed use of original audio when playback already refused unconfirmed sources.

## Consolidated duplications

- The repeated URL-expiration extraction rules, previously in MediaService, StreamService, and PrefetchService, moved to `src/utils/streamMetadata.js`.
- The repeated player-header normalization, previously in two services, moved to the same helper.
- The search presentation flow now calculates ordering, item copying, and counting only once per response. Cache and remote reuse this function, without repeating filters and building several lists for logs.

The services' public APIs were not removed. The coexistence of the media and streams services was preserved, because they have distinct public contracts; only equivalent helpers were unified.

## Files in this stage

- `src/services/musicContentPolicy.js`: separates strong proof from preference/ordering and candidacy for recommendations.
- `src/services/searchService.js`: flexible presentation, cut after ordering, and presentation routine without repeated calculations.
- `src/services/recommendationService.js`: allows candidates without complete metadata.
- `src/utils/streamMetadata.js`: new shared expiration and headers helper.
- `src/services/mediaService.js`, `src/services/streamService.js`, `src/services/prefetchService.js`: use the shared helper; removal of the unused snippets found.
- `src/screens/Player.js`, `src/screens/Home.js`, `src/services/artistService.js`, `src/services/trackIdentificationService.js`, `src/components/RemoteControlProvider.js`: cleanup and fixes described above.
- `src/services/audioSourceService.js`: dead-branch cleanup and documentation/log fixes, without loosening studio selection.
- `python/ytdlp/download.py`: import cleanup.
- `android/app/build.gradle`: version 1.0.55/build 57.
- `tests/audit.cjs`: new ESLint audit for unused code, undefined references, duplicate keys/arguments/conditions, unreachable code, and other selected rules.
- `tests/music-queue.test.cjs`, `tests/regression.cjs`: updated expectations and regressions for the flexible policy, including a mounted screen without explicit musical marking.
- `tests/package.json` and lock: isolated audit dependency and updated test command. The app root package.json is not in this ZIP and must not be replaced by the tests one.

## Tests and checks

- **12 previous JavaScript/React groups passed**, including mounted Search screen, cold search without explicit musical marking, cache, and consecutive terms.
- **15 music/queue groups passed**. They include the four new cases: absence of metadata does not empty search; a song beyond the old cut is promoted; recommendations accept incomplete metadata; shared helpers preserve expiration and headers.
- **9 focus groups passed**.
- **4 Python tests passed**; Python syntactic compilation passed.
- ESLint audit of the 38 files: **zero occurrences under the configured rules**, output `validation/code-audit.json`.
- Pyflakes audit of the Python modules: **zero occurrences**, output `validation/python-audit.txt`.
- `git diff --check`: passed.

To repeat the JavaScript tests and audit, using Node compatible with the dependencies (Node 24 was used):

```bash
npm ci --prefix tests
npm test --prefix tests
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
python3 -m compileall -q python
```

Pyflakes is an optional development tool and can be run after installing it with `python3 -m pyflakes python`.

## Application and limitations

Extract the updated ZIP at the root, merging folders and replacing files. Keep the original root package.json. Sync the Expo configuration version before running Prebuild, if it is part of your flow.

Network and native-module tests are controlled/simulated. Static tools do not prove absence of every bug, data-dependent dead code, or semantic duplication. The app's original root/dependency files are not available; there was no full build, new APK, or device test in this stage. Search presentation became permissive by construction and was exercised in tests, but validation with the server's real response and on Android remains necessary.
