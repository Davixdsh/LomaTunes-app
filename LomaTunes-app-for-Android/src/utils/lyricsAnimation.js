/**
 * Subtle synchronized-lyrics animation policy.
 *
 * Pure helpers only: no React, no timers and no invented timestamps.
 * The renderer owns Animated values; this module decides whether an
 * effect may run and derives every interval from provider timing.
 */

export const LYRICS_ANIMATION = Object.freeze({
  activeOpacity: 1,
  // Calibrated up on Davi's device test (2026-12-28): the first pass
  // was only visible when staring at it. Still deliberately below the
  // exaggerated bouncing references he rejected.
  inactiveOpacity: 0.34,
  legacyInactiveOpacity: 0.30,
  activeScale: 1.02,
  inactiveScale: 0.93,
  anchorRatio: 0.38,
  legacyAnchorRatio: 0.50,
  opacityDurationMs: 350,
  cascadeDistance: 4,
  cascadeDelayPerLineMs: 45,
  cascadeMaxDelayMs: 180,
  cascadeDurationMs: 650,
  cascadeAmplitudePx: 10,
  wordMinDurationMs: 500,
  wordLiftPx: 4.5,
  wordScale: 1.11,
  wordMaxScale: 1.14,
  interludeMinGapMs: 4000,
});

const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : null;

/**
 * Resolve independent effects from the one user switch. TV, reduced
 * motion and high contrast are hard gates for decorative movement;
 * synchronization and readable emphasis remain available.
 */
export function resolveLyricsAnimation({
  enabled = false,
  reduceMotion = false,
  highContrast = false,
  isTV = false,
  manualNavigation = false,
} = {}) {
  const on = enabled === true;
  const decorative = on && !reduceMotion && !highContrast && !isTV;
  return Object.freeze({
    enabled: on,
    reduced: isTV === true,
    lineEmphasis: decorative,
    cascade: decorative && !manualNavigation,
    wordEmphasis: decorative,
    interludeDots: on && !isTV,
    interludePulse: decorative && !manualNavigation,
    anchorRatio: decorative ? LYRICS_ANIMATION.anchorRatio : LYRICS_ANIMATION.legacyAnchorRatio,
  });
}

export function lineVisualTarget({ active = false, effects, highContrast = false } = {}) {
  if (active) {
    return {
      opacity: 1,
      scale: effects?.lineEmphasis && !highContrast ? LYRICS_ANIMATION.activeScale : 1,
    };
  }
  if (highContrast) return { opacity: 1, scale: 1 };
  if (effects?.lineEmphasis) {
    return {
      opacity: LYRICS_ANIMATION.inactiveOpacity,
      scale: LYRICS_ANIMATION.inactiveScale,
    };
  }
  return { opacity: LYRICS_ANIMATION.legacyInactiveOpacity, scale: 1 };
}

/** Cascade metadata for one row; null means the row does not participate. */
export function cascadeForDistance(distance, effects) {
  const value = finite(distance);
  if (!effects?.cascade || value === null) return null;
  const absolute = Math.abs(value);
  if (absolute === 0 || absolute > LYRICS_ANIMATION.cascadeDistance) return null;
  return {
    delayMs: Math.min(
      LYRICS_ANIMATION.cascadeMaxDelayMs,
      absolute * LYRICS_ANIMATION.cascadeDelayPerLineMs,
    ),
    durationMs: LYRICS_ANIMATION.cascadeDurationMs,
    // Rows settle toward the active line: below starts slightly lower,
    // above starts slightly higher. The active row never jumps.
    fromYPx: value > 0
      ? LYRICS_ANIMATION.cascadeAmplitudePx
      : -LYRICS_ANIMATION.cascadeAmplitudePx,
  };
}

/** Scroll offset that places a measured line center at the anchor. */
export function anchoredScrollOffset({
  lineY,
  lineHeight,
  viewportHeight,
  contentHeight,
  anchorRatio = LYRICS_ANIMATION.legacyAnchorRatio,
} = {}) {
  const y = finite(lineY);
  const height = finite(lineHeight);
  const viewport = finite(viewportHeight);
  const content = finite(contentHeight);
  const anchor = finite(anchorRatio);
  if (y === null || height === null || !viewport || viewport <= 0
    || content === null || anchor === null) return null;
  const maxOffset = Math.max(0, content - viewport);
  const desired = y + height / 2 - viewport * Math.min(1, Math.max(0, anchor));
  return Math.min(maxOffset, Math.max(0, desired));
}

function lineStartMs(line) {
  const time = finite(line?.time);
  if (time !== null) return time * 1000;
  const segmentStart = finite(line?.segments?.[0]?.startMs);
  return segmentStart;
}

function lineEndMs(line) {
  const start = lineStartMs(line);
  const explicit = finite(line?.endMs);
  // Some parsers store endMs === startMs when duration was absent.
  // That is not a declared end and must not confirm an interlude.
  if (explicit !== null && explicit > 0 && (start === null || explicit > start)) return explicit;
  const segments = Array.isArray(line?.segments) ? line.segments : [];
  let end = null;
  for (const segment of segments) {
    const value = finite(segment?.endMs);
    if (value !== null && value > 0 && (start === null || value > start)) end = end === null ? value : Math.max(end, value);
  }
  return end;
}

/**
 * Real interlude at a position. A gap is confirmed only by the next
 * line's real start and either the previous line's real end (explicit
 * endMs or last timed segment) or, for an intro, the song's zero point.
 * Missing end timing therefore produces no dots instead of a guess.
 */
export function interludeAt(lines, positionMs) {
  if (!Array.isArray(lines) || !lines.length) return null;
  const position = finite(positionMs);
  if (position === null || position < 0) return null;

  const firstStart = lineStartMs(lines[0]);
  if (firstStart !== null && firstStart > LYRICS_ANIMATION.interludeMinGapMs
    && position < firstStart) {
    return { afterIndex: -1, startMs: 0, endMs: firstStart, gapMs: firstStart };
  }

  for (let index = 0; index < lines.length - 1; index += 1) {
    const end = lineEndMs(lines[index]);
    const nextStart = lineStartMs(lines[index + 1]);
    if (end === null || nextStart === null) continue;
    const gap = nextStart - end;
    if (gap > LYRICS_ANIMATION.interludeMinGapMs
      && position >= end && position < nextStart) {
      return { afterIndex: index, startMs: end, endMs: nextStart, gapMs: gap };
    }
    if (position < end) return null;
  }
  return null;
}

/** Every confirmed interlude gap, for stable reserved layout. */
export function interludeGaps(lines) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const gaps = [];
  const firstStart = lineStartMs(lines[0]);
  if (firstStart !== null && firstStart > LYRICS_ANIMATION.interludeMinGapMs) {
    gaps.push({ afterIndex: -1, startMs: 0, endMs: firstStart, gapMs: firstStart });
  }
  for (let index = 0; index < lines.length - 1; index += 1) {
    const end = lineEndMs(lines[index]);
    const nextStart = lineStartMs(lines[index + 1]);
    if (end === null || nextStart === null) continue;
    const gap = nextStart - end;
    if (gap > LYRICS_ANIMATION.interludeMinGapMs) {
      gaps.push({ afterIndex: index, startMs: end, endMs: nextStart, gapMs: gap });
    }
  }
  return gaps;
}

/**
 * Eligible word emphasis intervals.
 *
 * Only provider-declared word sync qualifies, and only when a rendered
 * word is exactly one timed segment with a real end after its start.
 * Syllable groups are deliberately excluded: summing syllables would
 * invent a whole-word interval the provider did not declare. Line and
 * plain lyrics likewise return no word intervals.
 */
export function wordEmphasisIntervals(words, syncLevel, declaredWordTiming = false) {
  if (syncLevel !== 'word' || declaredWordTiming !== true || !Array.isArray(words)) return [];
  const intervals = [];
  words.forEach((word, wordIndex) => {
    const segments = Array.isArray(word?.segments) ? word.segments : [];
    if (segments.length !== 1) return;
    const startMs = finite(segments[0]?.startMs);
    const endMs = finite(segments[0]?.endMs);
    if (startMs === null || endMs === null || endMs <= startMs) return;
    const durationMs = endMs - startMs;
    const isLastWord = wordIndex === words.length - 1;
    if (durationMs <= LYRICS_ANIMATION.wordMinDurationMs && !isLastWord) return;
    intervals.push({
      wordIndex,
      startMs,
      endMs,
      durationMs,
      isLastWord,
      scale: Math.min(LYRICS_ANIMATION.wordMaxScale, LYRICS_ANIMATION.wordScale),
      liftPx: LYRICS_ANIMATION.wordLiftPx,
    });
  });
  return intervals;
}

export function wordEmphasisAt(words, syncLevel, positionMs, declaredWordTiming = false) {
  const position = finite(positionMs);
  if (position === null) return null;
  return wordEmphasisIntervals(words, syncLevel, declaredWordTiming)
    .find((interval) => position >= interval.startMs && position < interval.endMs) || null;
}
