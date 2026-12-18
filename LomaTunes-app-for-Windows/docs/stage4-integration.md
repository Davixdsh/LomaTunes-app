# Stage 4 — Player, interface, queue and lyrics integrated (Windows)

## Audit (before modifying)

Real contracts found in the shared code:

- `screens/Player.js` + `screens/player/*`: screen, queue, controls, lyrics
  panel, audio/music-video switching with `playbackAlignment`, load generation
  and late-lyrics guard already existed and are reused.
- `services/mediaService.js`: single audio instance via `expo-av`,
  short stream cache, renewal after expiration/403.
- `services/lyricsService.js`: LRCLIB (line; word only if the source
  provides it), AsyncStorage cache with hit/miss TTL, romanization via the Python
  bridge. No syllable/word provider was integrated — none was
  invented in this stage.
- `services/searchService.js`: `searchTracks` (local yt-dlp or remote).
- Placeholders found: `App.js` was only a status screen (with no entry
  to the Player) and Metro did not redirect the relative import
  `../native/YtDlpBridge`, i.e., shared services would fall into the
  Android Chaquopy bridge.

## What was integrated

- `src/App.js`: desktop search (mouse/keyboard, visible focus, accessible
  labels, responsive 1–2 column layout) using the shared `searchTracks`;
  selecting opens the shared `PlayerScreen` with the
  results queue. No duplicated player/queue/lyrics.
- `metro.config.js`: `resolveRequest` redirects any
  `native/YtDlpBridge` import to `src/adapters/YtDlpBridge.windows.js`
  (embedded CPython). Android intact; Windows bundle without
  `YtDlpModule` (Chaquopy).
- `src/player/playerSession.cjs`: single central state
  (idle/loading/buffering/playing/paused/ended/error), anti-late-event
  generation, position only from native status, next/previous queue
  with restart rule, volume/mute, limited expired-URL renewal
  (2), SMTC de-duplication, lyrics normalization preserving
  real granularity (syllable > word > character > line > plain,
  without inventing timestamps) and active index from the real position.
- `src/adapters/expo-av.windows.js`: each `loadAsync` opens a generation;
  events/polling from the previous track are discarded; polling stops on
  unload; repeated SMTC buttons are de-duplicated. A single MediaPlayer
  (Stage 3) remains the engine; switching audio/video only switches the source at the
  aligned position, preserving queue, track and pause (shared
  logic). Lyrics for the same track are not re-fetched on switching.
- Errors shown to the user are friendly; URL/headers/tokens are never logged.

## Tests (Linux)

- `npm test`: 20/20 (session, queue, lyrics, mode switching, late
  events/fast switching, renewal, SMTC, volume/seek, contracts).
- Windows Metro bundle: OK (~2.0 MB), including shared Player/queue/lyrics
  and without the Android bridge.
- Windows codegen: see the stage report.

## Not validated (requires real Windows)

MSBuild/VS2026 build, window, real audio/video playback with
yt-dlp streams and headers, video surface, SMTC/media keys,
focus/keyboard/mouse in the window, visual lyrics synchronization and
shutdown. Commands:

```powershell
cd LomaTunes-app-for-Windows
npm install
.\scripts\prepare-python-runtime.ps1
npx react-native codegen-windows
npx react-native autolink-windows
npx react-native run-windows --arch x64
```

Manual checklist: search → play audio → lyrics follow/pause/seek →
switch to music video at the same position → back to audio → next/previous queue →
volume/mute → SMTC → resize → close with no residual process.

## Update — Windows player following Android

Android is the official reference: Windows imports directly
`screens/Player.js`, `PlayerAudioView`, `PlayerVideoView`, queue, lyrics,
`PlayerControls`, `TrackArtwork`, playback/queue hooks and shared
services. There is no simplified Windows player. Adaptations stay
behind the contracts: Metro redirects `expo-av`, `YtDlpBridge`,
`streamMetadata` and `usePlayerControls`; the Windows shell activates the exclusive
`player` focus group, translates keyboard/mouse/SMTC to the shared
controls and the engine remains a single native `MediaPlayer`.

Controls only disappear after confirmed real playback: native
`playing` state, same generation and position advancing. Loading, buffering, pause and
error keep cover art, progress and controls visible/accessible. `loadAsync`
only confirms after `MediaOpened` of the exact pending source; events from a
replaced source are discarded on both the C++ and JS sides, identical statuses are not
re-emitted and the open wait uses a condition variable, without polling.
The progressive stream with headers uses per-instance position/closing,
reading limited to the requested block and `Content-Range` validation.

Remaining limitation: `MediaPlayer.GetSurface()` only accepts
`Windows.UI.Composition.Compositor`, while Fabric uses
`Microsoft.UI.Composition`; the music video image still depends on
interop validated in a real Windows build (XAML island or swapchain), with no
invented API. Audio, state, queue and controls use the same engine.
Real playback is also not proven on the runner due to YouTube anti-bot;
the proof is the manual test on the PC after a separately authorized build.
