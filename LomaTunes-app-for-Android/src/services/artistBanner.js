/**
 * Artist banner sizing - LomaTunes
 *
 * Davi 2026-12-27 (0.4.28Testing): the artist banner came back
 * incomplete / not full and without a visible gradient. The hero
 * sat inside the 1500px-capped page column, so on a wide window
 * the photo stopped short of both edges with hard vertical cuts,
 * and its fixed 340px height cover-cropped the wide header photo
 * (YouTube Music immersive headers are about 2.4:1) down to a
 * thin strip. The hero now bleeds the full page width (only the
 * text sections keep the 1500px cap) and its height follows the
 * banner's own aspect ratio, clamped so a phone still gets a
 * usable hero and a very wide window does not get an 800px one:
 * inside those clamps the complete image shows, uncropped.
 */

// YouTube Music immersive-header ratio, used until the server
// aspect arrives (and for square-avatar fallbacks, which have no
// banner ratio of their own).
export const DEFAULT_BANNER_ASPECT = 2.4;
export const MIN_HERO_HEIGHT = 260;
export const MAX_HERO_HEIGHT = 520;

export function artistHeroHeight(width, aspect) {
  const safeWidth = Number(width);
  const bannerWidth = Number.isFinite(safeWidth) && safeWidth > 0
    ? safeWidth : 1200;
  const safeAspect = Number(aspect);
  // Only a genuinely wide image defines the banner shape; a
  // square avatar (aspect ~1) must not make a square hero.
  const ratio = Number.isFinite(safeAspect) && safeAspect > 1.3
    ? safeAspect : DEFAULT_BANNER_ASPECT;
  const completeHeight = bannerWidth / ratio;
  return Math.round(Math.min(
    MAX_HERO_HEIGHT, Math.max(MIN_HERO_HEIGHT, completeHeight)));
}
