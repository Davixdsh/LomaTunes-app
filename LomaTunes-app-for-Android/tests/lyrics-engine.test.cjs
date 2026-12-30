const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure ESM engine without a bundler.
const source = fs.readFileSync(path.join(__dirname, '..', 'src/services/lyricsEngine.js'), 'utf8')
  .replace(/^export\s+/gm, '');
const engine = new Function(`${source}; return { parseTtml, parseLyricsPlus, parseLiriQo, pickBestCandidate, runLyricsCascade, segmentProgress, layoutSegments, groupSegmentsIntoWords, activeLineIndex, karaokeDisplayPosition, webpDimensions, isValidIsrc, parseTtmlTime };`)();
// LyricsView/lyricsService are split into sibling modules; the static
// guards below read the whole surface, facade plus siblings.
const readSrc = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const lyricsViewSource = () => [
  'src/components/LyricsView.js', 'src/components/LyricsLines.js',
  'src/components/LyricsKaraoke.js',
].map(readSrc).join('\n');
const lyricsServiceSource = () => [
  'src/services/lyricsService.js', 'src/services/lyricsCache.js',
  'src/services/lyricsProviders.js',
].map(readSrc).join('\n');

const TTML_WORD_KO = `<tt lrc:byModel="true" xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Word" xml:lang="en"><head><metadata>
<translations><translation type="subtitle" xml:lang="en-US"><text for="L1">Ding dong</text></translation></translations>
<transliterations><transliteration xml:lang="ko-Latn"><text for="L1">dingdongdaeng</text></transliteration></transliterations>
</metadata></head><body dur="3:18.229"><div><p begin="0:10.435" end="0:12.915" lrc:key="L1"><span begin="0:10.435" end="0:11.015">딩동댕</span> <span begin="0:11.015" end="0:11.355">아니면</span></p></div></body></tt>`;

test('LRC.RED TTML: Korean original preserved despite xml:lang=en, word sync, byModel', () => {
  const parsed = engine.parseTtml(TTML_WORD_KO, 'lrc.red');
  assert.equal(parsed.syncLevel, 'word');
  assert.equal(parsed.byModel, true);
  assert.equal(parsed.language, 'ko');
  assert.equal(parsed.lines[0].text, '딩동댕 아니면');
  assert.equal(parsed.lines[0].segments.length, 2);
  assert.equal(parsed.lines[0].segments[0].startMs, 10435);
  assert.equal(parsed.romanization.lines[0], 'dingdongdaeng');
  assert.equal(parsed.translation.lines[0], 'Ding dong');
});

test('ranking: syllable beats word, LyricsPlus wins ties', () => {
  const c = (provider, syncLevel) => ({ provider, syncLevel, lines: [{ text: 'x' }] });
  assert.equal(engine.pickBestCandidate([c('lrc.red', 'word'), c('liriqo', 'syllable')]).provider, 'liriqo');
  assert.equal(engine.pickBestCandidate([c('liriqo', 'word'), c('lrc.red', 'word'), c('lyricsplus', 'word')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('lrc.red', 'line'), c('lyricsplus', 'word')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('lrc.red', 'plain'), c('lyricsplus', 'line')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('betterlyrics', 'line')]).provider, 'betterlyrics');
});

test('QQ Music origin is refused, next provider wins (Davi 2026-12-29)', () => {
  const c = (provider, syncLevel, origin) => ({
    provider, syncLevel, origin, lines: [{ text: 'x' }],
  });
  // QQ syllable loses to another provider's word.
  assert.equal(
    engine.pickBestCandidate([c('lyricsplus', 'syllable', 'qq'), c('liriqo', 'word', 'apple')]).provider,
    'liriqo',
  );
  assert.equal(
    engine.pickBestCandidate([c('liriqo', 'syllable', 'QQ Music'), c('lrclib', 'line', 'lrclib')]).provider,
    'lrclib',
  );
  // No alternative: no QQ lyric at all.
  assert.equal(engine.pickBestCandidate([c('lyricsplus', 'syllable', 'qq_portato')]), null);
  assert.equal(engine.pickBestCandidate([
    { provider: 'liriqo', syncLevel: 'word', attribution: { name: 'QQ Music' }, lines: [{ text: 'x' }] },
  ]), null);
});

test('timed spans survive a Line declaration (real structure wins)', () => {
  const parsed = engine.parseTtml(TTML_WORD_KO.replace('timing="Word"', 'timing="Line"'), 'betterlyrics');
  assert.equal(parsed.syncLevel, 'word');
  assert.equal(parsed.lines[0].segments.length, 2);
});

test('provider preference: LyricsPlus > LRC.RED > Better Lyrics > LiriQo > LRCLIB', () => {
  const c = (provider, syncLevel) => ({ provider, syncLevel, lines: [{ text: 'x' }] });
  assert.equal(engine.pickBestCandidate([c('liriqo', 'word'), c('lyricsplus', 'word')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('lrclib', 'line'), c('betterlyrics', 'line')]).provider, 'betterlyrics');
  // Davi (2026-12-29): LiriQo before LRCLIB at the same granularity;
  // LRCLIB is last (word at best, mostly line-only).
  assert.equal(engine.pickBestCandidate([c('lrclib', 'word'), c('liriqo', 'word')]).provider, 'liriqo');
  assert.equal(engine.pickBestCandidate([c('lrclib', 'line'), c('liriqo', 'line')]).provider, 'liriqo');
  // Granularity outranks provider order: syllable from a later
  // provider beats word from an earlier one; word beats line even
  // from LRCLIB; line only when nothing better exists.
  assert.equal(engine.pickBestCandidate([c('lyricsplus', 'word'), c('lrclib', 'syllable')]).provider, 'lrclib');
  assert.equal(engine.pickBestCandidate([c('liriqo', 'line'), c('lrclib', 'word')]).provider, 'lrclib');
  assert.equal(engine.pickBestCandidate([c('lrclib', 'line'), c('lyricsplus', 'plain')]).provider, 'lrclib');
  // Granularity also outranks original-script preference.
  const ko = (provider, syncLevel) => ({ provider, syncLevel, lines: [{ text: '딩동댕' }] });
  assert.equal(engine.pickBestCandidate([ko('lyricsplus', 'line'), c('liriqo', 'word')]).provider, 'liriqo');
});

test('LyricsPlus Word with syllabus stays word; origin and ISRC extracted', () => {
  const parsed = engine.parseLyricsPlus({
    type: 'Word',
    metadata: { source: 'Apple', sourceUrl: 'https://lrc.red/s/US5TA2200103', title: 'T', artist: 'A' },
    lyrics: [{ time: 1000, duration: 2000, text: 'a b', syllabus: [
      { time: 1000, duration: 500, text: 'a ' }, { time: 1500, duration: 500, text: 'b' }] }],
  });
  assert.equal(parsed.syncLevel, 'word');
  assert.equal(parsed.isrc, 'US5TA2200103');
  assert.equal(parsed.origin, 'Apple');
});

test('LiriQo word claim without word segments classifies as line', () => {
  const [candidate] = engine.parseLiriQo({ primary: {
    provider: 'qq_portato', syncLevel: 'word', nativeWordTiming: false,
    title: 'T', artist: 'A', plain: 'x',
    timed: [{ text: 'linha', start: 1000, end: 3000 }],
  } });
  assert.equal(candidate.syncLevel, 'line');
  assert.equal(candidate.upstreamProvider, 'qq_portato');
});

test('segment progress follows real position, pause/seek safe', () => {
  const seg = { startMs: 1000, endMs: 2000 };
  assert.equal(engine.segmentProgress(seg, 500), 0);
  assert.equal(engine.segmentProgress(seg, 1500), 0.5);
  assert.equal(engine.segmentProgress(seg, 2500), 1);
  assert.equal(engine.segmentProgress(seg, 1200), 0.2); // seek back removes fill
});

test('layoutSegments: Latin word space survives as margin flag, not trailing space', () => {
  // LiriQo-style words carry no spaces; the line text proves the boundary.
  const words = engine.layoutSegments([
    { text: 'Quaking', startMs: 0, endMs: 400 },
    { text: 'reality', startMs: 400, endMs: 900 },
  ], 'Quaking reality');
  assert.deepEqual(words.map(s => [s.text, s.spaceAfter]), [['Quaking', true], ['reality', false]]);
  // TTML/LyricsPlus explicit trailing space: trimmed for display, kept as gap.
  const explicit = engine.layoutSegments([
    { text: 'Quaking ', startMs: 0, endMs: 400 },
    { text: 'reality', startMs: 400, endMs: 900 },
  ], 'Quaking reality');
  assert.deepEqual(explicit.map(s => [s.text, s.spaceAfter]), [['Quaking', true], ['reality', false]]);
});

test('layoutSegments: syllables inside a word stay joined (Latin and Korean)', () => {
  const latin = engine.layoutSegments(
    ['Quak', 'ing', 'real', 'i', 'ty'].map((text, i) => ({ text, startMs: i * 100, endMs: i * 100 + 100 })),
    'Quaking reality'
  );
  assert.deepEqual(latin.map(s => s.spaceAfter), [false, true, false, false, false]);
  const korean = engine.layoutSegments(
    ['딩', '동', '댕', '아', '니', '면'].map((text, i) => ({ text, startMs: i * 100, endMs: i * 100 + 100 })),
    '딩동댕 아니면'
  );
  assert.deepEqual(korean.map(s => s.spaceAfter), [false, false, true, false, false, false]);
  // Korean word segments with explicit space keep exactly one word gap.
  const koreanWords = engine.layoutSegments([
    { text: '딩동댕 ', startMs: 0, endMs: 500 },
    { text: '아니면', startMs: 500, endMs: 900 },
  ], '딩동댕 아니면');
  assert.deepEqual(koreanWords.map(s => [s.text, s.spaceAfter]), [['딩동댕', true], ['아니면', false]]);
});

test('groupSegmentsIntoWords: a long word wraps whole, never split mid-word', () => {
  // Davi's example: Korean line ending in the long Latin word "legendary"
  // (syllable segments). Wrapping may only happen BETWEEN word groups, so
  // "legendary" moves whole to the next visual line: never "leg / endary"
  // and never a blank line before it.
  const laidOut = engine.layoutSegments(
    ['입이', '떡', '벌어지게', '만드는', '광경', 'leg', 'end', 'a', 'ry']
      .map((text, i) => ({ text, startMs: i * 100, endMs: i * 100 + 100 })),
    '입이 떡 벌어지게 만드는 광경 legendary'
  );
  const words = engine.groupSegmentsIntoWords(laidOut);
  assert.deepEqual(
    words.map(word => word.segments.map(segment => segment.text).join('')),
    ['입이', '떡', '벌어지게', '만드는', '광경', 'legendary']
  );
  assert.deepEqual(words.map(word => word.spaceAfter), [true, true, true, true, true, false]);
});

test('activeLineIndex: binary search keeps timestamp + 50ms tolerance semantics', () => {
  const lines = [{ time: 10 }, { time: 12 }, { time: 15 }, { time: 15.5 }];
  assert.equal(engine.activeLineIndex(lines, 0), -1);
  assert.equal(engine.activeLineIndex(lines, 9949), -1);
  assert.equal(engine.activeLineIndex(lines, 9950), 0);
  assert.equal(engine.activeLineIndex(lines, 11999), 1);
  assert.equal(engine.activeLineIndex(lines, 15460), 3);
  assert.equal(engine.activeLineIndex(lines, 999999), 3);
  assert.equal(engine.activeLineIndex([], 1000), -1);
});

test('karaokeDisplayPosition: interpolates from real sample, capped, pause-safe', () => {
  const anchor = { pos: 10000, at: 5000 };
  assert.equal(engine.karaokeDisplayPosition(anchor, 5500, true), 10500);
  assert.equal(engine.karaokeDisplayPosition(anchor, 9000, true), 11000); // 1s cap
  assert.equal(engine.karaokeDisplayPosition(anchor, 9000, false), 10000); // paused
  assert.equal(engine.karaokeDisplayPosition(anchor, 4000, true), 10000); // no rewind
});

test('webp dimensions and ISRC validation', () => {
  const bytes = new Uint8Array(30);
  bytes.set([...'RIFF'].map(c => c.charCodeAt(0)), 0);
  bytes.set([...'WEBP'].map(c => c.charCodeAt(0)), 8);
  bytes.set([...'VP8X'].map(c => c.charCodeAt(0)), 12);
  const w = 1999; const h = 1999;
  bytes[24] = w & 255; bytes[25] = (w >> 8) & 255; bytes[26] = (w >> 16) & 255;
  bytes[27] = h & 255; bytes[28] = (h >> 8) & 255; bytes[29] = (h >> 16) & 255;
  assert.deepEqual(engine.webpDimensions(bytes), { width: 2000, height: 2000 });
  assert.equal(engine.webpDimensions(new Uint8Array(30)), null);
  assert.equal(engine.isValidIsrc('US5TA2200103'), true);
  assert.equal(engine.isValidIsrc('videoId12345'), false);
  assert.equal(engine.parseTtmlTime('3:18.229'), 198229);
});

test('karaoke fill never ellipsizes segment text; cover is YouTube only for now', () => {
  const fs = require('fs');
  const path = require('path');
  const view = lyricsViewSource();
  assert.doesNotMatch(view, /ellipsizeMode=/);
  assert.doesNotMatch(view, /numberOfLines=\{1\}[^>]*segment\.text/);
  assert.match(view, /width: width \+ 4/);
  const service = lyricsServiceSource();
  assert.match(service, /coverPromise = isrc && !YOUTUBE_COVER_ONLY/);
  assert.match(service, /options\.onCover\(cover\)/);
});

test('Hall of Fame regression: LRC.RED word lyric beats line lyric, cover kept', () => {
  // Word-timed TTML whose segment coverage is diluted by plain lines
  // (background/instrumental) must still classify as word when the
  // document declares Word timing.
  const plain = Array.from({ length: 6 }, (_, i) =>
    `<p begin="0:${20 + i}.000" end="0:${21 + i}.000">linha ${i}</p>`).join('');
  const ttml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Word"><body><div>` +
    `<p begin="0:10.000" end="0:12.000"><span begin="0:10.000" end="0:11.000">I write</span> <span begin="0:11.000" end="0:12.000">my name</span></p>` +
    plain + `</div></body></tt>`;
  const lrcRed = engine.parseTtml(ttml, 'lrc.red');
  assert.equal(lrcRed.syncLevel, 'word');
  const withCover = {
    ...lrcRed, provider: 'lrc.red', isrc: 'US5TA2300033',
    coverUrl: 'https://lrc.red/s/US5TA2300033.webp?size=2000',
  };
  const lineOther = {
    provider: 'lrclib', syncLevel: 'line',
    lines: [{ time: 10, text: 'I write my name' }],
  };
  const best = engine.pickBestCandidate([lineOther, withCover]);
  assert.equal(best.provider, 'lrc.red');
  assert.equal(best.syncLevel, 'word');
  assert.match(best.coverUrl, /size=2000/);
  // Service guards: transient LRC.RED miss must not cache the line lyric,
  // and a cached line lyric with known ISRC/cover is revalidated.
  const service = lyricsServiceSource();
  assert.match(service, /best\.noCache = true/);
  assert.match(service, /!data\.noCache\) writeCache/);
  assert.match(service, /v\.provider !== 'lrc\.red' && v\.provider !== 'lyricsplus' &&\s*\(v\.isrc \|\| v\.coverUrl\)/);
  assert.match(service, /declared.*word|word.*declared/s);
});

test('TTML bare-second times before 1:00 are kept (CASE 143 first-half regression)', () => {
  // LRC.RED writes begin="4.795" under one minute and begin="1:00.054"
  // from 60s on. The parser used to reject the bare form, dropping
  // every line/segment before 1:00: CASE 143 (80 provider lines)
  // arrived with 57 lines starting at 60.054s — lyrics only from the
  // second chorus. Synthetic lines, same time structure and repeated
  // chorus text; no real lyric copied.
  const line = (begin, end, text, segBegin, segEnd) =>
    `<p begin="${begin}" end="${end}"><span begin="${segBegin}" end="${segEnd}">${text}</span></p>`;
  const ttml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:lrc="http://lrc.red/lyric-ttml-internal" lrc:timing="Word"><body dur="3:11.965"><div>` +
    line('4.795', '7.241', 'verso um', '4.795', '5.401') +
    line('28.259', '30.804', 'refrao repetido', '28.259', '29.000') +
    line('57.652', '1:00.044', 'ponte', '57.652', '58.500') +
    line('1:00.054', '1:01.703', 'refrao repetido', '1:00.054', '1:00.478') +
    line('3:04.866', '3:06.564', 'fim', '3:04.866', '3:05.500') +
    `</div></body></tt>`;
  const parsed = engine.parseTtml(ttml, 'lrc.red');
  assert.equal(parsed.lines.length, 5);
  assert.deepEqual(parsed.lines.map(l => l.time), [4.795, 28.259, 57.652, 60.054, 184.866]);
  assert.equal(parsed.lines[0].segments[0].startMs, 4795);
  assert.equal(parsed.lines[2].endMs, 60044);
  assert.equal(engine.activeLineIndex(parsed.lines, 5000), 0);
  assert.equal(engine.activeLineIndex(parsed.lines, 30000), 1);
  // Bare integer seconds and the other clock forms keep working.
  assert.equal(engine.parseTtmlTime('5'), 5000);
  assert.equal(engine.parseTtmlTime('10.5s'), 10500);
  assert.equal(engine.parseTtmlTime('500ms'), 500);
  assert.equal(engine.parseTtmlTime('0:04.795'), 4795);
  assert.equal(engine.parseTtmlTime('1:02:03.5'), 3723500);
  assert.equal(engine.parseTtmlTime(''), null);
  // A truncated TTML lyric already in the cache must be refetched, not
  // served for 30 days; approved lyrics/user data are not in that cache.
  const service = lyricsServiceSource();
  assert.match(service, /payloadHasEarlierLine/);
  assert.match(service, /parseTtmlTime\(begin\)/);
});

test('LyricsPlus and LiriQo lines are sorted for the active-line binary search', () => {
  const plus = engine.parseLyricsPlus({
    type: 'Line',
    lyrics: [
      { time: 60000, duration: 1000, text: 'depois' },
      { time: 4795, duration: 1000, text: 'antes' },
    ],
  });
  assert.deepEqual(plus.lines.map(l => l.time), [4.795, 60]);
  const [liriqo] = engine.parseLiriQo({ primary: {
    provider: 'x', syncLevel: 'line', title: 'T', artist: 'A',
    timed: [
      { text: 'depois', start: 60000, end: 61000 },
      { text: 'antes', start: 4795, end: 5795 },
    ],
  } });
  assert.deepEqual(liriqo.lines.map(l => l.time), [4.795, 60]);
});

test('karaoke fill paints green from segment progress (b2cc900 regression guard)', () => {
  // b2cc900 moved the fill to imperative Animated widths, but an effect
  // cleared the widths children had just registered, so the green clip
  // stayed at width 0 and only the dimmed gray base showed; reverting to
  // displayMs state then re-rendered the active line every frame and the
  // lyrics stuttered on Windows. The fill is imperative again, with the
  // width registry reset synchronously on first registration of a new
  // line and painted immediately on registration — never from an effect.
  const view = lyricsViewSource();
  assert.match(view, /value\.setValue\(target\)/);
  assert.match(view, /registerWidth\(segmentIndex, measured\)/);
  assert.match(view, /paintSegment\(index, displayMsRef\.current\)/);
  assert.match(view, /color: '#1db954'/);
  assert.doesNotMatch(view, /setDisplayMs/);
});

test('cascade: syllable first = one request; word stops when no syllable remains; QQ continues', async () => {
  const cand = (provider, syncLevel, extra = {}) => ({
    provider, syncLevel, lines: [{ time: 0, text: 'la' }], ...extra,
  });
  const steps = (results) => [
    { provider: 'lyricsplus', syllableCapable: true, fetch: async () => results.lyricsplus ?? null },
    { provider: 'lrc.red', syllableCapable: true, fetch: async () => results['lrc.red'] ?? null },
    { provider: 'betterlyrics', syllableCapable: false, fetch: async () => results.betterlyrics ?? null },
    { provider: 'liriqo', syllableCapable: false, fetch: async () => results.liriqo ?? [] },
    { provider: 'lrclib', syllableCapable: false, fetch: async () => results.lrclib ?? null },
  ];
  // Syllable in the first option: nobody else is requested.
  let run = await engine.runLyricsCascade(steps({
    lyricsplus: cand('lyricsplus', 'syllable'),
  }));
  assert.deepEqual(run.requested, ['lyricsplus']);
  // Word from LyricsPlus still asks LRC.RED; its syllable wins.
  run = await engine.runLyricsCascade(steps({
    lyricsplus: cand('lyricsplus', 'word'),
    'lrc.red': cand('lrc.red', 'syllable'),
  }));
  assert.deepEqual(run.requested, ['lyricsplus', 'lrc.red']);
  assert.equal(engine.pickBestCandidate(run.candidates).provider, 'lrc.red');
  // No syllable in the first two, word in hand: reserve not asked.
  run = await engine.runLyricsCascade(steps({
    lyricsplus: cand('lyricsplus', 'word'),
    'lrc.red': cand('lrc.red', 'word'),
  }));
  assert.deepEqual(run.requested, ['lyricsplus', 'lrc.red']);
  // Only line from the first two: Better Lyrics word stops it.
  run = await engine.runLyricsCascade(steps({
    lyricsplus: cand('lyricsplus', 'line'),
    betterlyrics: cand('betterlyrics', 'word'),
  }));
  assert.deepEqual(run.requested, ['lyricsplus', 'lrc.red', 'betterlyrics']);
  // QQ syllable refused: cascade continues to the next provider.
  run = await engine.runLyricsCascade(steps({
    lyricsplus: cand('lyricsplus', 'syllable', { originName: 'QQ Music' }),
    'lrc.red': cand('lrc.red', 'word'),
  }));
  assert.deepEqual(run.requested, ['lyricsplus', 'lrc.red']);
  assert.equal(engine.pickBestCandidate(run.candidates).provider, 'lrc.red');
});
