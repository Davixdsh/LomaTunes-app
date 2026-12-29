# Third-party notices (videoclip in-flow + anonymous PO token)

- **Shaka Player 5.3.8**, DASH-only compiled build
  (`shaka-player.dash.js`), Apache License 2.0.
  Copyright the Shaka Player authors / Google LLC.
  Full text: `shaka-player-LICENSE.txt`.
  Used inside the local WebView2 clip page to join the separate
  AVC video + AAC audio streams from a locally generated DASH
  manifest, without remux.
- **bgutils-js 4.0.3** (subpaths `bgutils-js/botguard`,
  `bgutils-js/webpo`, `bgutils-js/utils`, bundled to one script),
  MIT License, Copyright (c) 2024 LuanRT.
  Full text: `bgutils-js-LICENSE.txt`.
  Used inside an isolated hidden WebView2 (per-profile user-data
  folder, no account cookies) to mint an anonymous PO token for
  logged-out profiles only.

No GPL/AGPL code is vendored or copied. FreeTube (AGPL) was only
read as an integration reference (isolated webview); no code taken.
