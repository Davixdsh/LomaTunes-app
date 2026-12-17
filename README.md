# LomaTunes

LomaTunes is a music app for Android (with a Windows version in
development) that searches, plays, and organizes music with synchronized
lyrics, queues, playlists, and audio/video switching for the same track.

> **Status:** the Android app is nearly complete and in everyday use.
> The Windows version is **under active development** on the
> `windows-desktop` branch — it already shares the Android interface,
> but playback and distribution are still being stabilized. Expect
> rough edges on Windows.

The app interface is currently available in **Portuguese only**.
Documentation and code comments are in English.

## Features

- Music and video search powered by YouTube Music / YouTube metadata
- Audio playback with a full queue, recommendations, and next/previous
- Switch between the official audio and the music video of the same
  track while keeping the playback position
- Synchronized lyrics (LRCLIB) with romanization for non-Latin scripts
- Playlists, library, favorites, and listening history
- Firebase authentication and cloud sync of preferences and playlists
- TV-friendly focus navigation with a remote control on Android
- Downloads for offline listening on Android

## Repository layout

| Folder | What it is |
| --- | --- |
| [`LomaTunes-app-for-Android/`](LomaTunes-app-for-Android/) | The Android app: React Native + Expo, Kotlin/Java native modules, and Python services (yt-dlp, ytmusicapi) embedded with Chaquopy. |
| [`LomaTunes-app-for-Windows/`](LomaTunes-app-for-Windows/) | The Windows app under development: React Native for Windows (Fabric/New Architecture, Hermes), CPython embedded in-process through a C++ TurboModule, a native MediaPlayer-based player, and an Inno Setup installer. It imports the shared interface directly from the Android `src/` folder. |
| [`LomaTunes-Compose/`](LomaTunes-Compose/) | Experimental Kotlin + Compose Multiplatform interface (branch `experiment/compose-simpmusic-ui` only). Its visual layer is adapted from [SimpMusic](https://github.com/maxrave-dev/SimpMusic) and this tree is licensed under GPL-3.0 — see its [`NOTICE.md`](LomaTunes-Compose/NOTICE.md) and [`THIRD_PARTY_NOTICES.md`](LomaTunes-Compose/THIRD_PARTY_NOTICES.md). |

GitHub Actions workflows live in [`.github/workflows/`](.github/workflows/).

## How it works

The JavaScript interface and most services are shared between platforms.
Each platform supplies thin native adapters:

- **Android:** Kotlin/Java modules bridge to embedded Python (Chaquopy)
  for search and stream extraction, and to the Android media stack for
  playback.
- **Windows:** C++ TurboModules embed CPython 3.12 in the app process
  (no subprocess, no sidecar) and drive `Windows.Media.Playback.MediaPlayer`
  for audio and video. The app is an unpackaged Win32 executable
  distributed with a traditional `LomaTunes-Setup-<version>.exe` installer.

Lyrics come from [LRCLIB](https://lrclib.net/). Search and extraction
use [ytmusicapi](https://github.com/sigma67/ytmusicapi) and
[yt-dlp](https://github.com/yt-dlp/yt-dlp).

## Getting started

- Android: see [`LomaTunes-app-for-Android/README.md`](LomaTunes-app-for-Android/README.md).
- Windows: see [`LomaTunes-app-for-Windows/README.md`](LomaTunes-app-for-Windows/README.md).

Configuration values (for example Firebase) are supplied through
environment variables / CI secrets and are never committed to this
repository.

## Trademarks and third-party services

LomaTunes is an independent, unofficial project. It is not affiliated
with, endorsed by, or sponsored by Google, YouTube, Spotify, or any
other service mentioned. YouTube, YouTube Music, Android, Windows, and
all other product names are trademarks of their respective owners.

Using third-party services through this app may be subject to those
services' terms. You are responsible for how you use the app and for
respecting copyright and the rights of content owners.

## License and third-party credits

No license has been chosen yet for the LomaTunes source code outside
`LomaTunes-Compose/`; all rights are reserved by the author until a
license file is added for it. Third-party components keep their own
licenses — for example CPython (PSF License) and yt-dlp (Unlicense).
Microsoft runtime prerequisites (Windows App SDK, Visual C++
Redistributable) are redistributed only as part of the Windows
installer, under Microsoft's terms.

Exception: the experimental [`LomaTunes-Compose/`](LomaTunes-Compose/)
tree (branch `experiment/compose-simpmusic-ui`) is licensed as a whole
under the **GNU General Public License v3.0**, because its visual
layer is copied/adapted from
[SimpMusic](https://github.com/maxrave-dev/SimpMusic) by maxrave-dev
and contributors (commit `04b39c5f1021d53e4486c074317e1cb0448a207b`,
GPL-3.0; its `core` submodule was not incorporated). Credits,
modifications and the full license text are in
[`LomaTunes-Compose/NOTICE.md`](LomaTunes-Compose/NOTICE.md),
[`LomaTunes-Compose/THIRD_PARTY_NOTICES.md`](LomaTunes-Compose/THIRD_PARTY_NOTICES.md)
and [`LomaTunes-Compose/LICENSE`](LomaTunes-Compose/LICENSE). This
does not relicense the React Native Android/Windows apps, which do not
contain that code. There is no partnership with or endorsement by the
SimpMusic developers.
