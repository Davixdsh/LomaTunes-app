/**
 * Shared adaptive layout breakpoints (Android portrait + Windows resizing).
 *
 * Davi's recording showed the old player keeping a large fixed cover on the
 * left while the Windows window narrowed: the lyrics panel was squeezed,
 * words were cut at the right edge and the title competed with the cover.
 * The rule now is explicit:
 *
 * - Side-by-side (cover left, lyrics/controls right) only when the window
 *   is genuinely wide enough for both columns.
 * - Below that, the player stacks: lyrics stay on top at full width and
 *   the cover + song title + artist move to the bottom identity row.
 *
 * Home and Playlist use the same breakpoints for padding, card/mosaic
 * sizes and title scale so narrowing the window never overlaps content.
 */

export const BREAKPOINTS = {
  compact: 600,
  medium: 900,
  expanded: 1200,
  // 1280, not 1120: Davi's 0.3.0 test window was ~1181px wide and the
  // 1120 rule still kept a ~485px cover beside squeezed lyrics. Only a
  // near-maximized 1366px window (or TV) earns both columns.
  playerSideBySide: 1280,
};

function dimension(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function getAdaptiveLayout(width, height, options = {}) {
  const isTV = options.isTV === true;
  const platformOS = options.platformOS || '';
  const safeWidth = dimension(width, 390);
  const safeHeight = dimension(height, 844);
  const aspectRatio = safeWidth / safeHeight;
  // Android TV reports dp, not pixels: a 1080p TiVo is 960x540dp,
  // below every wide threshold, so the player fell back to the
  // stacked phone layout Davi saw. A TV is wide by definition.
  const tvLandscape = isTV && aspectRatio >= 1.25;
  const breakpoint = tvLandscape ? 'wide' : safeWidth < BREAKPOINTS.compact
    ? 'compact'
    : safeWidth < BREAKPOINTS.medium
      ? 'medium'
      : safeWidth < BREAKPOINTS.expanded
        ? 'expanded'
        : 'wide';
  const isCompact = breakpoint === 'compact';
  const isPortrait = safeHeight >= safeWidth;

  // Both columns need real room: a 900px-wide window is landscape, but a
  // ~340px cover plus a readable lyrics column does not fit there.
  const playerSideBySide = (tvLandscape || safeWidth >= BREAKPOINTS.playerSideBySide) && aspectRatio >= 1.25;
  const playerStacked = !playerSideBySide;

  const pagePadding = isCompact ? 16 : breakpoint === 'medium' ? 22 : 34;
  const artworkSize = playerSideBySide
    ? clamp(Math.min(safeHeight * 0.68, safeWidth * 0.36), 220, 520)
    // Stacked cover never fills a narrow window on its own (the ~530px
    // recording was cover-only): cap by width share and absolute size.
    : clamp(Math.min(safeWidth * 0.72, safeHeight * 0.44), 160, 340);
  // Windows stacked (portrait/narrow): Davi's 0.5.3 portrait test
  // had the lyrics squeezed at the top -- the generic stacked cap
  // (62% of height, max 720) wastes a tall window. Windows
  // stacked gives lyrics everything except the identity artwork
  // and the fixed chrome (content padding + identity margin +
  // bottom padding, mirrored in PlayerAudioView.windows), with a
  // smaller artwork floor so short windows keep lyrics room.
  // Android and side-by-side keep the exact previous numbers.
  const windowsPhoneLikeEarly = platformOS === 'windows' && !isTV
    && (safeWidth < BREAKPOINTS.compact
      || (isPortrait && safeWidth < BREAKPOINTS.medium));
  const windowsStacked = platformOS === 'windows' && playerStacked;
  // In stacked lyrics mode the cover becomes a bottom identity thumbnail:
  // large enough to recognize, small enough that lyrics keep the top.
  const lyricsArtworkSize = playerSideBySide
    ? artworkSize
    : windowsStacked
      ? clamp(Math.min(safeWidth * 0.42, safeHeight * 0.24), 112, 220)
      : clamp(Math.min(safeWidth * 0.42, safeHeight * 0.30), 128, 220);
  // Lyrics get most of the height (Davi): the cover/identity block
  // moved down, so more previous and next lines stay visible around
  // the centered active line.
  const lyricsChrome = (isCompact ? 16 : 20) + 24 + 24;
  const lyricsHeight = playerSideBySide
    ? Math.max(220, safeHeight * (tvLandscape ? 0.78 : 0.88))
    : windowsStacked
      ? Math.max(240, safeHeight - lyricsArtworkSize - lyricsChrome)
      : clamp(safeHeight * 0.62, 240, 720);

  // Player recommendations (Davi): 4 cards per row when there is room,
  // but on narrow screens 4 small covers are unreadable -- 2 per row
  // with covers twice as wide. Same 900 narrow threshold as the top
  // bar, measured from the real available width, not the platform.
  const recommendationColumns = safeWidth < BREAKPOINTS.medium ? 2 : 4;

  const cardSize = isCompact
    ? clamp(safeWidth * 0.42, 128, 150)
    : breakpoint === 'medium'
      ? 170
      : clamp(safeWidth / 7, 180, 250);

  // Navigation shell: a phone gets the tab bar at the bottom like a
  // mobile app; TV/tablet/wide keep the top bar Davi approved.
  // Davi 2026-12-26: a small or portrait Windows window uses the
  // same Android phone interface (bottom tabs, stacked player),
  // keeping only the Windows-only buttons. Portrait means taller
  // than wide below the medium breakpoint, so a maximized or
  // landscape desktop window never moves its approved top bar.
  const isMobilePhone = platformOS === 'android' && !isTV && safeWidth < BREAKPOINTS.compact;
  const isWindowsPhoneLike = windowsPhoneLikeEarly;
  const isPhoneLike = isMobilePhone || isWindowsPhoneLike;
  const navPosition = isPhoneLike ? 'bottom' : 'top';
  // Phone-like shell is 65 tall (64 tabs + 1 top border in
  // TopTabBar bottomShell); reserving 64 overlapped it by 1px.
  const navHeight = isPhoneLike ? 65 : isTV || safeWidth >= 800 ? 92 : 82;

  return {
    isTV,
    isMobilePhone,
    isWindowsPhoneLike,
    isPhoneLike,
    navPosition,
    navHeight,
    width: safeWidth,
    height: safeHeight,
    aspectRatio,
    breakpoint,
    isCompact,
    isPortrait,
    pagePadding,
    playerSideBySide,
    playerStacked,
    // Stacked lyrics always come first; identity (cover/title/artist)
    // is rendered after them, at the bottom.
    stackedLyricsFirst: playerStacked,
    artworkSize,
    lyricsArtworkSize,
    lyricsHeight,
    cardSize,
    recommendationColumns,
    greetingFontSize: isCompact ? 28 : 32,
    playlistHeaderWide: safeWidth >= BREAKPOINTS.medium && !isPortrait,
    playlistMosaicSize: safeWidth >= BREAKPOINTS.medium && !isPortrait
      ? clamp(safeWidth * 0.24, 200, 232)
      : clamp(safeWidth - pagePadding * 2, 180, 232),
    playlistTitleFontSize: isCompact ? 36 : breakpoint === 'medium' ? 42 : 48,
    playlistTrackArtworkSize: isCompact ? 48 : 56,
  };
}

/** Lyrics font from the actual panel width, never the whole window. */
export function lyricsFontSize(panelWidth, fontScale = 1) {
  const width = dimension(panelWidth, 360);
  const scale = dimension(fontScale, 1);
  return Math.round(clamp(width * 0.065, 21, 42) * scale);
}
