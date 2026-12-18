# runtime/ (generated, not committed)

`scripts/prepare-python-runtime.ps1` fills this folder at build time:

- `python/` — official CPython 3.12 x64 embeddable distribution
  (`python312.dll`, stdlib zip) + `Lib/site-packages` with yt-dlp,
  ytmusicapi and the romanization dependencies (same pins as Android).
- `python-app/` — build-time copy of `LomaTunes-app-for-Android/python`
  (the shared `ytdlp` package). Source of truth stays in the Android folder.
