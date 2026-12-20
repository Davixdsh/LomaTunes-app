# InnerTube provider and Python dependency evaluation

Status after the yt-dlp/ytmusicapi removal:

- Search (music and regular video), suggestions, metadata, streams,
  playlist import (YouTube, YouTube Music, Deezer, ListenBrainz matching),
  offline/audio/video file downloads and cache cleanup run through
  LomaTunes' own InnerTube provider (`shared/python/ytdlp/innertube.py`,
  the single source for Android and Windows) plus direct HTTP downloads.
- No third-party Python packages remain: `shared/python/requirements.txt`
  is empty of dependencies, Chaquopy installs nothing from pip, and the
  Windows installer/distribution scripts strip legacy packages
  (yt_dlp, ytmusicapi, romanization dictionaries) from the immutable
  Python payload before the app runs. The Windows installer is still the
  traditional NSIS installer (`installer/LomaTunes.nsi`,
  `LomaTunes-Setup-<version>.exe`).
- Romanization fallback is standard-library only: provider
  transliteration first, then algorithmic kana/Hangul. Kanji/hanzi without
  provider transliteration return unavailable instead of inventing a
  reading, because that needs dictionary data.

## Can CPython/Chaquopy be removed entirely?

Viable, in stages, but not a drop-in deletion today:

1. InnerTube in shared JavaScript is feasible: search, suggestions,
   playlist browse, metadata and stream selection are plain JSON POSTs
   and parsing, and React Native/Hermes `fetch` exists on Android and
   Windows. Client identity headers must be verified per platform
   (fetch may restrict some headers), so stream extraction needs a
   device proof before Python is dropped.
2. File work still needs native code: offline downloads with progress and
   cancellation, cache cleanup with path allowlisting, Android
   `filesDir/offline` and Windows `%LOCALAPPDATA%\LomaTunes\offline`.
   That means a small Kotlin module on Android and a small C++ TurboModule
   on Windows replacing the Python bridges, not pure JS.
3. Romanization kana/Hangul ports to JS trivially; kanji/hanzi stay
   provider-only, as they already are without dictionaries.
4. Removing CPython would shrink the Windows installer (no Python payload
   download) and the Android APK (no Chaquopy), and the NSIS installer
   would lose its payload step. It also touches native linking
   (`python312.lib`), Codegen specs, the workflow gates and the delta
   updater manifest, so it needs a real Windows build plus an Android
   build by Davi to prove.

Recommendation: keep the standard-library-only Python provider now (zero
third-party dependencies), and treat JS InnerTube + native file modules as
a separate, build-proven migration instead of bundling it into this change.
