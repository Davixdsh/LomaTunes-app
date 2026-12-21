# Official counterpart + segmentMap flip (shared Android/Windows)

The YouTube Music queue (`youtubei/v1/next`) can carry, per queue
slot, the official alternate version of that slot — studio audio
(ATV) <-> official music video (OMV) — as
`playlistPanelVideoWrapperRenderer.counterpart[0]`, together with a
`segmentMap`: the stretches of shared music on both timelines
(`primaryVideoStartTimeMilliseconds`,
`counterpartVideoStartTimeMilliseconds`, `durationMilliseconds`).
This is the same pair the official Song/Video toggle switches to.

## Contract

- The counterpart is **slot metadata only**. It is never queued,
  never changes queue order or recommendations, and is stored on the
  track object (`track.counterpart`) inside the per-profile queue
  snapshot. Nothing is persisted to disk for it.
- **No login and no Premium are required by the app.** Evidence so
  far is that the pair arrives on authenticated `next` answers
  (the web session); when an anonymous answer carries it, it is
  preserved and used the same way. When it is absent — no session,
  imported playlist, plain search result, slot without a pair —
  the flip keeps the previous behaviour exactly: videoclip search
  on normal YouTube (songs stay on YouTube Music), same-position
  alignment with the manual offset. Diagnostics log only
  `counterpartCount`/`segmentMapCount` per attempt (with the auth
  proof label), never ids or titles, so a manual test can prove
  which mode delivered the pair.
- Flip audio -> clip uses the official OMV counterpart first;
  search is only the fallback (including the excluded-id retry
  when the counterpart itself failed to load). Prefetch of the
  next track resolves through the same path, keeping the Windows
  rules: 720p, no remux during playback, no HLS; the user flip
  asks up to 1080p.
- Position translation (`src/utils/counterpartSync.js`) applies
  only when the clip that actually resolved IS the counterpart:
  - inside a segment: exact offset; the 2s replay margin stays
    inside the segment;
  - before the first segment (intro): distance to the first
    shared music is preserved, clamped at 0;
  - in a gap (extra scene / missing section): clamp to the end of
    the previous shared segment — music is never skipped;
  - after the last segment (outro): distance past the shared
    music is preserved, clamped to target duration - 1s so a flip
    cannot finish the track by itself;
  - invalid/absent map: no translation, previous alignment.
- Flip-button availability is honest per track: counterpart known
  -> "Ver videoclipe" shows; authoritative absence -> it hides.
  Absence is authoritative only when the slot came from a proven
  account queue page that delivered counterparts for other slots
  (so a client limitation that omits them all cannot hide the
  button), or when a completed clip search/prefetch found no
  official videoclip. Without session, in playlists or from plain
  search, absence is "unknown": the button stays and the search
  fallback resolves on click. "Voltar ao áudio" always shows.
- Lyrics are timed to the studio audio. While the counterpart
  clip plays, the lyrics clock translates the clip position back
  to the audio timeline with the inverse map on a separate anchor
  (progress keeps showing clip time); during intro/extra
  scene/outro the lyric holds at the shared-music boundary. No
  word/syllable timestamps are invented.
