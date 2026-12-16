# LomaTunes — songs, studio, performance, and queue

Update applied on top of the last delivered package, including the focus fixes. Prepared version: **1.0.54 / versionCode 56**.

## Defects found and fixed

- Audio still used the original video as a fallback when it could not find a studio version. Now `mediaService`, `streamService`, and prefetch prevent that fallback: the failure has code `STUDIO_NOT_FOUND` instead of silently playing another version.
- An official music video could reach a sufficient score for audio despite having an intro or a different edit. The evaluation requires Topic or explicit audio/recording evidence; a music-video marker is rejected in audio mode. Audio duration allows a difference of up to 30 seconds; the title needs a minimum similarity of 0.80, without lowering scores to gain speed.
- The query sometimes used the channel name as the artist and the full title with the artist repeated. Title parsing takes priority in the fallback; the Topic suffix is also removed from the artist on the central identification path.
- The initial queue tried to gather 28 tracks, waiting for successive strategies. It now delivers an initial window of three related tracks, runs up to two variants per round, and replenishes the window as it advances.
- Remote queue construction now starts together with opening the chosen track. History does not delay the first window when the remote search has already found the three songs.
- Two prefetch windows could run at the same time. There is now a single execution, with coalescing of the latest scheduling. The canceled window is checked after remote identification and before starting another native extraction.
- Videos were interleaved among the following audio tracks. Now the audio for the next three tracks takes priority over the music videos in audio mode; the ability to prepare video was preserved.
- A failure on one track does not prevent attempts on the other two. There is limited rescheduling and an attempt to recover the short queue after eight seconds.
- The Python status query, used in diagnostics, went through the Kotlin routine that cancels the previous request. It now enters the maintenance queue without canceling a playback extraction.
- Mode switching could log success after `loadAndPlay` had caught a failure. The function now returns an explicit result and the caller checks the mode actually prepared. Recovery from video to audio updates the correct mode.
- Identical simultaneous queries now share one response. An old response cannot replace a later refresh in the cache.
- The negative source cache could prolong transient failures. Fallbacks are no longer stored in that cache; identification can be attempted again right away.
- Queue deduplication now uses the title extracted by parsing to recognize `Artist — Song` and `Song` as the same song.

## Music-only search

New shared helper `musicContentPolicy.js`: public search and recommendations require musical metadata, such as a Topic channel, Music/10 category, an explicit musical marking from the provider, or track/artist metadata. Merely containing the artist's name or sending `type=music` is not enough.

Content such as interviews, podcasts, reactions, tutorials, gameplay, news, documentaries, and entire playlists/albums is discarded based on known markers; live streams are also discarded. Results without sufficient evidence are omitted. The same filter is applied to the cache. Approved results preserve the musical marking when saved and retrieved from history/most played/playlists.

The internal source search continues to query regular YouTube to locate music videos and other official sources. It uses an internal option that does not exist on the public screen, and its candidates go through the resolver's identity/version evaluation.

**Limit:** this policy depends on the truthfulness and quality of the provider's metadata, not on semantic analysis of the audiovisual content. It may omit a legitimate song without metadata. It would not be correct to promise infallible classification of any video or to claim that the remote server was fixed: its code is not in the package.

## Reducing waiting

- An original studio source that already passes the criteria is reused without another search.
- Identical simultaneous queries are deduplicated; valid results and prefetch URLs continue to be reused.
- Identification uses an 18-second budget across strategies, with a timeout of up to 10 seconds per remote call within that budget. This is a planning/network limit with abort, not a guarantee of total playback time.
- Direct Python extraction: 12-second socket and one retry, keeping the existing audio/video formats. This socket timeout is not an absolute deadline for the entire yt-dlp run.
- The queue no longer waits for 28 songs; it prepares three and replenishes gradually. Prefetch remains URLs and metadata, without downloading whole files in advance.

There was no real network benchmark in this environment. The final time also depends on the remote server's latency/cold start, YouTube blocks, extraction, and the device's buffer.

## Files in this stage

| File | Change |
|---|---|
| `src/services/musicContentPolicy.js` | Common musical content policy. |
| `src/services/searchService.js` | Public/cache filter, preserved evidence, call deduplication, cache protection against old responses, adjustable timeout, and approved-count logs. |
| `src/services/audioSourceService.js` | Studio criteria, query parsing, reuse of the proven origin, budget across strategies, and end of the fallback cache. |
| `src/services/mediaService.js` | Prevents silent playback of the original version when the studio source fails. |
| `src/services/streamService.js` | Applies the same rule to the alternative audio entry point. |
| `src/services/recommendationService.js` | Small window, musical filter, Topic artist selection, song deduplication, and strategy limit per round. |
| `src/services/prefetchService.js` | Window serialization/coalescing, guard after cancellation, priority for the next three, and continuity after an individual error. |
| `src/services/musicService.js` | Persistence/retrieval of musical evidence. |
| `src/screens/Player.js` | Initial queue of three, remote construction concurrent with opening the current track, replenishment, generation protection, and explicit mode-switch results. |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | Status enters the queue without canceling the current request. |
| `python/ytdlp/search.py` | Preserves categories/track/live status and reduces the manual search socket. |
| `python/ytdlp/stream.py` | Socket/retry budget for direct extraction. |
| `android/app/build.gradle` | Next version metadata. |
| `tests/regression.cjs` | Reusable harness; screen fixtures declare musical evidence. |
| `tests/music-queue.test.cjs` | New regressions for content, source, cache, and queue/prefetch. |
| `tests/package.json` | Includes the new tests in the test command. |

## Validation

- **12 previous JavaScript/React groups passed**, including syntactic analysis of the **37 JS/JSX files** and existence of static relative imports.
- **9 focus groups passed**, maintaining coverage of screens and components.
- **11 new groups passed**: music/cache filter; request deduplication; music-video rejection in audio mode; explicit failure before extracting the original; reuse of proven official audio; three related tracks after one search; serial prefetch and audio priority; cancellation before extraction; identification recovery after a transient error; protected refresh cache; continuity of the other two after a preload error on one.
- **4 Python tests passed**; Python syntactic compilation and `git diff --check` passed.

Outputs in `validation/`. To repeat:

```bash
npm ci --prefix tests
node tests/regression.cjs
node tests/focus.test.cjs
node tests/music-queue.test.cjs
python3 -m unittest discover -s tests -p 'test_python_*.py' -v
python3 -m compileall -q python
```

The tests use simulated network and native modules. They do not reproduce the real YouTube environment, the remote server, or Android rendering/audio. The full Player component was not exercised on a device.

## Pending items and application

Extract the ZIP at the root of the complete project, merging folders and replacing files. Keep the original root `package.json`. Before Expo Prebuild, sync the Expo configuration with 1.0.54/build 56; that configuration was not provided.

There is no new APK in this delivery. The package does not contain the original root/dependency files needed for the full build; the previously documented environment limitations remain. The Kotlin change needs to be compiled and installed to take effect.

Without new device logs, it was not possible to assign a cause to each reported intermittent error. The demonstrable races and failures above were fixed; playback with the real server, Kotlin/Android compilation, and physical tests of queue, sources, mode switching, and time to play remain pending. When a song has no provable studio source, the deliberate option is to present an error instead of playing a different version.
