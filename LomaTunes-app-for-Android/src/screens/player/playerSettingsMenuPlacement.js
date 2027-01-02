'use strict';
/**
 * Player three-dot menu placement (pure, unit-testable).
 *
 * Davi (2026-12-27): the menu content was cut/offscreen low on
 * the screen. Move it up: prefer opening in the upper part,
 * above the three-dot button, whenever possible -- covering the
 * button itself is acceptable -- and always keep the whole
 * panel inside the window. It only opens below the button when
 * the button sits so near the top that there is no usable room
 * above it (and more room below).
 *
 * The result is top-anchored (never bottom-anchored): with a
 * bottom anchor an auto-height panel whose content measures
 * taller than the estimate grows upward past the top edge;
 * top-anchored with maxHeight clamped to the window's bottom
 * margin, extra content scrolls inside the panel instead of
 * leaving the screen. All coordinates are window coordinates;
 * the caller converts to overlay-local coordinates.
 */
const MARGIN = 8;
const GAP = 8;
// Below this much room above the button, "above" is not a real
// option: a sliver of panel pinned to the top with everything
// scrolling is worse than opening below into the larger space.
const MIN_ABOVE = 240;

function computePlayerSettingsMenuPlacement({
  windowWidth,
  windowHeight,
  anchor,
  panelWidth,
  neededHeight,
}) {
  // Non-finite inputs (unmeasured anchor/window) fall back
  // instead of propagating NaN into the panel style, and a
  // window narrower than the 120 minimum still gets a panel
  // that fits inside it rather than one hanging off the edge.
  const finite = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  };
  const winWidth = Math.max(0, finite(windowWidth, 0));
  const winHeight = Math.max(0, finite(windowHeight, 0));
  const width = Math.min(
    Math.max(120, finite(panelWidth, 120)),
    Math.max(0, winWidth - MARGIN * 2));
  const needed = Math.max(120, finite(neededHeight, 0));
  const ax = Number(anchor?.x);
  const ay = Number(anchor?.y);
  const aw = Number(anchor?.width);
  const ah = Number(anchor?.height);
  const anchorOk = [ax, ay, aw, ah].every(Number.isFinite) && aw > 0;
  // Right edge aligned with the button's right edge (YouTube
  // dropdown); left-aligned with the button when right-aligning
  // would run off the left edge. Either way clamped on screen.
  let left = winWidth - width - 16;
  if (anchorOk) {
    const rightAlignedLeft = ax + aw - width;
    left = rightAlignedLeft >= MARGIN ? rightAlignedLeft : ax;
  }
  left = Math.min(
    Math.max(MARGIN, left),
    Math.max(MARGIN, winWidth - width - MARGIN));

  let top;
  let placement;
  if (!anchorOk) {
    // Unanchored fallback: upper part of the window, right side,
    // whole panel visible (it used to hang 96 DIP off the bottom
    // and could still run past the top on short windows).
    top = Math.max(MARGIN, winHeight - 96 - needed);
    placement = 'fallback';
  } else {
    const spaceAbove = ay - GAP - MARGIN;
    const spaceBelow = winHeight - MARGIN
      - (ay + ah + GAP);
    if (needed <= spaceAbove) {
      // Fits above the button with the usual gap.
      top = ay - GAP - needed;
      placement = 'above';
    } else if (spaceAbove >= MIN_ABOVE || spaceAbove >= spaceBelow) {
      // Does not fit above with a gap, but the upper part is
      // still where it belongs: slide up only as far as needed,
      // letting the panel's bottom edge cover the button (Davi
      // 2026-12-27) instead of flipping below or cutting the
      // top offscreen. Bottom edge at the button's bottom when
      // that fits the needed height, otherwise pinned to the
      // top margin.
      top = Math.max(MARGIN, ay + ah - needed);
      placement = 'above-cover';
    } else {
      // Button near the top: open below it, clamped so the
      // whole panel stays inside the window.
      top = Math.min(
        ay + ah + GAP,
        Math.max(MARGIN, winHeight - MARGIN - needed));
      placement = 'below';
    }
  }
  top = Math.min(
    Math.max(MARGIN, top),
    Math.max(MARGIN, winHeight - MARGIN - 120));
  // The panel may grow past the estimate (content measuring
  // taller) only down to the bottom margin; beyond that it
  // scrolls internally. The whole panel is always on screen.
  const maxHeight = Math.max(
    0, winHeight - MARGIN - top);
  return { left, top, width, maxHeight, placement };
}

module.exports = {
  computePlayerSettingsMenuPlacement,
  PLAYER_SETTINGS_MENU_MARGIN: MARGIN,
};
