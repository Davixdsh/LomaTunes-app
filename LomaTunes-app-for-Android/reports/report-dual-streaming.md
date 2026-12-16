# LomaTunes — studio audio and music-video streaming

Prepared version: **1.0.56 / build 58**. Applied on top of the flexible search from the last delivery.

## Final decision: streaming, per the most recent instruction

The app will continue obtaining direct URLs with yt-dlp and delivering them to the player. The experimental full-file download implementation discussed in this stage was not included: the files/classes from that attempt were removed before delivery. There is no new audio/music-video file cache and no new download workers.

The bytes consumed by playback continue to arrive on demand and pass through the player's buffer; this is necessary for streaming and does not mean waiting for the whole file. The old manual download APIs remain for compatibility, but the automatic playback/prefetch flow does not call them.

## Preparing both sources

Before, prefetch already obtained URLs for both modes, but left the opposite version of the current track until after the next songs. Now:

1. Remote search/identification of the audio and the music video starts in parallel for each prepared track.
2. The URL for the current mode comes first, followed by the URL for the other mode of the same track.
3. The process continues in pairs for the next three: studio audio + official music video.
4. A ready, still-valid URL continues to be reused by the player and by mode switching.
5. An expired URL goes through the existing renewal mechanism, without requiring a full download.

Native extraction of the URLs remains serial: the existing Kotlin/Python executor cancels the previous operation when it receives another request. Running them blindly in Promise.all would cause cancellations. The concurrency introduced is that of the remote searches/identification; local extraction respects the existing executor.

Cancellations prevent a source search that finished late from starting a new native extraction. Pairs are deduplicated during the window and invalidated when the track identity changes. Individual failures are recorded and enter limited rescheduling; they are not confused with a ready source/music video.

When there is no approved official music video, prefetch does not mark the static/original video as a prepared music video. The existing manual video handling was preserved.

## Improved studio identification

- Title comparison became symmetric. The old containment could give a near-perfect score to a candidate such as “Song unrelated extra words” when searching only for “Song”. That candidate is now rejected.
- Artist prefixes and titles in the “Artist — Song” pattern are handled before comparison, preserving small formatting differences.
- An approved Topic receives preference over another approved official candidate in the same response. The artist, title, version, and duration criteria remain mandatory.
- Explicit `feat.`, `ft.`, and `featuring` credits help recognize the main/credited artist's channel without accepting a channel merely for containing an artist's name.
- Structured track/artist metadata can confirm the artist on label channels, instead of requiring its name to appear in the title.
- Real titles such as “Live and Let Die” are not rejected merely for the word Live; an extra “(Live)” qualifier continues to be rejected for studio audio.
- Version qualifiers in parentheses/brackets are removed from the identification query when necessary.
- An exact-title Topic may differ by up to 60 seconds from the original video, to tolerate music-video intros. Other audio candidates keep the 30-second limit. Strong identity is still required; the limit was not relaxed for just any result.
- The source cache re-checks the expected artist/title. A corrected identification does not automatically receive the old source for the same video. Simultaneous requests with different identities also have separate keys.

There is no promise of absolute accuracy. Incorrect metadata, artists with the same name, recordings without an official/Topic channel, and the absence of available versions remain real limitations.

## Files changed in this stage

| File | Change |
|---|---|
| `src/services/audioSourceService.js` | Title comparison, credits, Topic priority, confirmation via metadata, contextual duration tolerance, and cache/in-flight identity validation. |
| `src/services/prefetchService.js` | Concurrent paired identification, current-track priority and pairs for the next three, pair reuse and recovery. URLs/metadata only. |
| `tests/music-queue.test.cjs` | New regressions and updated expectations for the paired order. |
| `android/app/build.gradle` | Version metadata for the next build. |

The player flow was not changed to download files. The flexible search, focus, queue, playback, and mode-switch seek features were preserved.

## Validation

- **21 music/queue/streaming groups passed**: they include concurrent start of the two identifications, serial native extraction, preparation of the eight URLs (two for the current track and two for each of the next three), reuse, cancellation, Topic priority, rejection of loose containment, titles with Live, intro tolerance, and cache after an identity change.
- **12 previous regression groups passed**.
- **9 focus groups passed**.
- **4 Python tests passed** and Python syntactic compilation passed.
- ESLint audit of the **38 JS/JSX files**: zero occurrences under the configured rules.
- `git diff --check`: passed.

Total: **42 JavaScript/React groups and 4 Python tests**. Outputs in `validation/`.

The tests use controlled responses/native modules. There was no test with real YouTube/server, real buffer, Android device, or APK compilation. Ready URLs reduce waiting, but do not guarantee instant switching: the player may still need to open the connection and form a buffer. The existing position/seek rule was maintained; music videos with an intro may have a real offset relative to the audio.

## Suggestions to enhance the app

1. **Choose and remember the correct version:** the user confirms a recording; the app stores the preference per song and allows undoing it when necessary.
2. **Readiness indicators:** “Áudio pronto”, “Clipe pronto”, and “Preparando” on the current track/queue, to explain switching time.
3. **Audio/music-video synchronization adjustment:** save, per song, the music-video intro offset so switching lands on the same musical passage.
4. **Like / do not recommend:** personalize the queue and avoid unwanted versions/artists without blocking manual search.
5. **Data-saver mode:** prepare audio for the next tracks and prepare music videos only when chosen, keeping the full mode as the default option when desired.
6. **Sleep timer:** stop at the end of the track or after a chosen time.
7. **Performance panel:** separate search, identification, extraction, and buffer time to detect real bottlenecks on the device.

The suggestions above were not implemented in this stage.

## Application

Extract the ZIP at the root of the complete project and replace the corresponding files, keeping the original package.json. If using Expo Prebuild, sync the Expo configuration with version 1.0.56/build 58 before running it. No APK was produced in this delivery.
