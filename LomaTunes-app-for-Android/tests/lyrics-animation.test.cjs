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
  'wordEmphasisIntervals', 'wordEmphasisAt',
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
    subtleAnimation: true, showTranslation: true,
  });
  assert.deepEqual(enabled, {
    fontScale: 1.2, contrast: 'high', script: 'both', language: 'ko',
    subtleAnimation: true, showTranslation: true,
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
  for (const source of [view, lines, karaoke]) {
    assert.doesNotMatch(source, /react-native-reanimated|@shopify\/react-native-skia/);
  }
});
