# LomaTunes — playback, music video, and lyrics selection

Delivery dated 06/11/2026. Code prepared for **1.0.58 / build 60**, applied on top of the 1.0.57/build 59 ZIP. This report describes the current behavior; previous reports remain as history.

## Problems proven in the code

1. **Lack of studio confirmation prevented all playback.** `mediaService`, `streamService`, and `prefetchService` refused the source when `fallback=true`, even when a usable original video existed. The absence of Topic became an audio interruption. Now, automatic selection continues to prefer studio; if it cannot confirm a recording, a valid original source can play with the indication **“Áudio original · estúdio ainda não confirmado”**. An ID explicitly rejected by the user remains prevented from serving as an audio fallback. Manual approval of a heard source remains available.
2. **The video selector only admitted formats with at least 720p.** The absence of that format prevented extracting the stream. MP4/H.264 and HLS with audio and image in the same source are now prioritized, respecting the requested ceiling. If HD is not available, there is a lower-resolution alternative, recorded in the logs. Video URLs without audio are not delivered as if they were complete music videos. Audio can also use a multiplexed source with audio when there is no audio-only format.
3. **The source type could be lost.** The prefetch/player flows preserved the container extension, but not the full transport protocol. An HLS carrying MP4/AAC may need `m3u8` as the source type. A shared source-construction rule was created; protocol and `playback_ext` pass through Python → existing bridge → cache/prefetch → player. This was reproduced with controlled data. It does not prove, without the device log, that this was the specific reason for your `PLAYER_LOAD`.
4. **Audio was ended before confirming that the video loaded.** Switching now keeps the audio until receiving `onLoad` or a native `isLoaded` status. Error and timeout reject the operation. Only after confirmation does the player end the audio and apply seek/playback state. The position also accounts for the audio's advance while the music video was being prepared. If the music video fails, the already loaded audio is preserved. A received URL is recorded as an intermediate step, without being confused with completed playback.
5. **Lyrics selection was automatic only.** There was no version list, preview, or persistent approval. The service also discarded the record ID, needed to store the choice. Now it preserves the ID, provides alternatives, and applies the preference before the automatic cache. An approval that occurs during a query prevents the old return from replacing the choice. An account switch also discards the old response; malformed lines in a saved preference are ignored without breaking loading.

No new exported TV logs were provided. The expression `PLAYER_LOAD` identifies a step and can represent different causes, including HTTP 403, unavailable source, or decoder. The demonstrable defects above were fixed, without presenting a specific device cause as proven. HTTP/provider errors still depend on the network and YouTube's real availability.

## Playback and search

- It continues using **streaming**, without downloading the whole file before playing.
- Default remote search, presentation without cache, and local manual search were preserved.
- Studio search was not made automatically trustworthy: approval, scoring, and rejections continue to distinguish a confirmed recording from unconfirmed original audio.
- The aggregate budget for identification strategies was limited to 8 seconds for audio and 12 for music video. This limits that step; it is not a promise of total playback time, since extraction, network, native queue, and buffer also take time.
- Prefetch continues preparing the current track and the next three in both modes, except when data saver is enabled. Allowed original audio can be prepared without studio confirmation. Topic/static audio is not marked as a ready official music video.
- If no music video is found and the only return is Topic or an explicitly audio/lyrics/visualizer video, the interface reports the absence and preserves the existing audio.
- The existing Kotlin bridge converts JSON fields generically; it did not need another implementation to transport the new metadata.

## Lyrics: how to use

1. Open **LETRAS** in the Player.
2. Choose **BUSCAR / ESCOLHER LETRA · A±**.
3. Check the versions by artist, title, album, duration, and synchronization indication.
4. Select a version to see its full preview, with scrolling by touch or remote control. Focus can leave the preview when reaching its edges.
5. Use **Aprovar esta letra para esta música**. The choice then takes priority in subsequent playbacks, including over the automatic cache and forced refresh.
6. If it is wrong, search for another title/artist, check the preview, and approve the correct one. It is also possible to remove the approval and return to automatic selection.

The search queries LRCLIB metadata — title, artist, or album — and not the content of the verses. The provider may not offer all versions. Approval identifies a lyric; it does not invent timestamps for plain text or automatically correct synchronization differences between recordings.

**Size and contrast:** A−/A+ buttons adjust from 75% to 180%. High contrast uses a black background, white text, and a yellow active line in synchronized lyrics. Plain text also receives the size and contrast. The measurements used to center the active line are recalculated when the appearance changes.

## Persistence and Firebase

I reused `musicPreferencesService` and the already configured Firebase. Each song's document in `users/{uid}/MusicPreferences` gains `approvedLyrics`, with the LRCLIB ID and a normalized, limited copy of the lyric for offline reuse. `player_settings` gains `lyricsDisplay`, with size and contrast.

Preferences remain separated by account; in guest mode they stay on the device. Local saving, the pending-actions queue, and Firebase transactions were maintained. Synchronization failures appear as pending, without deleting the local choice. Lyrics are not recorded in full in the logs.

**Rules:** `firebase/music-preferences.rules.txt` was updated to include the new fields. If you published the previous delivery's snippet with `hasOnly`, merge this update into the current rules; otherwise, writes with the new fields will be refused and remain pending. The rules were not published or tested with your real Firebase in this delivery.

## Files modified

| File | Change |
|---|---|
| `python/ytdlp/stream.py` | Selection of single MP4/HLS sources, resolution alternative, playback type, and audio/image validation. Old explicit-download helpers kept. |
| `src/utils/streamMetadata.js` | Shared player source construction, distinguishing transport from container and refusing a video page as a direct media URL. |
| `src/utils/videoLoadGate.js` | Native load confirmation, error, cancellation, and timeout. |
| `src/utils/errors.js` | Preserves `STUDIO_*` codes in diagnostics, instead of masking them as a generic player error. |
| `src/services/audioSourceService.js` | Allowed audio fallback without false studio confirmation; rejections respected and strategy budget. |
| `src/services/mediaService.js` | Uses allowed fallback, preserves metadata, and delivers the correct type to the audio player. |
| `src/services/streamService.js` | Same fallback policy at the existing entry point. |
| `src/services/prefetchService.js` | Preserves source protocol/type and prepares allowed original audio. |
| `src/screens/Player.js` | Video transition confirmed by native event, audio preservation, lyrics controls, and preference application. |
| `src/components/PlaybackReadiness.js` | Unconfirmed original audio warning. |
| `src/components/MusicPreferencesModal.js` | Allows manually approving an original source actually heard. |
| `src/services/lyricsService.js` | Version search, IDs, approval priority, protection against old return/account switch, normalization, and respect for `Retry-After` on 429/503 with a small additional random delay. |
| `src/components/LyricsPickerModal.js` | Search, list, preview, approve/undo, size and contrast, with focus/scrolling. |
| `src/components/LyricsView.js` | Scalable font, high contrast, and scrolling recalculation. |
| `src/utils/lyricsPreferences.js` | Validation and limits for persisted lyrics/appearance. |
| `src/services/musicPreferencesService.js` | New fields/actions/events for approved lyrics and appearance. |
| `src/services/diagnosticsService.js` | `LYRICS` category. |
| `firebase/music-preferences.rules.txt` | New fields allowed in the rules snippet. |
| `android/app/build.gradle` | Version 1.0.58/build 60. |
| `tests/playback-lyrics.test.cjs` | 14 new groups, including Player and lyrics mounted in React. |
| `tests/test_python_stream.py` | 5 new stream-contract tests. |
| `tests/regression.cjs`, `tests/preferences.test.cjs` | Controlled environment and reuse of Firebase fixtures. |
| `tests/music-queue.test.cjs`, `tests/focus.test.cjs` | Updated fallback policy and scrollable-preview coverage. |
| `tests/package.json` | New suite included in the existing command. |
| `validation/` | Test outputs, attempted build, and this stage's patch. |

## Tests and validation limits

- **72 JavaScript/React groups passed:** 12 regression, 21 music/queue/streaming, 9 focus, 16 preferences, and 14 playback/lyrics.
- **9 Python tests passed:** 4 search and 5 streaming.
- **45 JS/JSX files** analyzed; relative imports resolved and zero occurrences under the configured static rules.
- Python syntactic compilation, pyflakes, and `git diff --check` passed.
- The real Player screen was mounted in a React test with controlled native modules: a decoder error preserves audio; native success allows completing the switch. This does not test a real Android decoder.
- Also tested: original audio without Topic; explicit rejection; HLS with MP4 container via local extraction, remote response, and prefetch; multiple lyrics; choice during an old query; offline persistence/restart; account switch; malformed lyrics records; manual search with out-of-order responses; preview with D-pad; size/contrast in synchronized and plain lyrics; approve/undo. Video errors after loading continue to reach the existing diagnostics.

**Without real testing on TV/emulator, remote server, YouTube/CDN, Firebase, or Emulator rules.** Network responses and native modules are controlled in the automated tests. Python format tests verify the contract and the selectors sent to yt-dlp; they do not demonstrate the availability of a real video's formats. To confirm your device's specific error, it is still necessary to reproduce the flow on the TV and check the full diagnostics.

## APK and application

The existing wrapper was attempted: `bash ./gradlew :app:assembleRelease --no-daemon`. It failed before compiling when downloading Gradle 8.8, with `java.net.SocketException: Network is unreachable`. The package also still lacks the root package, entry point, and complete Expo configuration. I did not replace your repository's package.

**APK not generated.** APK path, name, and size do not apply. The prepared version is 1.0.58/build 60. The changed Python files are in the ZIP and the existing Chaquopy path was maintained; it was not possible to confirm the contents of a new APK. ADB is not available in this environment; no device was used in this delivery.

Extract the ZIP at the root of the complete project and replace the corresponding files, keeping your root package, lockfile, `.env`, and Expo entry point. If using Prebuild, also update the version in the Expo configuration beforehand, so as not to regenerate the old metadata. `tests/package.json` belongs only to the test environment. Update the Firebase rules snippet if necessary.

On the TV, validate a song without confirmed Topic, an approved version, a rejected version, a music video with audio in progress, paused/playing switching, return after error, the next three pairs, approved lyrics after restarting, and remote-control navigation. If `PLAYER_LOAD` occurs again, export the Diagnostics and Logs: code, original message, HTTP, format, protocol, and attempt allow distinguishing decoder, URL, and provider block.

## More ideas

- Manage all approved lyrics and versions in a single screen, with search and undo.
- Manual lyrics delay adjustment per recording, separate from audio/music-video alignment.
- Recover queue and position when reopening the app.
- Full-screen lyrics reading mode, with configurable margins and alignment.
- Network-drop indicator with controlled resumption, preserving position and without infinite attempts.

These additional ideas were not implemented. No timer to turn off the music was added.

Contract references consulted: [LRCLIB — API](https://lrclib.net/docs.txt) and [yt-dlp — format selection](https://github.com/yt-dlp/yt-dlp#format-selection).
