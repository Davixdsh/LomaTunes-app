# License and decisions — GPL-3.0 consequences and Davi's decision

This is the decision record for the Compose experiment. It is not
legal advice; it states the engineering consequences and the decision
Davi took explicitly on 2026-12-17.

## Facts

- SimpMusic (https://github.com/maxrave-dev/SimpMusic) is licensed
  under the **GNU General Public License v3.0**. The visual layer in
  this tree is copied/adapted from commit
  `04b39c5f1021d53e4486c074317e1cb0448a207b` (40 files carry the
  attribution header; mapping in `UI_MAPPING.md`, record in
  `NOTICE.md`, full license text in `LICENSE`).
- SimpMusic's `core` submodule (https://github.com/maxrave-dev/core,
  pinned `1670c8cc` upstream) is also **GPL-3.0**. No `core` code is
  in this tree; the backend stays LomaTunes' Python
  (`ytmusicapi` + `yt-dlp`).
- The rest of the LomaTunes repository currently has **no license
  chosen** (all rights reserved, per the root README), and the
  repository itself is public. Production Android/Windows apps are
  React Native and contain none of this code.
- This experiment lives on the branch
  `experiment/compose-simpmusic-ui` (from `windows-desktop`). It has
  not been built or released; Davi authorized publishing this branch's
  source (see Decision below).

## Consequence: this tree is a GPL-3.0 derivative work

Adapting SimpMusic's UI code — even rewritten over LomaTunes
contracts, renamed and recolored — produces a derivative work. Under
GPL-3.0:

1. **Private/local use is unrestricted.** Experimenting on this
   machine, on a local branch, triggers no obligations.
2. **Distribution triggers copyleft.** Pushing this branch to the
   public GitHub repository, publishing source, or distributing any
   binary (APK, MSI/DMG/DEB, installer) built from this tree is
   distribution. The combined work — including the LomaTunes code
   combined with it in that distribution (Python backend, queue,
   player adapters, reused Windows native engines) — must then be
   licensed under GPL-3.0, with corresponding source available,
   copyright/license notices preserved, changes marked, and no
   additional restrictions imposed.
3. **It does not automatically relicense the existing apps.** The
   React Native Android/Windows code that is not combined with this
   tree keeps its current status. A future Compose-based LomaTunes
   release would be a GPL-3.0 release. The root README now records
   the split: GPL-3.0 for `LomaTunes-Compose/` only, no license chosen
   for the rest.
4. **Dependency licenses are compatible but must be honored**
   (Apache-2.0/MIT libraries, PSF CPython, Unlicense yt-dlp, MIT
   ytmusicapi; romanization packages and ffmpeg need a packaging-time
   check — see `THIRD_PARTY_NOTICES.md` §5). The in-app "Sobre" tab
   (`LegalNoticesScreen.kt`) carries copyright, no-warranty, license
   and attribution notices; a distributed build should also generate
   a complete dependency notices file.

## Decision (Davi, 2026-12-17)

Davi accepted **GPL-3.0 for the `LomaTunes-Compose/` tree only** and
authorized completing the notices, committing and pushing the
`experiment/compose-simpmusic-ui` branch source to the public
repository. The React Native Android/Windows apps and the rest of the
repository are **not** relicensed. No release, APK or installer is
authorized by this decision; any future binary distribution must
comply with GPL-3.0 for the combined work.

Notices completed with this decision: root README credits/license
split, `LICENSE` (full GPL-3.0 text), `NOTICE.md`,
`THIRD_PARTY_NOTICES.md`, per-file attribution headers, and the
in-app "Sobre" legal-notices screen.

## Decisions still pending (Davi)

1. **Scope if it proceeds.** Android + Windows only, or also
   macOS/Linux desktop and iOS (currently skeleton/demo)? TV/D-pad
   support in Compose, or phone/desktop only?
2. **Data layer.** Where do library/playlists/profile/recommendations
   live in Compose (new local store + Firebase sync port, sharing the
   RN data, migration from production installs)?
3. **Lyrics engine port.** Port LomaLyricsEngine rules to Kotlin, or
   keep lyrics logic in Python/shared code behind `LyricsRepository`?
4. **Distribution.** New installer/APK flow for Compose builds vs.
   reusing the Inno/delta/Python-deps pipeline; who builds/signs
   Android (production rule: Davi builds the APK himself).
5. **Branding/i18n.** Poppins (OFL) or another font, icon set final,
   Portuguese-only vs. nine languages, Now Playing style names in a
   public build.

## Pending engineering work (after decisions, roughly in order)

1. First real build with JDK 17+; fix version/API drift
   (`BUILD_AND_TEST.md` blockers).
2. Chaquopy Gradle plugin + Python packaging (Android); native DLL
   build proof (Windows).
3. `UiPlaybackController` presenter (extraction, flip, prefetch,
   recovery ladder) and entry-point wiring on Android/Windows.
4. Video surfaces (Android PlayerView, Windows native surface
   composition), background playback/media session/SMTC exposure.
5. Real repositories: library/playlists/downloads, lyrics engine,
   home/recommendations, cover cache.
6. Profile/Auth/Settings screens, cache-clear buttons, import UI,
   add-to-playlist, lyrics picker.
7. Fix `cache_cleanup` Windows-path bug in the shared Python tree +
   contract test.
8. Complete generated dependency notices file and license files for
   bundled components before any binary distribution.
9. Manual test pass per `BUILD_AND_TEST.md` checklist on real
   Android device and Windows machine before any release claim.
