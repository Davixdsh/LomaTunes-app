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
  // Neighbours of a lifted long word slide apart by at most this much;
  // beyond it the scale itself gives way instead of pushing the row
  // off the lyric area. A small real gap is always kept.
  wordSpreadMaxPx: 14,
  wordMinGapPx: 3,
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
/**
 * Emphasis strength from the word's REAL sustained duration — the
 * Apple Music behaviour (via the AMLL reference behaviour, not its
 * code): relevance is duration, never random or semantic. A word
 * just past the threshold lifts a little, a held note lifts more,
 * and the curve flattens so very long words do not keep growing;
 * the last word of the line gets a modest extra. Calibrated to stay
 * visible at the threshold (Davi found the first pass imperceptible)
 * while a merely-qualifying word no longer jumps at full scale,
 * which also reduces neighbour overlap at the source.
 */
export function wordEmphasisStrength(durationMs, isLastWord = false) {
  const duration = finite(durationMs);
  if (duration === null || duration <= 0) {
    return { scale: 1, liftPx: 0 };
  }
  const t = Math.min(1, Math.max(0,
    (duration - LYRICS_ANIMATION.wordMinDurationMs) / 1000));
  const eased = Math.sqrt(t);
  let excess = 0.05 + 0.06 * eased;
  let liftPx = 2.5 + 2 * eased;
  if (isLastWord) {
    excess *= 1.3;
    liftPx *= 1.15;
  }
  return {
    scale: Math.min(LYRICS_ANIMATION.wordMaxScale, 1 + excess),
    liftPx: Math.min(5, liftPx),
  };
}

function normalizedWordText(word) {
  const segments = Array.isArray(word?.segments) ? word.segments : [];
  return segments.map((segment) => String(segment?.text || '')).join('')
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

export function wordEmphasisIntervals(words, syncLevel, declaredWordTiming = false) {
  if (syncLevel !== 'word' || declaredWordTiming !== true || !Array.isArray(words)) return [];
  // Davi (2026-12-29): when the closing word repeats in the line
  // ("It's JENNIE, JENNIE, JENNIE..."), every repetition animates,
  // not only the last one. A contiguous repetition run counts the
  // same ("lethal, lethal, lethal, le-le-le-le-"): each occurrence
  // of the repeated word gets the last-word treatment, still only
  // on real provider word timing and with duration-based strength.
  const texts = words.map(normalizedWordText);
  const lastText = texts[texts.length - 1] || '';
  const inRepeatRun = texts.map((text, index) => {
    if (!text) return false;
    if (lastText && text === lastText &&
        texts.filter((item) => item === text).length > 1) return true;
    return text === texts[index - 1] || text === texts[index + 1];
  });
  const intervals = [];
  words.forEach((word, wordIndex) => {
    const segments = Array.isArray(word?.segments) ? word.segments : [];
    if (segments.length !== 1) return;
    const startMs = finite(segments[0]?.startMs);
    const endMs = finite(segments[0]?.endMs);
    if (startMs === null || endMs === null || endMs <= startMs) return;
    const durationMs = endMs - startMs;
    const isLastWord = wordIndex === words.length - 1;
    const repeated = inRepeatRun[wordIndex] === true;
    if (durationMs <= LYRICS_ANIMATION.wordMinDurationMs &&
        !isLastWord && !repeated) return;
    const strength = wordEmphasisStrength(durationMs, isLastWord || repeated);
    intervals.push({
      wordIndex,
      startMs,
      endMs,
      durationMs,
      isLastWord,
      repeated,
      scale: strength.scale,
      liftPx: strength.liftPx,
    });
  });
  return intervals;
}

/**
 * How a lifted word makes room for itself (Davi, 2026-12-29: a long
 * word in a tight line overlapped its neighbours).
 *
 * Scaling is a transform, so layout does not move: the word grows by
 * half its extra width on EACH side, eating the real space margin
 * first. Whatever growth remains beyond that margin (keeping a small
 * gap) is returned as `spreadPx` — the distance same-row neighbours
 * slide away, in sync with the lift. When the row has no room to
 * spread (maxExpansionPx from the measured row geometry), the scale
 * is reduced instead, so the word never covers a neighbour and the
 * row never leaves the lyric area.
 */
export function wordEmphasisSpread({ wordWidth, spaceWidth, maxExpansionPx, targetScale } = {}) {
  const width = finite(wordWidth);
  const space = finite(spaceWidth);
  const target = finite(targetScale);
  const wantedScale = target === null
    ? LYRICS_ANIMATION.wordScale
    : Math.min(LYRICS_ANIMATION.wordMaxScale, Math.max(1, target));
  if (width === null || width <= 0 || space === null || space < 0) {
    return { scale: wantedScale, spreadPx: 0 };
  }
  const cap = finite(maxExpansionPx);
  const roomPx = Math.max(0, space - LYRICS_ANIMATION.wordMinGapPx
    + LYRICS_ANIMATION.wordSpreadMaxPx);
  const allowedPx = cap === null ? roomPx : Math.max(0, Math.min(roomPx, cap));
  const wantedPx = (width * (wantedScale - 1)) / 2;
  const expansionPx = Math.min(wantedPx, allowedPx);
  return {
    scale: 1 + (2 * expansionPx) / width,
    spreadPx: Math.max(0, expansionPx - space + LYRICS_ANIMATION.wordMinGapPx),
  };
}

/**
 * Asymmetric room-making for one lifted word in its measured row.
 *
 * The symmetric model failed left-aligned rows (side-by-side player):
 * no slack on the left meant no spread and the first word lost its
 * scale entirely, even with the whole right side free. Here the word
 * itself may shift toward the side that has room, neighbours on each
 * side slide by their own amount (capped), and only when no
 * combination fits does the scale give way. A word alone in its row
 * is bounded only by the row edges. All movement is transform-only:
 * no margin/padding/fontSize animation, so the line never reflows.
 *
 * slackLeftPx/slackRightPx: free space at the row's ends.
 * edgeLeftPx/edgeRightPx: distance from the word's edges to the
 * lyric-area edges (including the line padding it may borrow).
 */
export function wordEmphasisLayout({
  wordWidth, spaceWidth, targetScale,
  hasLeft = false, hasRight = false,
  slackLeftPx = 0, slackRightPx = 0,
  edgeLeftPx = Infinity, edgeRightPx = Infinity,
} = {}) {
  const width = finite(wordWidth);
  const space = finite(spaceWidth);
  const target = finite(targetScale);
  const wantedScale = target === null
    ? LYRICS_ANIMATION.wordScale
    : Math.min(LYRICS_ANIMATION.wordMaxScale, Math.max(1, target));
  const still = { scale: wantedScale, wordShiftPx: 0, spreadLeftPx: 0, spreadRightPx: 0 };
  if (width === null || width <= 0 || space === null || space < 0) return still;
  const capLeft = hasLeft
    ? Math.min(LYRICS_ANIMATION.wordSpreadMaxPx, Math.max(0, finite(slackLeftPx) || 0))
    : 0;
  const capRight = hasRight
    ? Math.min(LYRICS_ANIMATION.wordSpreadMaxPx, Math.max(0, finite(slackRightPx) || 0))
    : 0;
  const edgeLeft = finite(edgeLeftPx) === null ? Infinity : Math.max(0, edgeLeftPx);
  const edgeRight = finite(edgeRightPx) === null ? Infinity : Math.max(0, edgeRightPx);
  const shiftCap = LYRICS_ANIMATION.wordSpreadMaxPx;
  // Feasible word-shift interval for a given per-side expansion.
  const shiftRange = (expansionPx) => {
    const need = Math.max(0, expansionPx - space + LYRICS_ANIMATION.wordMinGapPx);
    const low = Math.max(
      expansionPx - edgeLeft,
      hasLeft ? need - capLeft : -shiftCap,
      -shiftCap,
    );
    const high = Math.min(
      edgeRight - expansionPx,
      hasRight ? capRight - need : shiftCap,
      shiftCap,
    );
    return low <= high ? { low, high, need } : null;
  };
  const wantedPx = (width * (wantedScale - 1)) / 2;
  let expansionPx = wantedPx;
  if (!shiftRange(expansionPx)) {
    // Largest feasible expansion below the wanted one (feasibility is
    // monotone: less growth never needs more room).
    let lo = 0;
    let hi = wantedPx;
    for (let step = 0; step < 24; step += 1) {
      const mid = (lo + hi) / 2;
      if (shiftRange(mid)) lo = mid;
      else hi = mid;
    }
    expansionPx = lo;
  }
  const range = shiftRange(expansionPx) || { low: 0, high: 0, need: 0 };
  const wordShiftPx = Math.min(range.high, Math.max(range.low, 0));
  return {
    scale: 1 + (2 * expansionPx) / width,
    wordShiftPx,
    spreadLeftPx: hasLeft ? Math.min(capLeft, Math.max(0, range.need - wordShiftPx)) : 0,
    spreadRightPx: hasRight ? Math.min(capRight, Math.max(0, range.need + wordShiftPx)) : 0,
  };
}

export function wordEmphasisAt(words, syncLevel, positionMs, declaredWordTiming = false) {
  const position = finite(positionMs);
  if (position === null) return null;
  return wordEmphasisIntervals(words, syncLevel, declaredWordTiming)
    .find((interval) => position >= interval.startMs && position < interval.endMs) || null;
}
