# Build and test — commands and honest status

## Honest status (2026-12-17, authoring environment)

**Nothing in this tree has been compiled, built, installed or run.**
The environment where the experiment was authored has no Java:

```
$ java -version
/bin/bash: line 1: java: command not found
```

Consequences, stated plainly:

- No Gradle invocation, no Kotlin compilation (common/Android/JVM/iOS),
  no APK, no Compose Desktop run, no iOS framework link.
- No MSVC/CMake build of `backend/native-windows/` (skeleton contract).
- No device/emulator/manual test of any screen, playback, search,
  lyrics or flip behavior. The demo shell rendering is **assumed from
  the code**, not observed.
- What was actually done: static reading of the worktree, grep-based
  provenance checks (40 files carry the SimpMusic `04b39c5f`
  attribution; `maxrave`/`InnerTube` occur only in comments/docs),
  byte-identity comparison of the copied Python tree against the
  Windows/Android copies, and writing the offline Python contract
  tests. `backend/tests/test_contract.py` (14 tests, stubbed
  yt-dlp/ytmusicapi/requests, no network) exists but its results are
  not claimed here — run it as below and record the outcome before
  relying on it.

Treat the first real build as the verification step and expect
version/API drift fixes there. A green compile still proves nothing
about visible behavior or playback; those need the manual checklist
below on real targets.

## Prerequisites

- JDK 17+ (JVM target 17; Gradle wrapper 9.8.1, Kotlin 2.5.0,
  Compose Multiplatform 1.13.0, AGP 9.5.3 — aligned with SimpMusic
  `04b39c5f`).
- Android: Android SDK (compile/targetSdk 36, minSdk 26).
- iOS: macOS + Xcode (framework linking and the host project).
- Windows native bridge: MSVC + CMake ≥3.21, JDK (JNI headers),
  bundled CPython 3.12 x64 tree (`LOMA_PYTHON_DIR`), and the RN Windows
  native sources (`LOMA_RN_NATIVE_DIR`, defaulting to
  `../../LomaTunes-app-for-Windows/native`).

## Commands (once a JDK exists)

```sh
cd LomaTunes-Compose
./gradlew :androidApp:assembleDebug        # Android experiment APK
./gradlew :desktopApp:run                  # Desktop window (demo shell)
./gradlew :composeApp:linkDebugFrameworkIosSimulatorArm64   # iOS, macOS only
python -m unittest discover -s backend/tests -v             # offline contract tests
```

Windows native bridge (skeleton, unproven):

```bat
cmake -S backend/native-windows -B build/native -DLOMA_PYTHON_DIR=<cpython-3.12-x64>
cmake --build build/native --config Release   :: lomatunes_backend.dll
```

## Known first-build blockers (found by reading, not by building)

1. **Chaquopy not declared.** `ChaquopyYtDlpBackend.kt` imports
   `com.chaquo.python.*`, but no Chaquopy plugin/dependency/Python
   config exists in any Gradle file. `:composeApp` Android compilation
   will fail until the plugin, pip deps, `backend/python/` srcDirs and
   ffmpeg assets are configured in `:androidApp`. (Noted in
   `composeApp/build.gradle.kts`.)
2. **Entry points render demo data.** `MainActivity`, desktop `Main.kt`
   and `MainViewController` call `App()` with demo defaults; even a
   successful build shows sample sections/playlists/lyrics, an
   in-memory player and no network catalog until wiring lands
   (`PLATFORM_INTEGRATION.md`).
3. **Windows DLL is a skeleton.** Reused `EmbeddedPython`/`PlayerEngine`
   sources expect the RN app's `pch.h`/C++/WinRT setup; CMake wiring
   for that is explicitly unfinished.
4. **No video surface in UI.** Android needs PlayerView/Surface
   attachment for `exoPlayer`; Windows video stays native
   (MediaPlayerElement/XamlIsland) outside Compose Desktop.
5. **iOS host project missing.** Only `LomaTunesApp.swift` + notes;
   create the Xcode project and link/embed `ComposeApp.framework`
   per `iosApp/README.md`.
6. Version drift risk: Kotlin 2.5.0 / Compose 1.13.0 / AGP 9.5.3 are
   aligned with SimpMusic's tree, not independently verified against
   public artifacts from this environment.

## Manual test checklist (after first successful build + wiring)

Only what this experiment changes; production apps are untouched.

1. Shell: sidebar ≥900dp vs. bottom navigation below; mini player
   capsule appears with a track, tap expands to Now Playing.
2. Home/Search/Library/Playlist render real data (not demo stubs);
   Search Músicas vs. Clipes toggle returns music vs. video results.
3. Playback: play/pause/seek/next/previous, queue order, shuffle,
   repeat OFF/ALL/ONE; position from native player, no UI-clock drift.
4. Audio↔music-video flip keeps position and queue; video shows
   pixels (Android surface / Windows native surface), not just audio.
5. Now Playing: all four styles (Spotify, Apple Music, SoundCloud,
   Material 3 Expressive) render and switch; transport works in each.
6. Lyrics: synced view, green karaoke fill in step with the progress
   bar, original script primary, romanization/translation secondary,
   "Fonte:" credit visible.
7. Android: installs beside production LomaTunes
   (`com.lomatunes.compose.exp`), background playback + notification
   once implemented, Chaquopy search/extraction on device.
8. Windows: DLL loads beside `python312.dll`, search/extraction via
   embedded CPython, SMTC metadata, maximized/F11/miniplayer once
   implemented.
9. Errors: offline/blocked extraction shows a recoverable error, never
   a silent stall; no signed URL/header/token in any log.
