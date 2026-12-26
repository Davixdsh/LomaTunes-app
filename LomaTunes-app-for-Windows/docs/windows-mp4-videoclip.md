# Windows videoclip: MP4 playback, local remux when needed

The Windows videoclip no longer streams HLS into the player. It
plays **MP4 only**, through the HTML5 `<video>` element in the
isolated WebView2 clip surface: a muxed MP4
streams progressively from the CDN, and a separate video+audio
pair is materialized as one local MP4 first. This document is the
distribution/architecture contract; the selection and remux logic
itself lives with the Python provider and the player code.

## Why

The earlier paths were proven unreliable on a real machine: HLS
into Media Foundation was rejected by the decoder
(`MF_E_INVALID_STREAM_DATA`, even capped at 720p), and the WebView2
proof never completed manifest delivery to the page. A progressive
MP4 with H.264 video and AAC audio needs no manifest or MSE player
library: Chromium loads one source, with working seek, position and
duration behind the existing player contract.

## Architecture

1. **Selection (YouTube, not YouTube Music).** Per the permanent
   search rule, songs come from YouTube Music (studio audio) and
   videoclips from normal YouTube. For a clip the provider picks
   the **highest MP4 at or below the quality cap** — **1080p for
   the flip itself; 720p for Windows prefetch** of the next track
   as a ready fallback only (playback extracts 1080p first) — with a
   **muxed MP4 preferred over a separate pair at equal height**.
   No VP9/AV1/WebM: those depend on system codec extensions the
   app cannot assume.
2. **Muxed MP4: remote progressive playback.** When the chosen
   format already contains video+audio, nothing is downloaded or
   remuxed: WebView2 streams it progressively through the native
   Range proxy, which forwards the provider headers and caps every
   upstream GET to a bounded slice. Seeking is
   a ranged request; an expired URL renews through the normal
   re-extraction flow.
3. **Separate pair: download + local remux.** When only a
   video-only MP4 (H.264) and audio-only M4A (AAC) pair is
   available at the chosen height, the embedded Python downloads
   both to local temporary files and the bundled `ffmpeg.exe`
   muxes them into one MP4 without re-encoding
   (`-map 0:v:0 -map 1:a:0 -c copy`, faststart layout). FFmpeg
   never sees a URL, header, cookie or token — local files only —
   so nothing about the account or the CDN leaks into its command
   line or logs. The merged file is served to the page from its
   cache folder on a local virtual host: seeking stays local, with
   no expiring URL mid-clip.
4. **Flip.** The audio↔videoclip flip keeps the queue and the
   aligned position, exactly as before — only the source changes.

FFmpeg itself is a minimal static build (~2 MB, no DLLs) compiled
in CI from the pinned official FFmpeg 8.1 source tarball —
mov demuxer, mp4 muxer, h264/aac parsers, the remux bitstream
filters and the file protocol, nothing else. See
[`ffmpeg-license.md`](ffmpeg-license.md).

## Locating FFmpeg

The app looks for FFmpeg in this order:

1. the **`LOMATUNES_FFMPEG_PATH`** environment variable (full path
   to an `ffmpeg.exe`), when set — the user's replacement
   override;
2. **`<install folder>\ffmpeg\ffmpeg.exe`**, the bundled copy
   staged by `tools/build-ffmpeg.ps1` into
   `dist/LomaTunes/ffmpeg/` at packaging time, so it rides the
   NSIS Setup (online and offline variants alike) and the
   delta-update manifest like every other distribution file.

An override that points nowhere is an error (`FFMPEG_UNAVAILABLE`),
never a silent fallback to another binary. A `PATH` lookup exists
only as a last resort for developer machines, never as the shipped
path, and nothing is downloaded at runtime: if no candidate yields
a runnable `ffmpeg.exe`, the clip fails with a clear error and
audio keeps playing. (A muxed clip needs no FFmpeg at all.)

## Errors

Every stage fails independently and leaves audio intact:

- no suitable MP4 at or below the cap (selection), or a
  failed/expired download or stream → clip error, retry
  re-extracts like audio renewal;
- FFmpeg missing, not runnable, or exiting non-zero → clip error
  naming the remux step; the temporary downloads are discarded,
  never half-played;
- an MP4 Chromium rejects → a specific decode/source error and
  audio restoration.

The remux is one attempt per clip request: no retry loop burning
CPU (the 0.5.6 incident rule), and a failed clip never takes the
interface or the queue down with it.

## Proof in CI

`tools/build-ffmpeg.ps1` runs before the distribution is packaged
and gates the build on the staged binary itself:

- pinned source tarball size + SHA-256 verified before building
  (the staged folder is cached keyed by the pin + script, so
  unchanged pins skip compiling and only re-run the gates);
- `ffmpeg -version` runs, is the pinned version, and contains no
  `--enable-gpl` / `--enable-nonfree`;
- `objdump` imports prove the exe is fully static (only Windows
  system DLLs);
- a real remux smoke: the committed fixtures in
  `tools/ffmpeg-test/` (1 s h264 video-only MP4 + 1 s aac
  audio-only M4A) are remux-copied with faststart, probed by
  parsing `ffmpeg -i` for both streams, and checked for moov
  before mdat.

The silent-install test then asserts `ffmpeg\ffmpeg.exe`,
`LICENSE.txt` and `FFMPEG-NOTICE.txt` exist in the installed
folder, that no DLLs ship beside it, and that the installed
`ffmpeg.exe -version` runs clean. What CI cannot prove — a real
clip's picture, flip sync and CPU on a user's machine — remains a
manual test, as with playback in general.
