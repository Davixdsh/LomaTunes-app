# LomaTunes for Android

The Android version of LomaTunes — the reference implementation and
the most complete one. The interface is currently in Portuguese only.

## Stack

- React Native + Expo (JavaScript interface in `src/`)
- Kotlin/Java native modules in `android/`
- standard-library-only Python services in [`../shared/python/`](../shared/python/) (own InnerTube provider, downloads, playlists, romanization fallback),
  embedded in the app with Chaquopy (single source shared with Windows)
- Local profiles and on-device storage for playlists, favorites,
  preferences, and history; optional Google/YouTube sign-in
- LRCLIB for synchronized lyrics

## Layout

| Path | What it is |
| --- | --- |
| `src/` | Screens (Home, Search, Library, Profile, Player, Auth), components, hooks, and services shared with Windows |
| `android/` | Native Android project and Kotlin/Java modules |
| `../shared/python/` | Shared Python package (`ytdlp/`) for search, extraction, playlists, and romanization |
| `tests/` | JavaScript and Python test suites |
| `reports/` | Historical development reports (in English) |

## Configuration

Configuration values are read from environment variables (see
`.env.example` if present) and are never committed. Create your own
`.env` locally before building.

## Building

Release APKs are built by the maintainer with the project's own
signing key. The GitHub Actions workflow
(`.github/workflows/lomatunes-apk.yml`) builds a debug-signed APK for
pull requests as a compile check.

See the repository root [`README.md`](../README.md) for the project
overview, trademark notice, and license status.
