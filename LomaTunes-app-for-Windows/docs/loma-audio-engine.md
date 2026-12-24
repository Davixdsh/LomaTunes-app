# LomaAudioEngine on Windows (Testing opt-in)

Status: integrated on `feature/lomamix-visual-transition`, **not
built or device-proven yet**. No installer/Release/hot-update was
produced for this stage.

## Routing

- Default audio stays `Windows.Media.Playback.MediaPlayer`;
  videoclip stays WebView2 (`WebVideoEngine`). Neither path changed
  behavior.
- Audio loads route to the shared core
  (`shared/native/loma-audio-engine`, miniaudio/WASAPI shared mode +
  bundled FFmpeg decoder process) only when **all** hold:
  Testing identity (`LomaTunesTesting.exe`), the per-profile
  Profile toggle "Motor de áudio LomaAudioEngine (Testing)" is on
  (default off), rate is 1, and `ffmpeg\ffmpeg.exe` exists.
- Any engine load failure returns `AUDIO_ENGINE_*` and the JS
  adapter retries once on MediaPlayer with the same source and
  position. The user never has to rescue a failed engine load.
- Flip to videoclip unloads the engine first; flip back reloads
  audio (engine or MediaPlayer) at the aligned position. Queue,
  counterpart/`segmentMap` and LomaMix visual transition are
  untouched. Crossfade is not enabled; `prepareNext` is not called.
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

1. Toggle on in Testing, play a song: audio via engine, cover/
   lyrics/HUD normal, position advancing, seek, pause/resume,
   volume/mute, next/previous, SMTC flyout + media keys.
2. Flip audio→videoclip→audio at aligned position; no double audio.
3. Toggle off: MediaPlayer path exactly as before.
4. Main app: toggle absent, engine never used.
5. Engine failure (e.g. rename `ffmpeg\ffmpeg.exe`): song still
   plays via MediaPlayer fallback.
