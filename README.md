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
- Local profiles with playlists, favorites, preferences, and history
  stored on the device; optional Google/YouTube sign-in for account
  recommendations and library
- TV-friendly focus navigation with a remote control on Android
- Downloads for offline listening on Android

## Repository layout

| Folder | What it is |
| --- | --- |
| [`LomaTunes-app-for-Android/`](LomaTunes-app-for-Android/) | The Android app: React Native + Expo, Kotlin/Java native modules, and standard-library-only Python services (own InnerTube provider) embedded with Chaquopy. |
| [`shared/python/`](shared/python/) | The single shared Python source (`ytdlp/` package, standard library only): embedded in Android with Chaquopy and copied to `runtime/python-app` for Windows at build time. |
| [`LomaTunes-app-for-Windows/`](LomaTunes-app-for-Windows/) | The Windows app under development: React Native for Windows (Fabric/New Architecture, Hermes), CPython embedded in-process through a C++ TurboModule, a native MediaPlayer-based player, and an NSIS installer. It imports the shared interface directly from the Android `src/` folder. |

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

Lyrics come from the LomaLyricsEngine providers. Search, playlists,
streams and downloads use LomaTunes' own InnerTube provider
(standard library only; no yt-dlp or ytmusicapi).

## YouTube account and the optional web session (transparency)

Everything — audio, music video, lyrics, music search, Home
recommendations and the next-song queue — works with no YouTube
account at all: Home and queue then follow the local profile on
the device (listened songs, favorites, playlists, searches), plus
anonymous radio seeded by that local taste, and music search is
the same anonymous YouTube Music search for everyone. A brand-new person with no history sees a starter
shelf on Home that becomes personal as they listen. There is no
Spotify/Deezer/Apple Music login or import.

Two optional, separate ways to connect a YouTube account exist in
the login screen:

1. **Official code login** (device code, approved on Google's page):
   identity, account playlists, and opt-in saving of real listening
   progress to YouTube history.
2. **YouTube Music web session** (off by default, explicit consent
   screen first): you sign in on Google's official page shown inside
   the app (WebView2 on Windows, system WebView on Android; password
   and 2FA are typed only on Google's page). The app then stores the
   complete web session — it is a full browser credential, not a
   scoped token — encrypted on that device and local profile only
   (DPAPI CurrentUser on Windows, AndroidKeyStore AES-GCM on
   Android), used only for the personalized Home, next-song queue
   and music-search ranking, in direct requests from the device to
   YouTube/Google — never for extraction, downloads or history.
   All session data stays on the user's own device and goes nowhere
   else: no LomaTunes server, no cloud, no third parties, no
   telemetry. It can be deleted in the app at any time; deleting it
   in the app does not revoke it at Google. Google may block sign-in
   inside an embedded browser for some accounts; the app reports
   that and keeps working without it.

Honest limit: encrypted storage protects against another user, a
stolen disk and casual file reading. A malicious program already
running as the same Windows user could still ask Windows to
decrypt, because Win32 has no per-app sandbox. No absolute
protection is promised.

## Getting started

- Android: see [`LomaTunes-app-for-Android/README.md`](LomaTunes-app-for-Android/README.md).
- Windows: see [`LomaTunes-app-for-Windows/README.md`](LomaTunes-app-for-Windows/README.md).

Configuration values are supplied through environment variables /
CI secrets and are never committed to this repository.

## Trademarks and third-party services

LomaTunes is an independent, unofficial project. It is not affiliated
with, endorsed by, or sponsored by Google, YouTube, Spotify, or any
other service mentioned. YouTube, YouTube Music, Android, Windows, and
all other product names are trademarks of their respective owners.

Using third-party services through this app may be subject to those
services' terms. You are responsible for how you use the app and for
respecting copyright and the rights of content owners.

## License

No license has been chosen yet for the LomaTunes source code; all
rights are reserved by the author until a license file is added.
Third-party components keep their own licenses — for example CPython
(PSF License). Microsoft runtime prerequisites
(Windows App SDK, Visual C++ Redistributable) are redistributed only
as part of the Windows installer, under Microsoft's terms.
