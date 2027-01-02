# LomaAudioEngine on Android — audit, payload, licensing

Testing builds only (`-PlomaAudioEngineTesting=true`). In Testing
the engine is the only audio mechanism: expo-av/ExoPlayer audio is
never called and there is no fallback. The normal APK compiles no
engine code and carries no payload. No APK is built by CI; Davi
builds the Android APK himself.

## Audit (2026-12-24)

| Item | Value |
| --- | --- |
| ABIs | `armeabi-v7a`, `arm64-v8a` (`abiFilters`; no x86) |
| minSdk / targetSdk / compileSdk | 24 / 34 / 34 |
| NDK | 26.1.10909125 (`ndkVersion`) |
| CMake | 3.22.1 (Gradle pin), C++20, `c++_static` |
| JNI | `cpp/LomaAudioEngineJni.cpp`, Kotlin polls status, no Java callbacks from engine threads |
| Output | miniaudio, AAudio first on Android (dlopen, API 26+), OpenSL ES below |
| Focus/service | Kotlin module: audio focus with duck/transient handling, `mediaPlayback` foreground service declared in the manifest |

Blockers found and fixed in this pass:

- `posix_spawn` is API 28+ in bionic but minSdk is 24 — the spawn
  family is now resolved with `dlsym` at runtime, with the
  fork+execvp fallback below API 28.
- No STL was configured for the CMake build — pinned `c++_static`.
- `useLegacyPackaging=false` kept native libraries inside the
  APK, so `nativeLibraryDir/libffmpeg.so` could never exist or be
  exec'd — Testing builds extract native libraries; the payload
  is staged from `src/testing/jniLibs` so the normal APK carries
  none of it. A `preBuild` gate fails Testing builds with the
  reason when a per-ABI payload file is missing.
- FFmpeg's mbedTLS backend has no default trust store on Android
  (no SChannel; OpenSSL would make the build nonfree) — Kotlin
  concatenates the device CA store into a PEM bundle and the
  payload launcher inserts `-ca_file` for https inputs.
- JNI status held the holder mutex across engine calls while the
  event callback takes it from engine threads — status now
  snapshots under the mutex and queries the engine outside it.
- 16 KB page-size alignment on the JNI library and payload.

## FFmpeg payload

Minimal static PIE executable per ABI, staged as
`src/testing/jniLibs/<abi>/libffmpegreal.so` behind the tiny
`libffmpeg.so` launcher (`tools/ffmpeg-launcher.c`), which only
inserts `-ca_file` for https and execs the real binary — same
process, stdout pipe and exit code, so the shared core is
unchanged. Exec from `nativeLibraryDir` is the sanctioned
location for bundled binaries on Android 10+.

- FFmpeg **8.1** (same pinned tarball as Windows), audio
  decode set only. As built it is LGPL-3.0-or-later: mbedTLS 3
  requires `--enable-version3` (the Windows payload, without
  mbedTLS, stays LGPL-2.1-or-later). Separate process, source
  and replacement path in the notice, as on Windows. demuxers mov/matroska/ogg/mp3/
  flac/wav/aac; decoders aac/mp3float/opus/vorbis/flac/alac/
  pcm_s16le/pcm_f32le; protocols file/http/https/tcp/tls/crypto/udp
  (udp only because tls_mbedtls links its helpers);
  filters null/anull/aresample/aformat; encoder pcm_f32le,
  muxer f32le. No GPL/nonfree components.
- mbedTLS **3.6.4** (Apache-2.0) static for https.
- Pins, hashes and flags: `tools/ffmpeg-android-payload.json`.
  Rebuild: `tools/build-ffmpeg-android.sh` with
  `ANDROID_NDK_HOME` set to the pinned NDK. The script verifies
  tarball hashes, PIE/machine/interpreter, system-only library
  dependencies and the embedded LGPL configuration.
- `FFMPEG-LICENSE.txt` and `FFMPEG-NOTICE.txt` ship as assets in
  the Testing APK (source link, hashes, flags, rebuild path).

CI proof is the manually dispatched
`.github/workflows/lomatunes-android-audio-engine.yml`: payload
build per ABI plus isolated CMake compile of JNI/core per ABI
with JNI symbol checks. It produces no APK and publishes
nothing.

## Not proven yet

Real playback on a device. That needs Davi's Testing APK build
and a phone/TV run: exec of the payload under targetSdk 34,
AAudio output, https decode with the device CA bundle, focus and
background service behavior. Until then every claim above is
compile/ELF-level only.
