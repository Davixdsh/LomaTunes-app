# LomaAudioEngine (shared native core)

One C++20 audio engine for Windows and Android. In LomaTunes
Testing it is the ONLY audio mechanism (old audio players
disabled/inaccessible, no fallback, failures surfaced with
structured diagnostics); the main app keeps Windows
`MediaPlayer` + WebView2 (videoclip) and Android ExoPlayer.

- Output: miniaudio (vendored, pinned — see `vendor/miniaudio/`),
  WASAPI shared mode on Windows, AAudio on Android. Exclusive mode
  is never required.
- Decode: a bundled FFmpeg process per deck (argument vector, no
  shell) decoding to 48 kHz stereo f32 PCM into a ring buffer; the
  audio callback only mixes. HTTP headers, input seeking and
  reconnect are handled in `buildFfmpegArgs()` (sanitized, never
  logged). The FFmpeg payload must include network + audio
  decoders — see the Windows payload notes in
  `LomaTunes-app-for-Windows/docs/loma-audio-engine.md`.
- Public contract: `include/LomaAudioEngineApi.hpp` only. Bridges
  (Windows facade, Android JNI/Kotlin) must not include Deck /
  Mixer / Decoder headers.
- Crossfade exists in the mixer but is **off** and not exposed to
  JS in this stage (LomaMix stays visual-only). No `prepareNext`
  call is made by the app yet; the queue stays owned by JS.
- Seek restarts the decoder at the target (input seeking);
  volume/mute are a master gain in the mixer; `unload()` releases
  the track and keeps the engine reusable, `shutdown()` is
  terminal. `bufferedSeconds()` reports decoded PCM ahead of the
  position for the playable-duration status field.

## Tests

```sh
cmake -S . -B /tmp/loma-engine-build -DLOMA_AUDIO_ENGINE_TESTS=ON
cmake --build /tmp/loma-engine-build -j4
/tmp/loma-engine-build/loma_audio_tests
```

Honest proof status: the suite runs on Linux against miniaudio's
null device with real FFmpeg decoding of generated WAV files.
MSVC compile + WASAPI shared probe/playback smoke run isolated
in CI (`.github/workflows/loma-audio-engine-windows.yml`); a
runner without a render endpoint reports an explicit BLOCKER
with HRESULT/step. Android NDK/AAudio and real-device playback
are **not** proven by this suite.
