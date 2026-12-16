# Local yt-dlp Implementation Report

**Date:** August 10, 2026  
**Project:** LomaTunes  
**Goal:** run search and stream extraction with yt-dlp inside the Android APK, without using an external server as the main processing.

## 1. Project audit before implementation

- **Expo:** Expo SDK 51 project with a native Android project present and an `expo run:android` script; therefore, it is not pure Expo Go Managed. It is an Expo project with a prebuild/bare workflow (the `android/` folder is versioned and contains native changes).
- **Expo:** `~51.0.0`.
- **React Native:** `0.74.5`.
- **Gradle:** wrapper `8.8`.
- **Android Gradle Plugin:** `8.2.1`, declared in the React Native 0.74.5 catalog; Gradle resolution could not be completed in this environment.
- **Kotlin:** `1.9.23` in `android/build.gradle`; the React Native catalog declares `1.9.22` as a dependency reference. The local Expo helper plugin uses `1.9.24` only for that plugin's build. These values are declared/inferred, not confirmed by a successful Gradle evaluation.
- **Java:** this session's environment has OpenJDK `25.0.2`. That JDK is not compatible with the current Gradle/Groovy chain: evaluation failed with `Unsupported class file major version 69`. The build must be run with JDK 17 (or another JDK supported by AGP 8.2.1).
- **Android SDK:** `compileSdk 34`, `targetSdk 34`, Build Tools `34.0.0`, NDK `26.1.10909125`. The installed SDK could not be confirmed in this environment because `ANDROID_HOME`/`ANDROID_SDK_ROOT` are not defined.
- **minSdk:** was 23 and was raised to 24, a Chaquopy 17.0 requirement.
- **Architecture:** before, React Native declared `armeabi-v7a,arm64-v8a,x86,x86_64`. The final configuration uses only `arm64-v8a` and `x86_64` (64-bit), targeting current devices and Android TV; ARM64 is the main architecture.
- **Player:** `expo-av` `~14.0.0`, using `Audio.Sound.createAsync` with a media URL.

## 2. How the system worked

### Search

`Search.js` debounces for 500 ms and calls `searchService.searchTracks`. The service tries `YtDlpBridge.search` first when the native modules exist and, before this implementation, fell back to the remote endpoint `https://lavalink-do-bot-discord-crbo.onrender.com/api/search` when the local module failed.

### Stream

`Player.js` calls `mediaService.getStreamUrl`. Before, `mediaService` tried to list formats through nonexistent native modules and then called the remote `/api/stream` endpoint. The stream 500 error occurred in that remote fallback or in the backend's unavailability, not in a local APK server.

`streamService.js` also had a similar remote fallback. There was no local HTTP server implemented.

### Existing yt-dlp

Python modules already existed in `python/ytdlp/`, but they were Python code without real Android integration. There was also `src/native/YtDlpBridge.js` expecting `SearchModule`, `StreamModule`, `DownloadModule` and `PythonBridge`, but those modules were not registered in `LomaTunesPackage`. Thus, the bridge did not work in the APK.

## 3. Feasibility and compatibility

The official Chaquopy 17.0 documentation was consulted:

- Chaquopy 17.0 supports AGP between 7.3 and 9.2.
- Requires `minSdk` 24.
- Provides Python 3.10–3.14.
- The final adopted version was **Python 3.10** (the EAS SDK 51 / Ubuntu 22.04 build Python, officially supported by Chaquopy 17.0.0), which also supports `arm64-v8a` and `x86_64`.
- Gradle 8.8 is compatible with the project's AGP 8.2.1.
- Python code can be pointed to an external directory with `chaquopy.sourceSets`.
- References: [Chaquopy Android](https://chaquo.com/chaquopy/doc/current/android.html), [versions](https://chaquo.com/chaquopy/doc/current/versions.html), [Java API](https://chaquo.com/chaquopy/doc/current/java.html).

**Necessary adjustment:** raise `minSdk` from 23 to 24. This change was authorized before implementation. JDK 25 must be replaced by JDK 17 to run the build in this configuration.

## 4. Implemented architecture

```text
React Native
    ↓ NativeModules.YtDlpModule
Android/Kotlin (ExecutorService off the UI thread)
    ↓ Chaquopy Java API
Python ytdlp.main.request_json
    ↓
yt-dlp
    ↓
Compatible direct audio/video URL
    ↓
expo-av / ExoPlayer
```

- A single native `YtDlpModule` was created, instead of separate fictitious native modules.
- Each operation runs on a single-thread executor, avoiding unnecessary concurrency and UI blocking.
- There is `cancelCurrentRequest` to signal/cancel the current task before starting another; the Promise is resolved only once and stale results are discarded. Since yt-dlp runs synchronous Python calls, physically interrupting a network call depends on where the thread is; timeouts and generation-based discarding avoid incorrect effects, but do not replace complete native cooperative interruption.
- Transport between Kotlin and Python uses structured JSON and converts JSON objects to React Native `WritableMap`/`WritableArray`.
- No cookies, passwords, tokens, accounts or credentials were added.
- No local HTTP server was created: the direct URL is sufficient for the selected formats and avoids keeping a port open.

### Format selection

- Audio: prioritizes `bestaudio[ext=m4a]`, with fallback to the best available audio.
- Video: selects `best[ext=mp4]` with video and audio in the same file, limited to 720p by default.
- There is no `bestvideo+bestaudio` merge, as that would require FFmpeg. Consequently, videos that only offer separate DASH may have reduced quality or return `FORMAT_NOT_FOUND`.
- The response includes `http_headers` extracted by yt-dlp to allow future player evolution; `mediaService` also forwards them to `expo-av`.

## 5. Modified files

- `android/build.gradle` — declared Chaquopy 17.0.0 and changed the minSdk default to 24.
- `android/settings.gradle` — ensured the necessary plugin repositories.
- `android/app/build.gradle` — applied Chaquopy, configured Python 3.10, installed only yt-dlp, pointed to `../../python` and restricted ABIs to `arm64-v8a`/`x86_64`.
- `android/app/src/main/java/com/lomatunes/app/YtDlpModule.kt` — asynchronous RN/Chaquopy bridge, local operations and cancellation.
- `android/app/src/main/java/com/lomatunes/app/LomaTunesPackage.kt` — registered `YtDlpModule` keeping the remote control module.
- `src/native/YtDlpBridge.js` — replaced references to modules that did not exist with the real module API and normalized search errors/results.
- `src/services/mediaService.js` — uses local audio/video extraction as the main path and forwards headers to the player; keeps fallback only for builds without a native module.
- `src/services/downloadService.js` — aligned to the current bridge; keeps the downloads API, but returns `DOWNLOAD_UNAVAILABLE` because the implemented scope is local streaming.
- `src/services/searchService.js` — does not automatically fall back to a remote backend when the local module is present and fails.
- `src/services/streamService.js` — was simplified to use the real bridge, with temporary cache and fallback only without a native module.
- `src/screens/Player.js` — added video playback with `expo-av`/`Video`, headers, type switching and protection against stale results.
- `src/utils/errors.js` — added translation of yt-dlp errors into useful messages.
- `python/requirements.txt` — made the single runtime dependency explicit.
- `python/ytdlp/main.py` — added JSON API, validation and error codes.
- `python/ytdlp/stream.py` — fixed selection for direct streams without merge and included metadata/headers.
- `implementation-report-yt-dlp.md` — this report.

## 6. Error handling

The Python layer and the bridge return distinct codes, including:

- `INVALID_URL` / `INVALID_QUERY`
- `VIDEO_UNAVAILABLE`
- `FORMAT_NOT_FOUND`
- `NETWORK_ERROR`
- `TIMEOUT`
- `AUTH_REQUIRED`
- `PROVIDER_BLOCKED`
- `PYTHON_ERROR`
- `NATIVE_MODULE_UNAVAILABLE`
- `STREAM_ERROR`

The existing UI already displays the text returned in `Player.js` and `Search.js`; the `translateYtDlpError` function is available for screens that want translated messages. The generic “Stream Error (500)” error is no longer the only information on the local path.

## 7. Tests performed

### Performed

- Static audit of the Expo, React Native, Gradle, Kotlin, Python, services, bridge and player files.
- Verification of declared versions and the React Native catalog.
- Consultation of the official Chaquopy 17.0 documentation.
- Verification of local Python availability: Python 3.12.1 present in the development environment; in the EAS build (Ubuntu 22.04) `python3` is 3.10.12, the version adopted in the final configuration.
- Verification that `yt-dlp` is not installed on the host; this is expected, as it will be installed by Chaquopy during the build.
- Gradle evaluation attempt: failed before configuration due to Java 25 (`Unsupported class file major version 69`).

### Not yet performed due to environment limitations

- APK/debug or release build with Chaquopy.
- pip installation of yt-dlp via Gradle.
- Real search, thumbnail, duration and title test on the device.
- Real playback, pause, resume, track switching and video test.
- Test on Android TV/ARM64, D-pad/focus and background playback.
- Test of real YouTube URLs. Availability depends on network, extractor version, region and provider policies.

## 8. Remaining problems and next steps

1. **Environment JDK:** configure JDK 17 and `JAVA_HOME` before the build. Without this, Gradle does not evaluate the project. This session's environment has only JDK 21 and 25, with no JDK 17 installed.
2. **Android SDK:** configure `ANDROID_HOME` or `ANDROID_SDK_ROOT` and install SDK 34/Build Tools 34/NDK as needed.
3. **Expo prebuild:** since `android/` is versioned, manual changes work in the current tree, but a future `expo prebuild --clean` run may overwrite them. For automatic regeneration, a specific Expo config plugin for Chaquopy should be created.
4. **HD video:** without FFmpeg, the app uses progressive video with integrated audio. For 1080p/DASH it will be necessary to add compatible FFmpeg or switch the player to a solution that accepts manifest/two sources.
5. **Expired URLs:** extracted URLs have limited validity; the current JS URL cache remains temporary and should not be persisted indefinitely. On expiration, the application should extract again.
6. **YouTube without login:** the app does not try to bypass authentication. Content requiring login, CAPTCHA, verification or cookies returns a specific error.
7. **Download:** the old `DownloadModule` was never implemented/registered. This implementation keeps the compatibility API, but the delivered goal is local streaming, not persistent download.
8. **Physical cancellation:** the bridge cancels the Future/Promise and discards stale results; a synchronous call already inside yt-dlp may continue until the network timeout. For immediate physical interruption, it would still be necessary to add a cooperative hook to the extractor or use an isolated worker.
9. **License and policies:** use of yt-dlp and playback of content must respect the provider's terms and applicable rights.

**Conclusion:** the local integration was prepared non-destructively for the Expo workflow with native Android. The code passed syntactic validation, but the Chaquopy DSL, pip packaging and bridge execution have not yet been proven in an APK because the environment only has JDK 25 and fails before Gradle evaluation. It is necessary to repeat the build with JDK 17 and test on an ARM64/Android TV device before declaring local playback validated.
