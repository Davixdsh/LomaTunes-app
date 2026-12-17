# Third-party notices — LomaTunes Compose experiment

This file inventories every third-party component that this tree
(`LomaTunes-Compose/`, branch `experiment/compose-simpmusic-ui`) copies,
adapts or depends on, and the license consequence of each. It
complements [`NOTICE.md`](NOTICE.md), which carries the per-file
SimpMusic attribution table; each adapted source file also carries the
attribution in its header.

> **License decision taken (2026-12-17):** Davi accepted GPL-3.0 for
> this `LomaTunes-Compose/` tree only and authorized publishing this
> branch's source with these notices. The rest of the repository is
> not relicensed. Any binary distribution must comply with GPL-3.0
> for the combined work. See `docs/LICENSE_AND_DECISIONS.md`.

## 1. SimpMusic — GPL-3.0 (copied/adapted code)

- Project: SimpMusic, https://github.com/maxrave-dev/SimpMusic
- Pinned source: commit `04b39c5f1021d53e4486c074317e1cb0448a207b`
- License: GNU General Public License v3.0. Full text in
  [`LICENSE`](LICENSE) in this directory.
- What was taken: only the visual layer — theme/colors/typography,
  icons, app shell/navigation, Home/Search/Library/Playlist screens,
  mini player, the four Now Playing layouts, synced-lyrics view and
  shared visual components — plus the Gradle module shape and aligned
  dependency versions. File-by-file mapping: `docs/UI_MAPPING.md` and
  `NOTICE.md`. 40 files under `composeApp/src` carry the pinned-commit
  attribution header.
- What was **not** taken: the `core` submodule (see §2) and everything
  behind it — no InnerTube/`kotlinYtmusicScraper`, no `domain`/`data`
  modules, no account/login, cast, Last.fm/Discord/Spotify services,
  no SimpMusic players, view models or DI. Verified by grep: the only
  `maxrave`/`simpmusic` strings in the tree are attribution comments.
- Consequence: this tree is a derivative work of SimpMusic. It is
  therefore licensed as a whole under GPL-3.0. Anyone distributing it
  (source, APK, MSI/DMG/DEB, or a merged public branch) must provide
  the corresponding source under GPL-3.0, preserve copyright/license
  notices, mark changes, and may not add further restrictions. Publishing
  this branch in the public LomaTunes repository is distribution,
  accepted by Davi for this tree under GPL-3.0 with these notices
  preserved.

## 2. SimpMusic `core` — GPL-3.0 (not copied, recorded for the decision)

- Project: https://github.com/maxrave-dev/core ("SimpMusic app's core
  modules": `common`, `data`, `domain`, `media`, `service`, including
  the YouTube Music scraper), consumed by SimpMusic as the `core`
  git submodule, pinned at `1670c8cc` in the SimpMusic commit above.
- License: GNU General Public License v3.0 (same as SimpMusic).
- Status here: **no code from `core` is present in this tree.** It is
  listed because (a) it explains why "just take the backend too" is not
  a license-neutral option — any future import of `core` code would be
  GPL-3.0 derivative work in exactly the same way, and (b) the
  catalog/extraction layer here deliberately stays LomaTunes' own
  Python backend instead. If a future decision imports `core`, this
  section and `NOTICE.md` must be updated with the pinned commit and
  the files taken, before any distribution.

## 3. Material Symbols icons — Apache-2.0 (via SimpMusic)

The 31 glyph files in `ui/icon/` (plus `LomaIcons.kt`, adapted from
SimpMusic's `SimpIcons.kt`) are Material Symbols Rounded glyphs
(Google, Apache License 2.0) as generated into Kotlin `ImageVector`s
upstream in SimpMusic. They are redistributed here as part of the
GPL-3.0 derivative work above; the Apache-2.0 origin is recorded in
`NOTICE.md`. No separate icon font/assets are bundled.

## 4. Kotlin/Compose libraries (dependencies, not copied)

Declared in `gradle/libs.versions.toml`; versions aligned with
SimpMusic `04b39c5f` so the adapted code targets the same APIs.

| Component | Version | License |
| --- | --- | --- |
| Kotlin Multiplatform / Compose compiler | 2.5.0 | Apache-2.0 |
| Compose Multiplatform (ui, foundation, runtime, resources, desktop) | 1.13.0 | Apache-2.0 |
| Compose Material 3 | 1.13.0 | Apache-2.0 |
| Android Gradle Plugin | 9.5.3 | Apache-2.0 |
| AndroidX activity-compose / core-ktx | 1.13.0 / 1.19.1 | Apache-2.0 |
| AndroidX Media3 (common, exoplayer, datasource) | 1.11.1 | Apache-2.0 |
| Coil 3 (coil-compose, coil-network-core) | 3.7.0 | Apache-2.0 |
| MaterialKolor | 5.0.1 | MIT |
| kotlinx-coroutines (core/android/swing) | 1.11.0 | Apache-2.0 |
| kotlinx-serialization-json | 2.5.0 | Apache-2.0 |
| AndroidX Lifecycle runtime-compose | 2.11.0 | Apache-2.0 |
| Gradle wrapper | 9.8.1 | Apache-2.0 |

These are ordinary library dependencies: Apache-2.0/MIT are compatible
with GPL-3.0 distribution, and their notices must be preserved in any
distributed build. No dependency license text is vendored in this tree
yet; the in-app "Sobre" tab carries the legal notices, and a release
build should also generate a complete dependency notices file.

## 5. Python backend components (LomaTunes' own tree + its deps)

`backend/python/ytdlp/` is LomaTunes' existing Python backend, copied
from the Windows tree (the superset; see `backend/README.md`). It is
LomaTunes code, but it is distributed here inside a GPL-3.0 tree, so a
combined distribution is GPL-3.0 as a whole (see §1). Its runtime
dependencies, supplied by the platform packaging (Chaquopy pip on
Android, bundled CPython site-packages on Windows), are:

| Component | Role | License |
| --- | --- | --- |
| CPython 3.12 | embedded interpreter (Windows; Chaquopy's on Android) | PSF License |
| yt-dlp | stream/format extraction, downloads | Unlicense (public domain dedication) |
| ytmusicapi | YouTube Music search/metadata | MIT |
| requests | HTTP for search/import | Apache-2.0 |
| pykakasi / hangul-romanize / pypinyin / Unidecode | lyrics romanization (optional; degrade gracefully) | GPL-3.0 / MIT / MIT / GPL-2.0-or-later — verify exact versions at packaging time |

The romanization set deserves a packaging-time check: if GPL-licensed
Python packages are bundled into a distributed build, that is
compatible with this tree being GPL-3.0, but it is one more reason the
combined work cannot be distributed under a non-GPL license without
removing components. Chaquopy itself (Android Python embedding, not yet
wired in Gradle) is MIT-licensed; ffmpeg, used by `video_file` merging
on Android, is LGPL/GPL depending on build — its exact build/license
must be recorded when Android packaging is wired.

## 6. Windows native engines (reused in place, not copied)

`backend/native-windows/` compiles against the existing RN Windows
native sources in `LomaTunes-app-for-Windows/native/` (`EmbeddedPython`,
`PlayerEngine`) by path — no copies in this tree. Those are LomaTunes
code; linking them into a distributed Compose build again makes the
combined work subject to §1. Microsoft runtime components
(`Windows.Media.Playback`, Windows App SDK / VC++ redistributables if
packaged) remain under Microsoft's terms.

## 7. Fonts and assets

No font is bundled. SimpMusic's Poppins was deliberately removed
(`ui/theme/Theme.kt` uses `FontFamily.Default`); re-adding Poppins
requires shipping its SIL OFL 1.1 license text alongside. The Android
launcher icon and strings in `androidApp/src/main/res/` are
experiment-local placeholders.

## 8. Trademarks / services

LomaTunes is independent and unofficial; not affiliated with Google,
YouTube, YouTube Music, Spotify, Apple, SoundCloud or SimpMusic. The
Now Playing style names (Spotify / Apple Music / SoundCloud / Material
3 Expressive) describe visual layouts adapted from SimpMusic and imply
no endorsement. Use of YouTube/YouTube Music through the Python
backend is subject to those services' terms; users are responsible
for respecting copyright and content owners' rights.
