# LomaAudioEngine on Windows (only audio mechanism in Testing)

Status: integrated on `feature/lomamix-visual-transition`.
MSVC/WASAPI validation runs isolated in CI
(`.github/workflows/loma-audio-engine-windows.yml`, manual
dispatch: core + facade + test target compiled with MSVC, WASAPI
shared probe, facade load/play/pause/seek/unload of a generated
WAV through the pinned FFmpeg payload; no installer/Release).
Real-device playback on Davi's machine is still the proof that
counts; a runner without a render endpoint reports an explicit
BLOCKER with the WASAPI HRESULT/step instead of passing.

## Routing

- Main app: audio stays `Windows.Media.Playback.MediaPlayer`,
  videoclip stays WebView2 (`WebVideoEngine`), engine unavailable.
- Testing identity (`LomaTunesTesting.exe`): LomaAudioEngine is
  the ONLY audio mechanism (Davi override). MediaPlayer audio is
  disabled/inaccessible (loads forced to the engine in JS and
  native, audio commands guarded), there is no toggle, no
  automatic fallback and no dual playback. Videoclip unchanged.
- Any engine failure surfaces as-is with a structured diagnostic
  (`diagnostic: {engine, stage, code, nativeCode, nativeHr,
  message, generation}` in the status JSON, `audio_engine
  event=... stage=... code=... nativeCode=... nativeHr=0x...
  generation=...` in the bounded native log ring, and a deduped
  `PLAYER` entry in diagnosticsService). Native codes carry the
  FFmpeg exit/spawn errno or the miniaudio result; device stages
  (`device-init`/`device-start`) also carry the backend error
  line (`message`) and the real WASAPI HRESULT (`nativeHr`, plus
  an `event=wasapi_probe ok=... step=... hr=0x...` log line):
  miniaudio maps HRESULTs to `ma_result` without exposing them,
  so the facade re-runs the WASAPI shared init/start sequence as
  a probe on device failure. No URLs, headers or tokens are
  logged, and nothing logs from the realtime audio callback.
- Flip to videoclip unloads the engine first; flip back reloads
  audio (engine or MediaPlayer) at the aligned position. Queue,
  counterpart/`segmentMap` and LomaMix visual transition are
  untouched. Crossfade is not enabled; `prepareNext` is not called.
- Device: WASAPI is pinned on Windows (explicit miniaudio
  context, no DirectSound/WinMM/null fallback) and shared mode
  is explicit (`ma_share_mode_shared`); exclusive mode is never
  requested. A backend that ignores shared mode is refused.
- SMTC: metadata/timeline/status keep flowing through the
  MediaPlayer `SystemMediaTransportControls` object (no source
  attached in engine mode); Play/Pause/Stop/Next/Previous route
  through `PlayerEngine` as before.
- Seek restarts the FFmpeg decoder at the target (input seeking);
  volume/mute are the mixer master gain (also mirrored to
  MediaPlayer for the flyout); rate != 1 is reported honestly as
  rate 1 in engine status (no rate control in this stage).
- Position updates come from a 250 ms facade ticker while playing
  (the engine itself is event-driven); `playableDurationMillis`
  is position + buffered PCM, capped at the metadata duration.

## FFmpeg payload

The previous payload was remux-only (`--disable-network`, mov
demuxer, no decoders) and could not decode a stream. The pin now
adds network + schannel TLS (Windows-native, keeps LGPL), audio
demuxers/decoders (AAC, Opus, Vorbis, MP3, FLAC, ALAC, PCM),
http/https protocols, aresample/aformat and f32le output, on top
of the remux set. `tools/build-ffmpeg.ps1` gates every pinned
flag against the built binary's configuration line (stale staged
builds rebuild) and smokes both remux and AAC→f32le decode. The
CI cache key already hashes the pin + script. Expect
`ffmpeg.exe` to grow from ~2 MB; exact size is a build-time
measurement, not claimed here.

## Proof still needed (next Testing build, Davi's machine)

1. Testing, play a song: audio via engine, cover/lyrics/HUD
   normal, position advancing, seek, pause/resume, volume/mute,
   next/previous, SMTC flyout + media keys.
2. Flip audio→videoclip→audio at aligned position; no double audio.
3. Main app: MediaPlayer path exactly as before, engine never used.
4. Engine failure (e.g. rename `ffmpeg\ffmpeg.exe`): real error
   surfaced with stage/code/generation in Diagnóstico e Logs,
   no silent fallback.
