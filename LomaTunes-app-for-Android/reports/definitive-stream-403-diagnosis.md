# DEFINITIVE STREAM 403 DIAGNOSIS — LomaTunes

**Date:** 17/08/2026  
**Branch:** `ytdlp`  
**Project:** LomaTunes Mobile  
**Stack:** Expo SDK 51, React Native 0.74.5, `expo-av` 14.0.7 resolved in the build, Android/Kotlin, Chaquopy, Python, and yt-dlp.

> No signed URL, signature, cookie, token, credential, or header value was included in this report.

---

## 1. Short answer

The exception:

```text
com.google.android.exoplayer2.upstream.HttpDataSource$InvalidResponseCodeException:
Response code: 403
```

is thrown by ExoPlayer's HTTP layer when the media request receives an HTTP 403 response. Python, Chaquopy, Kotlin, and React Native do not turn a response into `HttpDataSource$InvalidResponseCodeException`.

The current chain confirms the error origin in the media request made by `OkHttpDataSource`, but **does not allow honestly identifying, without a real URL and without logcat, whether the CDN rejected due to expiration, Range, header, IP, provider blocking, or another URL attribute**.

The previous duplicated `User-Agent`/`Accept-Encoding` hypothesis was reassessed:

- duplication was a real possible defect in the old integration;
- `expo-av`/ExoPlayer source code demonstrates that those headers could be added twice;
- the current fix removes those two headers from the copy delivered to ExoPlayer and preserves the others;
- however, it was not possible to perform an A/B test against a real YouTube URL in this session, so it is not correct to declare that duplication was the exclusive trigger of the observed 403.

Two current recovery failures were found and fixed:

1. when `Audio.Sound.createAsync()` rejects the Promise due to initial loading failure, `Player.js` did not retry;
2. when `playAsync()` fails after a long pause, `resumeAudio()` only recorded the error and did not return a result to the Player.

Both paths now invalidate cache and perform **a single** new extraction when the error is 403. No infinite retry or false success was created.

---

## 2. Previous report and reassessment

The previous report was read:

```text
reports/stream-403-diagnosis.md
```

It attributed the problem mainly to duplication of `User-Agent` and `Accept-Encoding` between yt-dlp headers and ExoPlayer.

Reassessment in current code produced three different conclusions:

1. **Confirmed:** `expo-av` 14 uses ExoPlayer and accepts headers in the source object.
2. **Confirmed:** the `OkHttpDataSource` implementation applies default headers, adds `User-Agent`, adds `Range` when `DataSpec` requires it, and adds `Accept-Encoding: identity` when gzip is not allowed.
3. **Not confirmed:** the CDN having rejected the user's specific request because of duplication. There is no real URL, logcat, or A/B test available in this session.

The definitive conclusion needs to separate “proven integration defect” from “reason for the 403 on the server”. The first was fixed; the second remains dependent on a runtime test that the environment does not allow performing.

---

## 3. Complete stream trace

### 3.1 Song selection

Possible entry points:

- `src/screens/Search.js`: selects a result normalized by `searchService` and navigates to `Player`.
- `src/screens/Home.js`: selects a most-played track.
- `src/screens/Library.js`: selects a history/library track.
- `src/screens/Player.js`: receives `route.params.track` or searches for a queue from `searchQuery`.

In the local result, `searchService.js` calls:

```text
searchService.searchTracks
→ YtDlpBridge.search
→ NativeModules.YtDlpModule.search
→ YtDlpModule.kt
→ ytdlp.main.request_json("search", payload)
→ ytdlp.search.search_youtube
→ yt-dlp
```

The normalized item has `uri`, which is normally a YouTube page URL. Search does not deliver the direct CDN URL to the Player.

### 3.2 Player

For audio, `Player.js` calls:

```javascript
playAudio(track)
```

For video, it calls:

```javascript
getStreamUrl(track.uri, 'video')
```

Audio uses the global `Audio.Sound` instance in `mediaService.js`. Video uses the `<Video>` component tied to the screen.

### 3.3 `mediaService.js`

`getStreamUrl(mediaUrl, type, options)`:

1. validates that input starts with `http://` or `https://`;
2. selects `high` for audio and `1080p` for video by default;
3. builds the cache key with `type`, original URL, and quality;
4. reuses only a cache entry within TTL and known explicit expiration;
5. calls `YtDlpBridge.getAudioStream()` or `getVideoStream()`;
6. if the local module fails, tries the remote `/api/stream` endpoint once;
7. returns `url`, normalized headers, metadata, and origin.

`playAudio(track)`:

1. increments `playGeneration`;
2. unloads the previous sound;
3. configures audio mode;
4. obtains the stream URL;
5. removes ExoPlayer-managed headers again;
6. calls `Audio.Sound.createAsync(source, initialStatus, callback)`;
7. records loading status, position, duration, playback, and error;
8. discards the sound if a later generation replaced the current one.

The URL is not stored in AsyncStorage, Firestore, or file. Cache is only an in-memory `Map`.

### 3.4 `YtDlpBridge.js`

The bridge checks:

```javascript
Platform.OS === 'android' && NativeModules.YtDlpModule != null
```

Then forwards arguments directly to native methods:

```text
getAudioStream(url, quality)
→ YtDlpModule.getAudioStream(url, quality)
```

Errors rejected by the module are normalized into `{ success: false, code, error }`. The bridge does not build URLs, add headers, or run HTTP.

### 3.5 `YtDlpModule.kt`

The module registers React Native methods and transforms arguments into JSON:

```text
React Native
→ Kotlin Promise
→ JSONObject
→ single-thread executor
→ Chaquopy Python
```

`request()` calls:

```kotlin
ytdlp.main.request_json(action, payload)
```

The JSON response returns as `WritableMap`/`WritableArray`.

Kotlin does not alter `url`, `http_headers`, format, or Range. It is also not an HTTP proxy.

Concurrency is limited by `ExecutorService.newSingleThreadExecutor()`. A new request cancels the previous one and resolves the old Promise with `CANCELLED`; the response is protected by `AtomicBoolean` so as not to resolve the Promise twice.

### 3.6 Chaquopy and Python

`android/app/build.gradle` points the source set to `../../python` and configures Chaquopy with Python 3.10. `YtDlpModule.kt` loads `ytdlp.main` via Chaquopy.

`python/ytdlp/main.py` dispatches:

```text
"audio_stream" → stream.get_audio_stream_url()
"video_stream" → stream.get_video_stream_url()
"stream_url" → stream.get_stream_url()
```

Failures are classified into codes such as `AUTH_REQUIRED`, `PROVIDER_BLOCKED`, `VIDEO_UNAVAILABLE`, `TIMEOUT`, `FORMAT_NOT_FOUND`, and `NETWORK_ERROR`.

### 3.7 `stream.py` and yt-dlp

Audio uses:

```text
bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio
```

Options used are:

```text
skip_download=True
check_formats=False
noplaylist=True
retries=3
fragment_retries=3
socket_timeout=30
```

`_extract()` calls:

```python
ydl.extract_info(url, download=False)
```

Then returns:

```python
info.get("url")
info.get("http_headers")
info.get("format_id")
info.get("ext")
info.get("container")
info.get("mime_type")
info.get("protocol")
info.get("acodec")
info.get("vcodec")
info.get("abr")
```

Current code does not pin `googlevideo.com`; it returns whatever domain yt-dlp supplies. For YouTube, the expected URL is normally a temporary direct CDN URL, but this session could not obtain a real URL.

`stream.py` does not use cookies, password, personal token, `cookiefile`, PO Token, or authenticated account.

### 3.8 Expo-av, ExoPlayer, and OkHttp

`Audio.Sound.createAsync()` receives an object with:

```text
uri
optional headers
```

`expo-av` 14.0.7 uses `SimpleExoPlayerData` and creates a `DataSource.Factory`. The `CustomHeadersOkHttpDataSourceFactory` implementation transforms received headers into `OkHttpDataSource` default properties.

`OkHttpDataSource`:

1. creates a GET request;
2. applies default headers and request-specific headers;
3. adds `Range` according to `DataSpec`;
4. adds its `User-Agent` configured by Expo;
5. adds `Accept-Encoding: identity` when gzip is not allowed;
6. executes the call via OkHttp;
7. for any unsuccessful response, throws `InvalidResponseCodeException`.

That last point identifies the layer that throws the observed exception.

---

## 4. Exact origin of HTTP 403

### 4.1 What was proven

| Layer | Produces the observed 403? | Evidence |
|---|---:|---|
| Python/yt-dlp search | Not proven as origin of the observed error | The Player error is an `HttpDataSource` exception, not a yt-dlp extraction error. |
| `stream.py` | No | Returns metadata/URL and catches yt-dlp exceptions into Python codes. |
| Chaquopy | No | Only runs Python and transports JSON. |
| Kotlin | No | Does not execute the media request. |
| React Native | No | Forwards result to the Player. |
| `expo-av` | Not the server that responds | It creates the player and propagates the exception. |
| ExoPlayer | Yes, as the layer that throws the exception | `OkHttpDataSource` throws `InvalidResponseCodeException` for a non-2xx response. |
| OkHttp | Executes the request | It is the HTTP client used by the ExoPlayer factory. |
| Direct URL CDN/server | Yes, it is who returns the HTTP status | `InvalidResponseCodeException` carries the response code received by the DataSource. |
| Remote fallback | Not in this ExoPlayer occurrence | When tested, it responded HTTP 500 JSON and did not supply a URL. |

### 4.2 What could not be proven

It was not possible to identify, in this session:

- the real URL domain returned for a current song;
- the status of ExoPlayer's first request;
- the status of a later Range request;
- the 403 response body;
- whether the URL was expired;
- whether the CDN specifically rejected header, IP, signature, Range, or provider policy.

The exception alone does not carry that data. `adb logcat` with the APK running or an instrumented DataSource would be necessary.

---

## 5. Stream URL

### 5.1 What the code guarantees

Code returns exactly `info.get("url")` after `extract_info`. There is no rewriting, truncation, or local proxy.

The domain is recorded in the safe log by `urlDomain()`. The complete value is not recorded.

The `maskUrl()` function now replaces the entire query and fragment with:

```text
?...REDACTED
```

This covers signature, `n`, `sig`, `s`, `expire`, tokens, and control parameters without depending on a partial list.

### 5.2 Validity, signature, IP, and cookies

For direct YouTube URLs supplied by yt-dlp, the URL is normally temporary and may contain expiration/signature. However, without running yt-dlp in this session, it is not possible to state the concrete parameters of the tested song.

Code does not add cookies or credentials. Validity may depend on CDN characteristics, including signature, time, and network context; that dependence cannot be measured without the real URL.

### 5.3 Range

JavaScript/Python does not send `Range` manually. ExoPlayer generates that header according to `DataSpec` position.

- Initial opening tends to start at position zero.
- Seek, resume at position, and buffering can generate `Range: bytes=...`.
- The same factory reapplies default headers on all requests.

There is no real Range `GET` result in this session because there was no locally extracted URL.

---

## 6. Headers

### 6.1 yt-dlp headers

`stream.py` returns `info.get("http_headers")`. Values are not printed. Diagnostics record only names.

If yt-dlp does not supply headers, Python code uses a fallback with `User-Agent`. In a real run, exact names need to be observed via the `ytdlp-result` event.

### 6.2 Headers in ExoPlayer

The current fix uses the following rule before calling `Audio.Sound.createAsync()` or returning data to the player:

```text
remove case-insensitive:
- User-Agent
- Accept-Encoding

preserve:
- Referer
- Origin
- Accept
- other specific headers
```

The reason is objective: `OkHttpDataSource` already adds `User-Agent` and `Accept-Encoding: identity`.

### 6.3 Situation by header

| Header | Current origin | Situation |
|---|---|---|
| `User-Agent` | yt-dlp + ExoPlayer | The yt-dlp value is removed before the player; ExoPlayer's remains. |
| `Accept-Encoding` | yt-dlp + ExoPlayer | The external value is removed; ExoPlayer controls `identity`. |
| `Accept` | yt-dlp, if supplied | Preserved. |
| `Referer` | yt-dlp, if supplied | Preserved. |
| `Origin` | yt-dlp, if supplied | Preserved. |
| `Range` | ExoPlayer/OkHttp via `DataSpec` | Not sent by Python; varies according to position/reading. |
| `Content-Type` | CDN response | Not a request header configured by the app. |
| `Host` | OkHttp | Managed by URL/connection; not created by Python in the current path. |
| `Connection` | OkHttp/HTTP stack | Not created by the app. |

Runtime absence prevents confirming the names yt-dlp supplied for a concrete track and the final headers serialized on the network.

---

## 7. Cache, expiration, switching, and concurrency

### 7.1 Cache

`mediaService.js` uses the key:

```text
<type>:<original URL>:<quality>
```

The entry contains the result and timestamp. Cache:

- lasts at most eight minutes in `mediaService`;
- is removed before known `expire`/`exp`/`expires`/`deadline`, with a 60-second margin;
- is not persistent;
- is invalidated by `invalidateStreamCache()` after 403;
- does not store the URL outside process memory.

`streamService.js` applies the same rule with a five-minute TTL.

### 7.2 A → B → A sequence

The key includes the original URL:

```text
A → key audio:A:high → URL A
B → key audio:B:high → URL B
A again → key audio:A:high
```

The second playback of A may reuse URL A only if the entry is still within TTL and explicit expiration. If expired, a new extraction occurs. If the CDN responds 403, A's cache is invalidated and retry extracts again.

### 7.3 Pause/resume

Pause does not extract a new URL. Resume uses `playAsync()` on the current instance. If `playAsync()` rejects with 403, the Player now:

1. invalidates cache;
2. marks the attempt as used;
3. obtains a new URL;
4. recreates the player.

### 7.4 Retry

There are three recovery points, all limited to one attempt:

1. Player status error;
2. `Audio.Sound.createAsync()`/`loadAsync()` rejection;
3. `resumeAudio()`/`playAsync()` error.

The `hasRetriedRef` ref prevents an infinite loop. A new track normalizes the ref to allow an independent attempt.

### 7.5 Concurrency

`playGeneration` in `mediaService`, `loadGenerationRef` in the Player, native cancellation, and the single-thread Kotlin executor protect rapid switching.

Review found no other `Audio.Sound.createAsync()` call for audio. Audio playback is centralized in `mediaService`.

---

## 8. Authentication and provider blocking

The project does not include:

- password;
- personal cookie;
- personal token;
- account credential;
- `cookiefile`;
- PO Token.

Python classifies login/CAPTCHA/bot messages separately. There is no current log with `LOGIN_REQUIRED`, `Sign in to confirm you're not a bot`, `cookies required`, or PO Token in this session.

Absence of those logs does not prove YouTube will never block a URL, because local extraction could not be run. It proves only that the authentication hypothesis cannot be attributed to the observed error without additional evidence.

---

## 9. Format

The selected audio format is controlled by the selector:

```text
bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio
```

The order means:

1. first audio whose container/extension is M4A;
2. then MP4 audio;
3. finally any best available audio.

A track's real format was not observed because yt-dlp is not installed on the host and Chaquopy did not complete Python 3.10 installation during the build.

The Python result now carries `format_id`, `ext`, `container`, `mime_type`, `protocol`, codecs, and `abr` so the device can record that data without exposing the URL.

Selection is a single stream, without mux. M4A/AAC is supported by ExoPlayer. A yt-dlp fallback to another container needs runtime confirmation before stating that specific track's compatibility.

`skip_download=True` avoids downloading the whole file. `check_formats=False` avoids an additional temporary-URL validation request; it is not the origin of ExoPlayer's `InvalidResponseCodeException`.

---

## 10. Hypothesis → evidence → test → conclusion

### Hypothesis A: duplicated `User-Agent`/`Accept-Encoding`

**Evidence:** old code forwarded `http_headers`; the ExoPlayer implementation applies those headers and adds its own values.  
**Real test against CDN:** not performed; there was no local URL/yt-dlp.  
**Conclusion:** proven and fixed integration defect; exclusive 403 cause not proven.

### Hypothesis B: expired URL in cache

**Evidence:** direct URLs can be temporary; there was in-memory cache.  
**Real test:** not performed; there was no URL with observable expiration timestamp.  
**Conclusion:** reuse risk was reduced by TTL + explicit expiration + 403 invalidation; not proven as the original occurrence's cause.

### Hypothesis C: rejected Range

**Evidence:** OkHttpDataSource creates Range according to `DataSpec`.  
**Real test:** not performed; without URL, CDN, `adb`, or logcat.  
**Conclusion:** Range is a pending point; there is no basis to disable it or attribute the 403 to it.

### Hypothesis D: authentication/CAPTCHA/PO Token

**Evidence:** code does not use credentials and has separate codes for blocking/login.  
**Real test:** local extraction unavailable.  
**Conclusion:** there is no evidence to attribute the error to authentication.

### Hypothesis E: remote fallback

**Evidence:** `fetchRemoteJson()` produces its own error before ExoPlayer when the endpoint fails.  
**Test:** `curl` to remote health returned HTTP 200; `curl` to `/api/stream` with a public URL and correct parameters returned HTTP 500, JSON with `error`, without URL.  
**Conclusion:** remote fallback has a separate 500 failure; it is not the origin of the observed `HttpDataSource 403` when a URL reaches ExoPlayer.

### Hypothesis F: unrecovered initial rejection

**Evidence:** the `expo-av` API rejects `loadAsync`/`createAsync` when loading fails; previous code only tried retry in the status callback.  
**Code test:** review of the Promise path and Metro bundle after the fix.  
**Conclusion:** handling failure confirmed and fixed to allow a new extraction when the initial failure contains 403.

---

## 11. Fixes applied

### `src/services/mediaService.js`

- keeps case-insensitive filtering of `User-Agent` and `Accept-Encoding` before ExoPlayer;
- preserves unmanaged headers;
- respects explicit URL expiration in cache;
- returns a structured result in `resumeAudio()` so the Player can react to `playAsync()` failure;
- keeps limited retry and cache invalidation.

### `src/services/streamService.js`

- keeps the same header sanitization;
- keeps explicit expiration in the alternative cache.

### `src/screens/Player.js`

- added safe 403 error detection;
- initial `Audio.Sound.createAsync()` rejection now invalidates cache and performs a single re-extraction;
- `resumeAudio()`/`playAsync()` failure now follows the same path;
- status callback continues with single retry for failures arriving as `status.error`.

### `python/ytdlp/stream.py`

- keeps the original audio selection;
- exposes `container` and `mime_type` for safe diagnostics.

Formats, dependency versions, Kotlin, Chaquopy, Manifest, D-pad, login, and player architecture were not changed.

---

## 12. Tests run

| Command/action | Result | Status |
|---|---|---|
| Reading `.gitignore` and relevant files | Completed | PASS |
| Audit of JS/Kotlin/Python/Gradle flow | Completed | PASS |
| `yt-dlp --version` | Executable absent | BLOCKED BY ENVIRONMENT |
| `python3 -B -c "import yt_dlp"` | `ModuleNotFoundError` | BLOCKED BY ENVIRONMENT |
| Local extraction of a public URL | Not run without yt-dlp | NOT TESTED |
| Remote health `curl` | HTTP 200; valid JSON | PASS |
| `curl` `/api/stream` with correct parameters | HTTP 500; JSON with error; no URL returned | FAIL — remote service |
| Direct CDN URL `GET` | Without a real local URL | NOT TESTED |
| Direct CDN URL Range `GET` | Without a real local URL | NOT TESTED |
| Python AST of the five modules | PASS | PASS |
| `git diff --check` | No errors | PASS |
| `npm run lint` | `eslint: not found` | BLOCKED BY ENVIRONMENT |
| `./gradlew :app:assembleRelease` with JDK 25 | Failed resolving `com.facebook.react.settings` with `25.0.2` | FAIL — environment |
| `JAVA_HOME=JDK17 ./gradlew :app:assembleRelease` | Advanced to `installReleasePythonRequirements`; failed: `Couldn't find Python 3.10` | FAIL — environment |
| `JAVA_HOME=JDK17 ./gradlew :app:createBundleReleaseJsAndAssets` | Android Metro bundle with 772 modules | PASS |
| `adb devices` | `adb` absent | BLOCKED BY ENVIRONMENT |
| `adb logcat` | Not run | NOT TESTED |
| Physical test of song, pause, resume, seek, and switching | Without device/emulator | NOT TESTED |

The Metro bundle proves current JavaScript was processed without syntax error. There was no APK `BUILD SUCCESSFUL` because Chaquopy did not find Python 3.10.

---

## 13. Second review

After the changes, the flow was reviewed again:

- `Player.js` continues using `mediaService` for audio;
- no second global audio instance was created;
- initial creation failure can now re-extract once;
- resume failure after pause can now re-extract once;
- status callback keeps single retry;
- `User-Agent` and `Accept-Encoding` are not forwarded by JavaScript to ExoPlayer;
- `Referer`, `Origin`, `Accept`, and other unmanaged headers remain preserved;
- `Range` remains under ExoPlayer control;
- cache considers TTL and explicit expiration;
- A → B → A uses distinct keys by original URL;
- 403 invalidates cache without infinite loop;
- remote fallback errors remain distinct from ExoPlayer errors;
- no dependency was changed;
- Android bundle passed;
- final build remained blocked exclusively by the Python 3.10 environment.

**Result:** no new static defect was found in the flow after the fix. The fine origin of CDN blocking remains undeterminable without local yt-dlp execution and Android observation.

---

## 14. Remaining problems

### Resolved by code

- duplication of ExoPlayer-managed headers in the source sent by the app;
- absence of retry when `createAsync/loadAsync` rejects due to 403;
- absence of structured return for `resumeAudio()` failure;
- cache without reading explicit expiration;
- logs that could leave URL query values exposed.

### Failed

- remote `/api/stream` fallback: HTTP 500, without stream URL.
- build with JDK 25: environment incompatibility.
- build with JDK 17: Python 3.10 absent.
- lint: `eslint` absent.

### Not tested

- real `info.get("url")` URL;
- real `info.get("http_headers")` names for a track;
- initial CDN HTTP response;
- CDN Range response;
- real URL expiration;
- A/B comparison with and without filtered headers;
- login/CAPTCHA/PO Token on a real track;
- playback on Android TV or regular Android;
- `ExoPlayer`/`OkHttp`/`HttpDataSource` logs via `adb logcat`.

Without those tests, it is not technically correct to state that the CDN stopped responding 403 at runtime. What is proven is the origin layer, the integration defects found, and the fixes implemented for URL/headers/cache/retry.

---

## 15. Investigation update and safe instrumentation — 18/08/2026

This update was made on current code, without accepting the header hypothesis as the exclusive cause.

### 15.1 Instrumentation added

In `src/services/mediaService.js`, safe events were added to the JS console:

- `STREAM_PLAYER_REQUEST`: records `method=GET`, `requestType`, domain, path without query, `fromCache`, stream age, format, extension, container, MIME, codecs, protocol, header names, and expiration presence;
- `STREAM_HTTP_ERROR`: records `status`, `method=GET`, `requestType`, domain, stream metadata, header names, and safe Range information;
- `stream-cache-hit`, `ytdlp-result`, and `remote-result`: record only non-sensitive metadata and header names.

The URL query string and fragment are replaced by `?...REDACTED`. `User-Agent`, `Referer`, `Origin` values, cookies, signatures, tokens, `sig`, `n`, or `poToken` are not recorded.

### 15.2 Important instrumentation limit

`Audio.Sound.createAsync()` delegates the request to the internal `expo-av`/ExoPlayer `DataSource`. JavaScript receives only playback status or Promise rejection; it does not receive the `DataSpec` object, final `Range` header, redirects, or the status of each OkHttp call.

Therefore:

- `STREAM_PLAYER_REQUEST` reports `hasRange=false` only as a characteristic of opening the source at position zero;
- initial opening errors are also recorded with `hasRange=false`;
- resume, seek, and errors received without DataSource confirmation record `hasRange=null`;
- `null` means “not observable in JS”, not “without Range”.

To definitively identify whether the 403 was initial or Range, `adb logcat` with a running APK or an instrumented native `expo-av` build/source is still necessary. No silent player replacement was made and Range was not disabled.

### 15.3 Results of this round's tests

| Command/action | Result | Status |
|---|---|---|
| `git diff --check` | No errors | PASS |
| Python AST of the five modules | `PYTHON_AST_PASS 5` | PASS |
| `JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 ./gradlew :app:assembleRelease --no-daemon` | Gradle, Kotlin, Expo, and bundle advanced; failed at `:app:installReleasePythonRequirements` with `Couldn't find Python 3.10` | BLOCKED BY ENVIRONMENT |
| `npm run lint` | `eslint: not found` | BLOCKED BY ENVIRONMENT |
| `command -v adb` | No executable found | BLOCKED BY ENVIRONMENT |
| `command -v yt-dlp` / `import yt_dlp` | Executable and module absent | BLOCKED BY ENVIRONMENT |
| `git status --short` | Check completed; later diagnostic changes are listed in section 16 | PASS |

The build did **not** finish with `BUILD SUCCESSFUL` and no new APK was validated. The JavaScript bundle was processed during the build, but the final APK was not produced due to missing Python 3.10 required by Chaquopy.

### 15.4 Cause state

The layer cause remains proven: the 403 is an HTTP response received by the ExoPlayer/OkHttp media client and propagated as `InvalidResponseCodeException`.

The specific CDN cause remains **NOT PROVEN FOR LACK OF RUNTIME**. There is insufficient evidence to choose among:

- URL expiration or signature;
- Range rejection;
- specific header or User-Agent/Referer context;
- blocking by IP/provider;
- format restriction;
- authentication, CAPTCHA, PO Token, or regional policy.

Filtering `User-Agent` and `Accept-Encoding` remains because it eliminates a real duplication demonstrated in the request-construction path, but this round produced no A/B test or CDN response proving it was the exclusive 403 trigger.

### 15.5 Handling fix kept

Current code keeps:

- cache invalidation after 403;
- at most one new extraction per track attempt;
- retry for initial `createAsync()` rejection;
- retry for `status.error`;
- retry for `resumeAudio()` failure;
- cache limited by TTL and detectable explicit expiration;
- generation protection against an old track overwriting a new one;
- late callbacks from an old track are ignored before being associated with current-stream diagnostics.

Instrumentation does not turn 403 into success, does not disable Range, and does not create infinite retry. The second review also confirmed that late callbacks from a superseded playback do not contaminate the current track's diagnostics.

### 15.6 Pending runtime validation

Still not tested on device/emulator:

1. extraction of a real URL by yt-dlp packaged in Chaquopy;
2. initial GET with 200/206 response;
3. Range during buffering, seek, and resume;
4. status and domain of the request receiving 403;
5. header A/B comparison;
6. playback, pause, resume, A → B → A switching, and real expiration;
7. absence of `InvalidResponseCodeException` after the fix.

Conclusion of this update: the fix is validated by static analysis, bundle/JS processing, and partial build; **it is not validated in Android runtime and the specific CDN 403 reason still cannot be declared a proven cause**.

---

## 16. Structured error diagnostics — 18/08/2026

This stage does not alter the HTTP 403 cause. It fixes information loss between the original exception and the Player interface.

### 16.1 Problem found

Before this change, the flow could reduce a failure to:

```text
{ success: false, code: "HTTP_403", error: "..." }
```

or transform the result into `new Error(...)` in `Player.js`, discarding `stage`, `source`, original exception, format, cache, and retry context.

### 16.2 Implemented structure

`src/utils/errors.js` now provides:

- `createStreamDiagnostic()`;
- `withRetryContext()`;
- `formatStreamError()`;
- `formatStreamDebug()`;
- `safeUrlParts()`;
- `safeErrorText()`;
- `getHttpStatus()`;
- `getHeaderPresence()`.

For an ExoPlayer loading failure, the structure includes, when known:

```text
success=false
code=STREAM_HTTP_403
stage=PLAYER_LOAD
source=EXOPLAYER_OKHTTP
httpStatus=403
method=GET
mediaType=audio
domain=<safe domain>
path=<path without query>
format/container/mimeType/protocol
formatId/codec/bitrate
range=false or null
fromCache/cacheHit/cacheAge/cacheExpired/cacheInvalidated
retryAttempt/retryPerformed
headerPresence
exceptionClass/exceptionMessage/originalError
providerError
causes/attempts
```

Absent fields are not invented. The interface uses `Não disponível` or `NÃO OBSERVÁVEL NESTA CAMADA` when data does not exist.

### 16.3 Preservation by layer

- `python/ytdlp/stream.py`: errors become `YTDLP_EXTRACTION_ERROR`, `YTDLP_FORMAT_NOT_FOUND`, `YTDLP_VIDEO_UNAVAILABLE`, `YTDLP_AUTH_REQUIRED`, `YTDLP_PROVIDER_BLOCKED`, or `YTDLP_TIMEOUT`, with safe `stage`, `source`, `exceptionClass`, `exceptionMessage`, `providerError`, and `originalError`.
- `python/ytdlp/main.py`: exceptions at the Python boundary keep code, stage, class, and safe message.
- `YtDlpModule.kt`: Chaquopy transport preserves structured fields; native failures receive `stage=CHAQUOPY` or `stage=NATIVE_MODULE` and exception class.
- `src/native/YtDlpBridge.js`: no longer reduces the exception to only `code/error`; keeps the received structure and sanitizes messages before logging.
- `src/services/mediaService.js`: creates diagnostics for `STREAM_URL`, `YTDLP_EXTRACTION`, `HTTP_RESPONSE`, `PLAYER_LOAD`, `PLAYER_PLAY`, `PLAYER_RESUME`, and `PLAYER_SEEK`. Cache, extraction, safe URL, present headers, and attempt history are attached.
- `src/services/streamService.js`: applies the same contract to the alternative consumer and differentiates backend failures from yt-dlp failures.
- `src/screens/Player.js`: no longer transforms a structured failure into a generic error. 403 retry preserves attempt 1, cache invalidation, and attempt 2; the final message includes history.

### 16.4 Interface

The Player screen now displays a traceable message, for example:

```text
Não foi possível reproduzir o áudio.
Etapa: PLAYER_LOAD
Origem: EXOPLAYER_OKHTTP
Resultado: HTTP 403
Domínio: <domínio>
Caminho seguro: <path>
Cache: NÃO
Retry: Tentativa 2; Uma nova tentativa foi realizada.
Range: NÃO OBSERVÁVEL NESTA CAMADA
Causa detectada: O servidor/CDN rejeitou a requisição HTTP.
Detalhes: O servidor retornou HTTP 403 durante PLAYER_LOAD.
Detalhe original: Response code: 403
```

When `__DEV__` is active, the additional panel shows `formatStreamDebug()` with code, stage, MIME, protocol, cache, retry, present/absent headers, available redirects, original message, provider error, and attempts. No complete signed URL is displayed.

### 16.5 Retry and attempt chain

Retry remains limited to one new attempt:

```text
Attempt 1 → structured failure
cacheInvalidated=true
new extraction
Attempt 2 → structured failure
Result → definitive failure with attempts=[attempt1,attempt2]
```

The same logic is used for initial `createAsync` rejection, `status.error`, and `resumeAudio` failure. There is no infinite retry.

### 16.6 Safe native logcat

`YtDlpModule.kt` added the `logStreamEvent()` method with the tag:

```text
LomaTunesStream
```

Only `stage`, `status`, `domain`, `format`, `protocol`, `fromCache`, `retry`, and `range` are recorded. Domain/format/protocol are filtered by allowed characters; URL, query, cookies, signatures, and header values do not enter the log.

JavaScript sends observable `YTDLP_EXTRACTION`, `PLAYER_LOAD`, `PLAYER_RESUME`, and `PLAYER_SEEK` events. OkHttp's real Range request remains unobservable in JavaScript; in those cases the log records `range=unknown`, not an invented conclusion.

### 16.7 Codes and origin differentiation

- CDN/player: `STREAM_HTTP_<status>` with `source=EXOPLAYER_OKHTTP`;
- backend/fallback: `BACKEND_HTTP_<status>` with `source=BACKEND`;
- yt-dlp: `YTDLP_*` codes with `source=YTDLP`;
- Python/Chaquopy/native: `PYTHON_ERROR`, `CHAQUOPY_ERROR`, or `NATIVE_MODULE_ERROR` with their stage;
- player: `PLAYER_LOAD_ERROR`, `PLAYER_PLAY_ERROR`, `PLAYER_RESUME_ERROR`, and `PLAYER_SEEK_ERROR` when there is no HTTP status.

This prevents a remote-endpoint 403 from being presented as if it were the same media-CDN 403.

### 16.8 Tests of this implementation

| Test | Result | Status |
|---|---|---|
| AST of the five Python modules | `PYTHON_AST_PASS 5` | PASS |
| Python redaction of URL with `sig` and `n` | Secrets removed; only domain/path preserved | PASS |
| Synthetic JS diagnostic of `InvalidResponseCodeException` 403 | `STREAM_HTTP_403`, `PLAYER_LOAD`, `EXOPLAYER_OKHTTP`, safe domain/path | PASS |
| Synthetic history of two attempts | `retryAttempt=2`, `retryPerformed=true`, `cacheInvalidated=true` | PASS |
| Synthetic debug formatting | Cache, Range, headers, exception, and attempts present | PASS |
| `git diff --check` | No errors | PASS |
| `JAVA_HOME=JDK17 ./gradlew :app:createBundleReleaseJsAndAssets --no-daemon` | 772 modules; bundle `BUILD SUCCESSFUL` | PASS |
| `JAVA_HOME=JDK17 ./gradlew :app:compileReleaseKotlin --no-daemon` | Kotlin compilation completed; only unused-parameter warnings | PASS |
| `npm run lint` | `eslint: not found` | BLOCKED BY ENVIRONMENT |
| `./gradlew :app:assembleRelease` | Still depends on Chaquopy Python 3.10; final APK not validated | BLOCKED BY ENVIRONMENT |
| Playback with a public song | Without APK/device in this session | NOT TESTED |
| Real CDN GET 200/206/403 | Without a yt-dlp-extracted URL | NOT TESTED |
| Real Range, seek, and resume | Without `adb`/logcat/device | NOT TESTED |

### 16.9 Limitation and conclusion

Synthetic tests prove information is no longer reduced to `403`, `500`, `Stream Error`, or `InvalidResponseCodeException` in the JavaScript layer. Bundle and Kotlin prove the contract compiles.

They do not prove the CDN will accept the URL at runtime. The specific 403 cause remains **NOT PROVEN FOR LACK OF RUNTIME** until there is real playback with `adb logcat` and, ideally, DataSource/OkHttp observation.
