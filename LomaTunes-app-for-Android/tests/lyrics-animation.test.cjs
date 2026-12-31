const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

function loadPure(relative, names) {
  const source = fs.readFileSync(path.join(__dirname, '..', relative), 'utf8')
    .replace(/^export\s+/gm, '');
  return new Function(`${source}; return { ${names.join(', ')} };`)();
}

const animation = loadPure('src/utils/lyricsAnimation.js', [
  'LYRICS_ANIMATION', 'resolveLyricsAnimation', 'lineVisualTarget',
  'cascadeForDistance', 'anchoredScrollOffset', 'interludeAt', 'interludeGaps',
  'wordEmphasisIntervals', 'wordEmphasisAt', 'wordEmphasisSpread', 'wordEmphasisStrength',
  'wordEmphasisLayout',
]);
const preferences = loadPure('src/utils/lyricsPreferences.js', [
  'normalizeLyricsDisplay',
]);
const readSrc = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

test('preference defaults off for new and legacy profiles, preserves other display choices', () => {
  assert.equal(preferences.normalizeLyricsDisplay().subtleAnimation, false);
  assert.equal(preferences.normalizeLyricsDisplay({ fontScale: 1.2, script: 'both' }).subtleAnimation, false);
  const enabled = preferences.normalizeLyricsDisplay({
    fontScale: 1.2, contrast: 'high', script: 'both', language: 'ko',
    subtleAnimation: true, showTranslation: true, translationLanguage: 'en',
  });
  assert.deepEqual(enabled, {
    fontScale: 1.2, contrast: 'high', script: 'both', language: 'ko',
    subtleAnimation: true, showTranslation: true, translationLanguage: 'en',
  });
  assert.equal(preferences.normalizeLyricsDisplay({ subtleAnimation: 'yes' }).subtleAnimation, false);
});

test('effects are independent and hard-gated by TV, reduce motion, contrast and manual navigation', () => {
  const on = animation.resolveLyricsAnimation({ enabled: true });
  assert.equal(on.lineEmphasis, true);
  assert.equal(on.cascade, true);
  assert.equal(on.wordEmphasis, true);
  assert.equal(on.anchorRatio, 0.38);

  const manual = animation.resolveLyricsAnimation({ enabled: true, manualNavigation: true });
  assert.equal(manual.cascade, false);
  assert.equal(manual.lineEmphasis, true);

  for (const gate of [{ reduceMotion: true }, { highContrast: true }, { isTV: true }]) {
    const effects = animation.resolveLyricsAnimation({ enabled: true, ...gate });
    assert.equal(effects.lineEmphasis, false);
    assert.equal(effects.cascade, false);
    assert.equal(effects.wordEmphasis, false);
    assert.equal(effects.anchorRatio, 0.50);
  }
  assert.equal(animation.resolveLyricsAnimation({ enabled: true, isTV: true }).interludeDots, false);
  assert.equal(animation.resolveLyricsAnimation({ enabled: false }).interludeDots, false);
});

test('line targets and cascade stay inside the subtle calibrated bounds', () => {
  const effects = animation.resolveLyricsAnimation({ enabled: true });
  assert.deepEqual(animation.lineVisualTarget({ active: true, effects }), { opacity: 1, scale: 1.02 });
  assert.deepEqual(animation.lineVisualTarget({ active: false, effects }), { opacity: 0.34, scale: 0.93 });
  assert.deepEqual(
    animation.lineVisualTarget({ active: true, effects: animation.resolveLyricsAnimation() }),
    { opacity: 1, scale: 1 },
  );
  assert.deepEqual(
    animation.lineVisualTarget({ active: false, effects: animation.resolveLyricsAnimation() }),
    { opacity: 0.30, scale: 1 },
  );
  assert.deepEqual(
    animation.lineVisualTarget({ active: true, effects, highContrast: true }),
    { opacity: 1, scale: 1 },
  );
  assert.equal(animation.cascadeForDistance(0, effects), null);
  assert.equal(animation.cascadeForDistance(5, effects), null);
  assert.deepEqual(animation.cascadeForDistance(4, effects), {
    delayMs: 180, durationMs: 650, fromYPx: 10,
  });
  assert.deepEqual(animation.cascadeForDistance(-2, effects), {
    delayMs: 90, durationMs: 650, fromYPx: -10,
  });
  // Word emphasis calibration Davi asked to raise after his device
  // test: visibly lifted, still capped below exaggerated references.
  assert.equal(animation.LYRICS_ANIMATION.wordLiftPx, 4.5);
  assert.equal(animation.LYRICS_ANIMATION.wordScale, 1.11);
  assert.ok(animation.LYRICS_ANIMATION.wordScale <= animation.LYRICS_ANIMATION.wordMaxScale);
});

test('anchor offset is real geometry for first, middle and last lines', () => {
  const base = { lineHeight: 40, viewportHeight: 500, contentHeight: 2000, anchorRatio: 0.38 };
  assert.equal(animation.anchoredScrollOffset({ ...base, lineY: 180 }), 10);
  assert.equal(animation.anchoredScrollOffset({ ...base, lineY: 1000 }), 830);
  assert.equal(animation.anchoredScrollOffset({ ...base, lineY: 1900 }), 1500);
  assert.equal(animation.anchoredScrollOffset({ ...base, lineY: 'x' }), null);
});

test('interlude requires a confirmed real gap over four seconds', () => {
  const lines = [
    { time: 10, endMs: 12000, text: 'a' },
    { time: 17, endMs: 19000, text: 'b' },
    { time: 21, text: 'c' },
  ];
  assert.equal(animation.interludeAt(lines, 11999), null);
  assert.deepEqual(animation.interludeAt(lines, 12000), {
    afterIndex: 0, startMs: 12000, endMs: 17000, gapMs: 5000,
  });
  assert.equal(animation.interludeAt(lines, 17000), null);
  // No endMs/segments on line b: the b->c gap is never invented.
  assert.equal(animation.interludeAt(lines, 20000), null);
  // Segment end is a real end.
  assert.equal(animation.interludeAt([
    { time: 1, segments: [{ startMs: 1000, endMs: 2000 }] },
    { time: 7 },
  ], 3000).afterIndex, 0);
  // Intro and short gaps.
  assert.equal(animation.interludeAt([{ time: 6 }], 1000).afterIndex, -1);
  assert.equal(animation.interludeAt([{ time: 4 }], 1000), null);
  assert.equal(animation.interludeAt([], 1000), null);
});

test('word emphasis only uses declared word timing, never syllable sums or line sync', () => {
  const words = [
    { segments: [{ text: 'long', startMs: 0, endMs: 900 }] },
    { segments: [{ text: 'short', startMs: 900, endMs: 1100 }] },
    { segments: [{ text: 'end', startMs: 1100, endMs: 1400 }] },
  ];
  assert.deepEqual(
    animation.wordEmphasisIntervals(words, 'word', true).map((item) => item.wordIndex),
    [0, 2],
  );
  assert.equal(animation.wordEmphasisAt(words, 'word', 450, true).wordIndex, 0);
  assert.equal(animation.wordEmphasisAt(words, 'word', 1000, true), null);
  // A real 600 ms word now qualifies (threshold lowered from 700 ms
  // so the emphasis is actually seen); a 200 ms word still does not.
  assert.deepEqual(
    animation.wordEmphasisIntervals([
      { segments: [{ text: 'held', startMs: 0, endMs: 600 }] },
      { segments: [{ text: 'quick', startMs: 600, endMs: 800 }] },
      { segments: [{ text: 'tail', startMs: 800, endMs: 900 }] },
    ], 'word', true).map((item) => item.wordIndex),
    [0, 2],
  );
  assert.deepEqual(animation.wordEmphasisIntervals(words, 'syllable'), []);
  assert.deepEqual(animation.wordEmphasisIntervals(words, 'line'), []);
  assert.deepEqual(animation.wordEmphasisIntervals(words, 'plain'), []);
  // A multi-segment word has no declared whole-word interval.
  assert.deepEqual(animation.wordEmphasisIntervals([
    { segments: [
      { text: 'sy', startMs: 0, endMs: 500 },
      { text: 'llable', startMs: 500, endMs: 1000 },
    ] },
  ], 'word', true), []);
  // Missing/invalid ends never qualify.
  assert.deepEqual(animation.wordEmphasisIntervals([
    { segments: [{ text: 'x', startMs: 0 }] },
  ], 'word', true), []);
});

test('repeated closing word animates at every occurrence (Davi examples)', () => {
  const word = (text, startMs) => ({
    segments: [{ text, startMs, endMs: startMs + 300 }],
  });
  // "It's JENNIE, JENNIE, JENNIE, JENNIE, JENNIE": short repeats
  // below the duration threshold; every JENNIE animates, "It's"
  // (not repeated, not last, short) still does not.
  const jennie = [word("It's", 0), word('JENNIE,', 300), word('JENNIE,', 600),
    word('JENNIE,', 900), word('JENNIE,', 1200), word('JENNIE', 1500)];
  const jennieIntervals = animation.wordEmphasisIntervals(jennie, 'word', true);
  assert.deepEqual(jennieIntervals.map((item) => item.wordIndex), [1, 2, 3, 4, 5]);
  assert.ok(jennieIntervals.every((item) => item.repeated && item.scale > 1 && item.liftPx > 0));
  // "Looks can kill, we're so lethal, lethal, lethal, lethal,
  // lethal, le-le-le-le-": the lethal run animates at each
  // occurrence; non-repeated short words stay as before.
  const lethal = [word('Looks', 0), word('can', 300), word('kill,', 600),
    word("we're", 900), word('so', 1200), word('lethal,', 1500),
    word('lethal,', 1800), word('lethal,', 2100), word('lethal,', 2400),
    word('lethal,', 2700), word('le-le-le-le-', 3000)];
  assert.deepEqual(
    animation.wordEmphasisIntervals(lethal, 'word', true).map((item) => item.wordIndex),
    [5, 6, 7, 8, 9, 10],
  );
  // Repeat mid-line, not the closing word: every occurrence
  // animates; the non-repeated short words around it do not.
  const midLine = [word('dance', 0), word('tonight', 300), word('dance', 600),
    word('with', 900), word('me', 1200), word('now', 1500)];
  assert.deepEqual(
    animation.wordEmphasisIntervals(midLine, 'word', true).map((item) => item.wordIndex),
    [0, 2, 5],
  );
  // No declared word timing: repeats invent nothing.
  assert.deepEqual(animation.wordEmphasisIntervals(jennie, 'word', false), []);
  assert.deepEqual(animation.wordEmphasisIntervals(jennie, 'line', true), []);
});

test('inferred word level and fabricated line ends do not qualify', () => {
  const words = [{ segments: [{ text: 'long', startMs: 0, endMs: 900 }] }];
  assert.deepEqual(animation.wordEmphasisIntervals(words, 'word'), []);
  assert.deepEqual(animation.wordEmphasisIntervals(words, 'word', false), []);
  const fabricated = [
    { time: 1, endMs: 1000, segments: [{ startMs: 1000, endMs: 1000 }] },
    { time: 8 },
  ];
  assert.equal(animation.interludeAt(fabricated, 2000), null);
  assert.deepEqual(animation.interludeGaps(fabricated), []);
});

test('long lifted word spreads neighbours instead of overlapping them', () => {
  const spread = animation.wordEmphasisSpread;
  // Short word: growth fits inside the real space margin, nobody moves.
  assert.deepEqual(spread({ wordWidth: 60, spaceWidth: 9 }), { scale: 1.11, spreadPx: 0 });
  // Long word (300px, 9px spaces): grows 16.5px per side, so
  // neighbours slide 16.5 - 9 + 3 (kept gap) = 10.5px away.
  const long = spread({ wordWidth: 300, spaceWidth: 9 });
  assert.ok(Math.abs(long.scale - 1.11) < 1e-9);
  assert.ok(Math.abs(long.spreadPx - 10.5) < 1e-9);
  // Row with almost no slack: spread is capped by the room and the
  // scale gives way, so expansion never exceeds the measured room.
  const tight = spread({ wordWidth: 300, spaceWidth: 9, maxExpansionPx: 8 });
  assert.equal(tight.spreadPx, 2);
  assert.ok(Math.abs((300 * (tight.scale - 1)) / 2 - 8) < 1e-9);
  assert.ok(tight.scale < 1.11 && tight.scale > 1);
  // No room at all: no growth, no spread, no overlap.
  assert.deepEqual(
    spread({ wordWidth: 300, spaceWidth: 9, maxExpansionPx: 0 }),
    { scale: 1, spreadPx: 0 },
  );
  // Unmeasured word keeps the calibrated default until layout lands.
  assert.deepEqual(spread({}), { scale: 1.11, spreadPx: 0 });
  assert.deepEqual(spread({ wordWidth: 0, spaceWidth: 9 }), { scale: 1.11, spreadPx: 0 });
});

test('asymmetric layout: left-aligned rows spread toward the free side', () => {
  const layout = animation.wordEmphasisLayout;
  // Middle of a left-aligned row: no left slack beyond borrowed
  // padding, plenty on the right. Full scale is kept by shifting the
  // word right and spreading neighbours asymmetrically.
  const middle = layout({
    wordWidth: 300, spaceWidth: 9, targetScale: 1.11,
    hasLeft: true, hasRight: true,
    slackLeftPx: 8, slackRightPx: 200, edgeLeftPx: 200, edgeRightPx: 300,
  });
  assert.ok(Math.abs(middle.scale - 1.11) < 1e-9);
  assert.ok(middle.spreadLeftPx <= 8 && middle.spreadRightPx <= 14);
  assert.ok(middle.wordShiftPx > 0);
  // Kept gap on both sides: space + spread +/- shift - expansion >= 3.
  const expansion = (300 * (middle.scale - 1)) / 2;
  assert.ok(9 + middle.spreadLeftPx + middle.wordShiftPx - expansion >= 3 - 1e-9);
  assert.ok(9 + middle.spreadRightPx - middle.wordShiftPx - expansion >= 3 - 1e-9);
  // First word of a left-aligned row keeps its scale (regression:
  // the symmetric model zeroed it).
  const first = layout({
    wordWidth: 60, spaceWidth: 9, targetScale: 1.11,
    hasLeft: false, hasRight: true,
    slackRightPx: 200, edgeLeftPx: 8, edgeRightPx: 400,
  });
  assert.ok(Math.abs(first.scale - 1.11) < 1e-9);
  // Long word alone in its row: bounded only by the edges.
  const alone = layout({
    wordWidth: 600, spaceWidth: 9, targetScale: 1.11,
    edgeLeftPx: 100, edgeRightPx: 100,
  });
  assert.ok(Math.abs(alone.scale - 1.11) < 1e-9);
  assert.equal(alone.spreadLeftPx + alone.spreadRightPx, 0);
  // Truly tight both sides: scale gives way, gaps still kept.
  const tight = layout({
    wordWidth: 300, spaceWidth: 9, targetScale: 1.11,
    hasLeft: true, hasRight: true,
    slackLeftPx: 0, slackRightPx: 0, edgeLeftPx: 160, edgeRightPx: 160,
  });
  assert.ok(tight.scale > 1 && tight.scale < 1.11);
  const tightExpansion = (300 * (tight.scale - 1)) / 2;
  assert.ok(9 + tight.spreadLeftPx + tight.wordShiftPx - tightExpansion >= 3 - 1e-6);
  assert.ok(9 + tight.spreadRightPx - tight.wordShiftPx - tightExpansion >= 3 - 1e-6);
});

test('emphasis strength follows real duration, last word a little more, never random', () => {
  const strength = animation.wordEmphasisStrength;
  const just = strength(501, false);
  const held = strength(1000, false);
  const long = strength(3000, false);
  // Visible at the threshold, stronger held, flattened at the cap.
  assert.ok(just.scale > 1.04 && just.scale < 1.06);
  assert.ok(held.scale > just.scale && held.liftPx > just.liftPx);
  assert.ok(Math.abs(long.scale - 1.11) < 1e-9);
  assert.equal(strength(10000, false).scale, long.scale);
  // Last word of the line: extra, still under the hard cap.
  assert.ok(strength(300, true).scale > strength(300, false).scale);
  assert.ok(strength(3000, true).scale <= animation.LYRICS_ANIMATION.wordMaxScale);
  assert.ok(strength(3000, true).liftPx <= 5);
  assert.deepEqual(strength(0, false), { scale: 1, liftPx: 0 });
  // Intervals carry the duration-derived strength.
  const intervals = animation.wordEmphasisIntervals([
    { segments: [{ text: 'held', startMs: 0, endMs: 1600 }] },
    { segments: [{ text: 'end', startMs: 1600, endMs: 1900 }] },
  ], 'word', true);
  assert.ok(intervals[0].scale > intervals[1].scale || intervals[1].isLastWord);
  assert.ok(intervals.every((item) => item.liftPx > 0));
});

test('renderer contract: shared JS, real TV detection, no new animation dependency', () => {
  const view = readSrc('src/components/LyricsView.js');
  const lines = readSrc('src/components/LyricsLines.js');
  const karaoke = readSrc('src/components/LyricsKaraoke.js');
  const picker = readSrc('src/components/LyricsPickerModal.js');
  assert.match(view, /Platform\.OS === 'android' && Platform\.isTV === true/);
  assert.doesNotMatch(view, /const isTV = adaptiveLayout\.playerSideBySide/);
  assert.match(picker, /Animação sutil das letras/);
  assert.match(lines, /useNativeDriver: true/);
  // Scale interpolates to the active target (1.02 when enabled), not a
  // hardcoded 1 that would silently drop the active-line emphasis.
  assert.match(lines, /outputRange: \[inactive\.scale, activeTarget\.scale\]/);
  assert.match(karaoke, /wordEmphasisIntervals\(words, syncLevel, declaredWordTiming\)/);
  // Neighbour spread is transform-only and same-visual-row only.
  assert.match(karaoke, /wordEmphasisLayout\(\{/);
  assert.match(karaoke, /Math\.abs\(mine\.y - theirs\.y\) > 2/);
  for (const source of [view, lines, karaoke]) {
    assert.doesNotMatch(source, /react-native-reanimated|@shopify\/react-native-skia/);
  }
});
