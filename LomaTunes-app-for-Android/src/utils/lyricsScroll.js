/**
 * Synced-lyrics scroll anchoring.
 *
 * Default (Android, TV, Windows portrait/stacked): the active line is
 * centered, with half a viewport of breathing room at both ends so
 * even the first and last lines can sit in the middle.
 *
 * Windows side-by-side (landscape, Davi 2026-12-20): same scrolling
 * behavior, only anchored higher -- the active line sits at a
 * quarter of the panel height instead of the middle, so the lyrics
 * appear further up instead of starting in the lower half with a
 * large empty area above. Nothing else changes.
 */

const WINDOWS_WIDE_ANCHOR = 0.25;
const CENTER_ANCHOR = 0.5;

function anchorFor(windowsWide) {
  return windowsWide ? WINDOWS_WIDE_ANCHOR : CENTER_ANCHOR;
}

export function lyricsContentPadding(windowsWide, viewportHeight) {
  const viewport = Math.max(0, Number(viewportHeight) || 0);
  const anchor = anchorFor(windowsWide);
  return { paddingTop: viewport * anchor, paddingBottom: viewport * (1 - anchor) };
}

/** Desired scroll offset keeping the active line at the anchor. */
export function lyricsDesiredOffset({ windowsWide, viewport, contentHeight, lineY, lineHeight }) {
  const maxOffset = Math.max(0, contentHeight - viewport);
  const targetCenter = lineY + lineHeight / 2;
  return Math.min(maxOffset, Math.max(0, targetCenter - viewport * anchorFor(windowsWide)));
}
