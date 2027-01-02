# Windows videoclip: native image leg + LomaAudioEngine audio leg

Davi's design (2026-12-30). The videoclip image is presented by
the native Windows media stack (`MediaPlayerElement`, video
only, always muted) and the sound is played by LomaAudioEngine
(WASAPI), synchronised by position with drift correction. The
WebView2/Shaka clip route was removed whole; the only remaining
WebView2 is the isolated anonymous PO-token mint, which is not
the clip route.

## Why

The WebView2 island acked visible at 1366x768 while presenting
grey on a real machine across many composition fixes, and
Microsoft does not support WebView2 in a pure XamlIsland.
`MediaPlayerElement` is a first-party WinUI control made for
that island. Splitting the legs also removes the join problem:
format 137 (video) feeds the native element through the ranged
HTTP stream (signed URL + client headers, never logged), format
140 (audio) feeds LomaAudioEngine directly. Progressive/local
clips feed the same file to both legs.

## Sync contract

Audio is the master clock. Drift (video - audio): <=40ms
locked; <=250ms fine rate nudge (<=2%); <=1500ms coarse nudge
(<=5%); beyond that the video leg seeks to the audio clock.
Buffering on one leg holds the other after a short grace. Seek
is joint, with its own generation, and the new position is only
published once a frame at the target is presented (paused
included, watchdog with one retry). A shorter video leg holds
its last frame; the audio leg ending ends the clip. Flip waits
for the final translated frame (surface acked) before the
studio audio stops. The HUD wakes on click only and hides after
~3.5s; movement does not renew it.

## Proof

CI (Testing) generates a local synthetic clip and drives the
real modal + native route (F8 harness): centre pixels must be
non-uniform/colourful, two screenshots must differ (motion), a
stationary centre click must wake the HUD, and the measured
drift in the status log must stay bounded. Ack alone never
passes. Final proof is the image on Davi's screen.

## Selection

1080p for the flip, 720p for Windows prefetch reserve; muxed MP4 preferred
when extraction offers it, otherwise the separate 137/140 sides.
The ranged HTTP stream (Range proxy) serves the signed video URL
with its client headers. The bundled `ffmpeg\ffmpeg.exe` remains
for local media work and the CI synthetic clip.
