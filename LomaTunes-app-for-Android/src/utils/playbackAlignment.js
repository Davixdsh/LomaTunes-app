/** Positive offset means the clip's music starts later than the studio audio. */
export function alignedPlaybackPosition(positionMs, from, to, offsetMs = 0, replayMs = 2000) {
  const delta = from === to ? 0 : to === 'video' ? offsetMs : -offsetMs;
  return Math.max(0, (Number(positionMs) || 0) + (Number(delta) || 0) - replayMs);
}
