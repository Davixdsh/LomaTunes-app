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
- A fresh manual `load()` resets the deck gain to unity; only a
  promoted next deck keeps the gain its transition plan gave it.
- Seek restarts the decoder at the target (input seeking);
  volume/mute are a master gain in the mixer; `unload()` releases
  the track and keeps the engine reusable, `shutdown()` is
  terminal. `bufferedSeconds()` reports decoded PCM ahead of the
  position for the playable-duration status field.

## AutoMix — LomaAutoMixEngine

AutoMix is analysis + planning + (bounded) processing, executed
by the same mixer. Crossfade and Off never enter this code path;
a render test pins plain-crossfade wiring (exact equal-power
sum of the two decks, no stretch/bass/gain interference).

- `PcmAnalyzer` is fed decoded PCM on each deck's decoder thread
  (never the audio callback): spectral-flux onset envelope,
  autocorrelation tempo (40-200 BPM, confidence, steady beat/bar/
  phrase grid assuming 4/4), gated-RMS loudness in dBFS
  (approximate, not certified LUFS), energy, peak, leading/
  trailing silence, and per-second vocal-activity/energy curves
  (analyzer v2). Features cover only the PCM decoded so far
  (`analyzedToSeconds` says how far), so plans refine as the
  decoder runs ahead. Analyses are kept in a bounded in-memory
  LRU cache keyed by stable track id + analyzer version.
- `automix::TransitionPlanner` scores candidate fade durations
  (whole bars when a grid exists): vocal-overlap integral over
  the exact regions overlapped, tempo drift, energy step;
  longer fades win only when the overlap is clean. Fade start
  aligns to bar/phrase, silence is trimmed (entry skip <= 4 s),
  loudness compensation is limited to +/-6 dB and peak-capped,
  and the bass handoff swaps the low band mid-fade.
- Time-stretch: when both tempi are confident and within ~4%,
  the incoming deck is pitch-preservingly stretched to the
  outgoing tempo with Signalsmith Stretch (MIT, vendored and
  pinned — see `vendor/signalsmith-*/VERSION.md`), rate ramped
  in over 0.5 s and back to native over 2 s after promotion.
  Beyond 4%, or without confident analysis, no stretch is
  faked: the plan reports an explicit fallback reason
  (`TempoMismatch` when both tempi are confident but farther
  apart than the stretch limit, `LowBeatConfidence` /
  `AnalysisUnavailable` otherwise) and the overlap is shortened
  instead. Processor latency is primed
  from the entry point and subtracted from the reported next
  position; when the return ramp ends (or at EOF) the primed
  tail (~150 ms of read-ahead) is drained through the
  processor before direct reading resumes, so no audio is
  skipped and the position clock stays aligned.
- Beat This! (MIT) was evaluated as the neural beat/downbeat
  analyzer; it needs ONNX Runtime plus a model bundle on both
  platforms, so v1 keeps the DSP analyzer behind the same
  `TrackFeatures` contract. Open-Unmix vocal separation was
  likewise deferred (model size/CPU); the vocal curve is a
  spectral proxy, not a separation. BitChord (GPL-3.0) informed
  behaviour only; no GPL code is incorporated.
- Plans refine as analysis arrives (`Mixer::updatePlan`,
  seqlock) until the fade starts; every adopted plan emits
  `TransitionPlanned` and is exposed through
  `transitionDiagnostics()` (fade, alignment, BPM/confidence,
  stretch ratio, predicted vocal overlap, planner score). Pause freezes the musical
  clock; seek clears the prepared next; skip jumps to the
  planned entry; mode change mid-fade applies to the next
  transition.
- Listening evaluation: `cmake -DLOMA_AUTOMIX_RENDER=ON` builds
  `automix-render`, which renders synthetic transitions to WAV
  with RMS/peak/clipping metrics.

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
