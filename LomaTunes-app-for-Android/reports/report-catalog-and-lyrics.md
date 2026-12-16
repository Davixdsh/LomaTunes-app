# LomaTunes — studio, music videos, shared catalog, and automatic lyrics

Code prepared for **1.0.59 / build 61**, on top of the 1.0.58 ZIP. This is the current delivery report; previous ones remain as history. **No APK build attempt was run**, as requested.

## Identification: demonstrated problems and fixes

No new exported device logs were received. The investigation found and reproduced defects in data processing; this does not prove that every YouTube unavailability error has the same cause.

- **Korean characters:** normalization decomposed Hangul with NFD and then discarded its components. It now recomposes Unicode and preserves letters/numbers from different alphabets.
- **Quotes and apostrophes:** a title such as `Stray Kids "God's Menu" M/V` could be cut at `God`. Matching quotes are handled separately; there is also support for Japanese quotes, the `[MV]` prefix, and the `_` separator.
- **Titles in two languages:** alternatives in parentheses go through comparison together with the full title. This allows comparing, for example, `소리꾼 (Thunderous)` with `Thunderous`, keeping the other criteria.
- **Unrecognized companies:** names such as HYBE LABELS, SMTOWN, and 1theK were classified as unknown and rejected. Publisher identification was centralized and reused in search ordering. Artist/title, duration, and recording type continue to be evaluated.
- **Structured metadata:** responses with artist/channel as objects or lists are normalized. A catalog track with `resultType=song` or `MUSIC_VIDEO_TYPE_ATV`, matching artist, and coherent title/duration can be recognized as studio without inventing a Topic channel. The type is recorded as `catalog`, distinct from `topic`.
- **Audio being considered a music video:** official audio, lyrics, visualizer, art track videos, and structured audio tracks no longer compete as a normal music video. A legitimate music video published by a company can be accepted.
- **Loss of evidence when cleaning titles:** enrichment now preserves `originalTitle` and the publishing channel. This allows reusing an identified original music video without a new search. History, most played, and playlists also preserve these metadata and duration.
- **Incomplete metadata:** if a candidate with strong artist/title does not have sufficient studio proof, the resolver may query that video's metadata through the already existing remote API. The query is limited to one candidate and the remaining time budget; it does not use local native extraction or interrupt prefetch. If the server does not offer valid information, it does not approve the source for that reason.

The inferred-identity cache was versioned so as not to perpetuate titles cut by the old parser. Manual approvals and saved lyrics were not deleted. Old data already stored with an incomplete title may need a new search to recover the correct identity.

The app continues prioritizing Topic/confirmed studio. When there is no confirmation, allowed original audio remains available with the existing warning, without being called studio. Explicit rejections continue to be respected. An audio approval does not determine which music video will be used.

## Search and prefetch

- Remote search remains the default; local search remains manual.
- Artist publishers, VEVO, labels, and recognized companies receive priority, together with musical evidence. Unknown results are not eliminated from search.
- Official video titles do not become studio merely for containing the artist's name.
- Strategies keep an aggregate budget; the first request cannot consume all available time alone. Previous evaluations are reused when data and decisions have not changed.
- Prefetch continues preparing both sources for the current and next three songs, except in data-saver mode. Romanization uses a separate native text queue, which does not cancel the URL extraction queue.
- It continues using streaming. No complete song/music-video download before playback was introduced.

## Lyrics and presentation

The up-to-20 alternatives remain available, now inside a **list with its own scrolling and limited height**, so only a few options appear at a time. Remote-control focus keeps the selected item visible; the preview continues to have independent scrolling.

The button is now called **CONFIGURAR LETRAS** and opens search, selection, approval, and appearance. It does not activate a manual lyrics mode. During playback, after 3.5 seconds of inactivity, controls give way to lyrics, with the existing visual transition. Touch, OK, or a directional key reveals the controls again. The timer does not close configuration windows; lyrics continue scrolling according to available synchronization. In video, they stay in a lower panel, preserving the image above.

Size and contrast remain configurable. The **original**, **romanization**, and **original + romanization** options were added. For synchronized lyrics, both representations use the same timestamps. For plain text, no times are invented.

Changing appearance or display language does not trigger another lyrics search; the already loaded choice is reused.

Conversion is local: Korean, Japanese, and Chinese have their own converters; other alphabets use generic transliteration. Language can be automatic or selected for Japanese/Korean/Chinese. This is useful for ideograph-only text, whose language may be ambiguous. Romanization is not translation and may differ from sung pronunciation or the reading of a proper name. The original is always preserved; a conversion failure shows an indication and keeps the original text.

Dependencies and their versions are declared both in Gradle/Chaquopy and in `python/requirements.txt`. Resolution of universal packages for Python 3.10 was checked; a transitive version that required Python 3.12 was replaced by a compatible one. Library licenses and notices were included in the Android assets.

## Cover art

The image no longer uses `stretch` by default. The real proportion received on loading adapts the Player frame. Square covers, portraits, and landscapes keep their proportion, with width and height limits. On TV, the cover stays on the left, reserving space for controls. When all thumbnail URLs fail, the placeholder appears instead of staying stuck on the last invalid image.

## Firebase: shared catalog, including without registration

Musical choices now use the common collection:

```text
MusicKnowledge/{musica_normalizada}
```

It contains the approved studio version, IDs rejected as audio, approved lyrics, alignments by pair, and update date. It stores stable links/video IDs; it does not store temporary streaming URLs. These choices are **shared across devices and users**, as requested. A change or deletion in the manager affects the common choice.

Guests obtain an automatic anonymous session in the **same existing Firebase**, without a login form. Initialization waits for session restoration to preserve an already authenticated account. Profile continues showing guest when the session is anonymous.

Size/contrast/language, data saver, and personal queue feedback remain in the personal `users/{uid}/MusicPreferences` collections, also synchronized for the anonymous identity. They do not block songs for everyone just because one user marked “não recomendar”.

Without network or permission, actions remain persisted and pending on the device. Transactions reapply the batch on top of the current state in Firebase. Old choices from the personal collection are imported when a common choice does not yet exist. When opening the manager, local guest choices are also examined, including actions made offline before entering an account.

A deletion clears the fields in the catalog and keeps an empty control record. This prevents merely reading an old cache from restoring a deleted approval. The manager hides these empty records. Synchronization occurs on queries and manager refresh; real-time subscription to the whole catalog was not implemented.

### Required configuration in your Firebase

1. In **Authentication → Sign-in method**, enable **Anonymous/Anônima**.
2. Merge `firebase/music-preferences.rules.txt` into the existing rules, inside `match /databases/{database}/documents`. Preserve the other collections' rules.
3. Use in the complete project the Firebase variables already configured in your `.env`.

Without these permissions/configurations, the app reports pending synchronization; it does not say there was a Firebase write when it failed. The rules were not published or validated in your real database in this delivery.

## Managing approvals

Open **Perfil → Gerenciar letras e versões aprovadas**. The window lists choices from the shared catalog, allows searching by song/artist, refreshing from Firebase, and deleting studio approval, lyrics approval, or the record's choices. It also shows how many audio rejections there are and whether pending actions exist. BACK closes the window and restores focus to Profile.

## Files in this stage

| File | Change |
|---|---|
| `src/services/artistService.js` | Unicode, quotes, markers, channel, and original title; inferred cache version. |
| `src/utils/sourceIdentity.js` | Artist comparison and shared publisher recognition. |
| `src/services/audioSourceService.js` | Musical catalog, bilingual titles, company music videos, exclusion of audio as music video, remote enrichment, and evaluation reuse. |
| `src/services/searchService.js` | Contracts with objects/lists, duration/thumbnail, and remote metadata query. |
| `src/services/musicContentPolicy.js` | Publisher priority in search without excluding unknown results. |
| `src/services/musicService.js` | Preserves necessary metadata in history, playlists, and most played. |
| `python/ytdlp/search.py` | Preserves artist, album, description, channel, and recording metadata. |
| `src/config/firebase.js` | Deduplicated anonymous session, initialization, and waiting for the restored session. |
| `src/services/userService.js` | Treats the anonymous identity as guest in Profile. |
| `src/services/musicPreferencesService.js` | Common collection, transactions, migration, listing/deletion, offline queue, and valid long IDs. |
| `firebase/music-preferences.rules.txt` | Common catalog and personal preferences, including anonymously authenticated guests. |
| `src/components/ApprovedChoicesModal.js` | Manager integrated into Profile with search, refresh, and deletions. |
| `src/screens/Profile.js` | Manager entry point and displayed version. |
| `src/native/FocusManager.js` | BACK handling for the manager window. |
| `src/components/RemoteControlProvider.js` | Window BACK and revealing controls with the first directional key. |
| `src/screens/Player.js` | Automatic lyrics, configuration menu, timer, and cover proportion. |
| `src/components/TrackArtwork.js` | Contain, real dimension, and thumbnail fallback. |
| `src/components/LyricsPickerModal.js` | Limited list with scrolling, text/language options, and Firebase state. |
| `src/components/LyricsView.js` | Original/romanization, preserved timestamps, and failure indication. |
| `src/utils/lyricsPreferences.js` | Persistence and validation of the new text options. |
| `src/components/MusicPreferencesModal.js` | Musical catalog indication and sharing in Firebase. |
| `src/services/lyricsService.js` | Deduplicated conversion, cache limits, and diagnostics without recording verses. |
| `src/native/YtDlpBridge.js` | Romanization method through the existing bridge. |
| `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` | Text queue independent from yt-dlp extraction. |
| `python/ytdlp/romanization.py` | Local converters and input limits. |
| `python/ytdlp/main.py` | JSON entry point for romanization. |
| `python/requirements.txt`, `android/app/build.gradle` | Compatible dependencies, existing Python sources, and version 1.0.59/build 61. |
| `android/app/src/main/assets/licenses/romanization/` | Original notices and licenses of the seven romanization dependencies. |
| `tests/shared-sources.test.cjs` | New scenarios for identification, common catalog, manager, list, cover, and romanization. |
| `tests/test_python_romanization.py` | Real offline conversions and input validation. |
| `tests/playback-lyrics.test.cjs` | Checks the 3.5 s timer, automatic lyrics, return by touch, and configuration menu in the mounted Player. |
| `tests/preferences.test.cjs` | Updated guest and shared-data contract. |
| `tests/regression.cjs`, `tests/focus.test.cjs`, `tests/package.json` | Support for new modules, controlled clock, and suite inclusion. |
| `validation/` | Test results, audit, dependency resolution, and this stage's patch. |

## Validation

- **90 JavaScript/React groups passed:** 12 regression, 21 music/queue, 16 preferences, 14 playback/lyrics, 9 focus, and 18 catalog/sources/UX.
- **15 Python tests passed:** search, streaming, and six romanization tests with real libraries.
- **47 JS/JSX files** analyzed; relative imports resolved and zero occurrences under the configured static rules.
- Python syntactic compilation, Python 3.10-compatible syntax, pyflakes, and `git diff --check` passed.
- Resolution of the seven romanization dependencies into universal wheels compatible with Python 3.10; Gradle/requirements declarations checked.
- Prefetch and previous tests for search without cache, cache, consecutive queries, refresh, source rejection, and controlled native loading continue to pass.

JavaScript tests use controlled Firebase/network/native modules; Python converters were actually run in the test environment. There was no test in your Firebase, rules Emulator, real remote server, YouTube/CDN, or TV. Without new device logs, unavailability due to HTTP/provider blocking cannot be declared fixed by these tests. No new credentials were invented, nor were real provider restrictions removed.

## Application and device checking

Extract the ZIP at the root of the complete project and replace the corresponding files, preserving your root package, lockfile, `.env`, Expo entry point, and build tool. The new Python libraries are already declared in the existing Chaquopy flow. If your tool regenerates Android via Prebuild, also keep native changes and the Expo configuration version synced with 1.0.59/build 61.

After enabling anonymous authentication and merging the rules, validate on the TV: new studio/Topic search, a structured catalog result, artist/label music video, switching in the middle of the song, next three pairs, 20 lyrics with scrolling, shared deletion on another device, offline operation/reconnection, romanization, and controls return. Diagnostics distinguish rejected candidate, music video not found, and later extraction/player error.

**APK:** no compilation was attempted and no APK was generated. The delivery is the updated code in ZIP for your build tool.

Contract references: [Firebase Anonymous Auth](https://firebase.google.com/docs/auth/web/anonymous-auth), [pykakasi](https://github.com/miurahr/pykakasi), [pypinyin](https://github.com/mozillazg/python-pinyin), [hangul-romanize](https://github.com/youknowone/hangul-romanize), and metadata/licenses of the pinned Python versions.
