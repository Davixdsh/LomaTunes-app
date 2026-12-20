# Stage 3 — Native Windows player

> Videoclip update: the clip is progressive H.264/AAC MP4 in the
> WebView2 `<video>` surface (remote muxed MP4, or separate
> video/audio remuxed locally by bundled LGPL FFmpeg), never HLS.
> Audio remains on `MediaPlayer`. See
> [`windows-mp4-videoclip.md`](windows-mp4-videoclip.md)
> and [`ffmpeg-license.md`](ffmpeg-license.md).

## Chosen mechanism: Windows.Media.Playback.MediaPlayer

| Requirement | MediaPlayer (WinRT) | libmpv |
|---|---|---|
| Direct audio/video URL | Yes, `MediaSource` | Yes |
| HTTP headers (yt-dlp) | HLS/DASH: `AdaptiveMediaSource` + `HttpClient`. Progressive: no headers API — solved with `HttpRangeStream` (ranged GET via `Windows.Web.Http`) | Yes, native option |
| HLS/DASH | Native (`AdaptiveMediaSource`) | Native (ffmpeg) |
| Seek/buffering | `MediaPlaybackSession`, buffering events | Yes |
| Codecs | System (H.264/AAC/MP4/M4A; VP9/AV1/HEVC depend on extensions) | Embedded, almost everything |
| Surface in the RN tree | `GetSurface` only accepts `Windows.UI.Composition`; Fabric uses `Microsoft.UI.Composition`, so the surface is a WinUI `MediaPlayerElement` in a `XamlIsland` connected through RNW's `ContentIslandComponentView`, rendering the same `MediaPlayer` instance | Own rendering (D3D/GL), manual integration |
| SMTC/media keys | Native | Manual |
| Size/license | Zero extra bytes, part of Windows | Tens of MB, LGPL/GPL depending on build |
| Maintenance | Stable OS API | Own binary to update |

Decision: the current format selector already prefers H.264/AAC in MP4/M4A and muxed HLS,
exactly what MediaPlayer plays without extensions. libmpv remains a
documented alternative if real validation shows systematic
codec/header failure — the JS interface (`expo-av.windows.js`) and the TurboModule would not
change, only the C++ engine behind them.

## Architecture

- `native/LomaTunesPlayer/PlayerEngine.{h,cpp}` — a single `MediaPlayer`
  for audio and video. Switching mode only switches the source, at the aligned position
  that the shared JS computed (`utils/playbackAlignment`); queue and track
  do not restart. Events: opened/ended/failed, state, position (250 ms),
  duration, seek. Own SMTC (local play/pause/stop; next/previous go
  to the JS queue via `onMediaButton`), metadata and cover art in the DisplayUpdater.
- `native/LomaTunesPlayer/HttpRangeStream.{h,cpp}` — `IRandomAccessStream`
  with ranged GETs and the yt-dlp headers for progressive MP4/M4A; single
  retry on transient failure; 403/410 become `STREAM_URL_EXPIRED` for the JS
  to re-extract (the renewal flow that `mediaService` already has). URL and
  headers are never logged.
- HLS/DASH: `AdaptiveMediaSource::CreateFromUriAsync(uri, httpClient)` with
  the headers on the `HttpClient` (manifest and segments).
- `native/LomaTunesPlayer/LomaTunesPlayerModule.h` — TurboModule
  (spec `src/specs/NativeLomaTunesPlayer.ts`): load/play/pause/stop/unload/
  seek/volume/mute/rate/metadata/status, status events and SMTC button.
- `native/LomaTunesPlayer/LomaTunesVideoView.{h,cpp}` — Fabric component
  (spec `src/specs/LomaTunesVideoViewNativeComponent.ts`): a
  `ContentIslandComponentView` hosting a WinUI `MediaPlayerElement` inside
  a `XamlIsland`, attached to the engine's single `MediaPlayer` (the old
  empty composition brush showed a grey screen with audio only).
  `resizeMode` maps to the element's `Stretch` (contain/cover/stretch),
  transport controls off, hit-testing off so the RN HUD above keeps input,
  and the island is torn down on the component view's `Destroying` event
  so no orphaned island breaks window input routing.
- `src/adapters/expo-av.windows.js` — same surface that the shared
  code uses on Android: `Audio.Sound.createAsync`, `*Async` methods,
  `Video` with `source/shouldPlay/resizeMode/onLoad/onError/
  onPlaybackStatusUpdate` and imperative ref. Pure testable logic in
  `src/adapters/playerLogic.cjs`.
- Flow: shared JS requests the track → embedded Python bridge
  (yt-dlp) returns URL+headers+metadata → adapter builds the request →
  native engine plays. No subprocess/server; Python cancellation and
  shutdown intact.

## Known limitations (to validate on Windows)

- VP9/Opus/WebM and AV1/HEVC depend on system codec extensions; the
  yt-dlp `bestaudio`/`best` fallback may land on them when there is no
  MP4/M4A. If that shows up in practice, restrict the selector on Windows or
  adopt libmpv behind the same interface.
- A server that ignores `Range` on progressive with headers is refused (bytes
  from the wrong offset would corrupt playback); yt-dlp CDNs honor Range.
- `playableDurationMillis` reports the natural duration (no detailed buffer).
- MSBuild/VS2026 build does not run in the Linux development environment:
  window, surface, SMTC and real streams are only proven on Windows.

## Validation on Windows (technical proof)

```powershell
cd LomaTunes-app-for-Windows
npm install
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npx react-native run-windows --arch x64
```

Checklist with real yt-dlp streams (not sample URLs):
1. Progressive audio with headers plays, pauses, resumes, seek, volume, mute.
2. HLS music video and progressive MP4 render on the surface, resize
   keeps aspect ratio (contain/cover/stretch).
3. Switching audio→music video→audio preserves position and queue.
4. Expired URL (403) generates `STREAM_URL_EXPIRED` and the
   `mediaService` renewal recovers.
5. SMTC: play/pause/next/previous from the system, title/artist/cover art.
6. Network error mid-way, end of track (`didJustFinish`), next in queue.
7. Close the app without hanging (Python + player released).
