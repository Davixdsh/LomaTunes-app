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
- Transitions: `Config::transitionMode` / `setTransitionMode()`
  select Off (EOF switch), Crossfade (plain equal-power fade) or
  AutoMix (below). Default is Off unless the legacy
  `crossfadeEnabled` flag is set. The queue stays owned by JS;
  the engine owns current + one prepared next (`prepareNext`).
- Seek restarts the decoder at the target (input seeking);
  volume/mute are a master gain in the mixer; `unload()` releases
  the track and keeps the engine reusable, `shutdown()` is
  terminal. `bufferedSeconds()` reports decoded PCM ahead of the
  position for the playable-duration status field.

## AutoMix

AutoMix is analysis + planning, executed by the same mixer:

- `PcmAnalyzer` is fed decoded PCM on each deck's decoder thread
  (never the audio callback): spectral-flux onset envelope,
  autocorrelation tempo (40-200 BPM, confidence, steady beat/bar/
  phrase grid assuming 4/4), gated-RMS loudness in dBFS
  (approximate, not certified LUFS), energy, peak and
  leading/trailing silence. Features cover the PCM decoded so
  far -- for the next track that is its head (ring capacity), for
  the current track everything decoded ahead of the position.
- The planner aligns the fade start to a bar (phrase when the
  accent evidence is strong), quantizes the fade to whole bars
  around `automixSeconds`, trims trailing/leading silence
  (entry skip capped at 4 s), and applies loudness compensation
  to the incoming deck limited to +/-6 dB, peak-headroom capped,
  carried across promotion so the level never steps. A manual
  `load()` resets the deck gain to unity; seek keeps it.
- **No time-stretching or pitch shifting**: decks play at native
  rate, so mismatched tempi drift during the fade. Beyond 8%
  tempo mismatch (half/double folded) the plan reports
  `TempoMismatch` and does not claim beat alignment; low beat
  confidence / missing analysis / unknown duration likewise
  degrade to plain timing with an explicit fallback reason in
  `TransitionDiagnostics` (also carried on every `Event`, with
  `TransitionPlanned` emitted when a plan is adopted/refined).
- Plans are refined as analysis arrives (`Mixer::updatePlan`,
  seqlock, no device stop) until the fade starts. Pause freezes
  the musical clock so the fade shifts with it; seek clears the
  prepared next (bridge re-prepares, plan recomputed); skip jumps
  to the planned entry point; a mode change mid-fade applies to
  the next transition, never restarts the running fade.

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
