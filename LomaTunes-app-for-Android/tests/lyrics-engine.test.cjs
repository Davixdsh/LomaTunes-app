const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure ESM engine without a bundler.
const source = fs.readFileSync(path.join(__dirname, '..', 'src/services/lyricsEngine.js'), 'utf8')
  .replace(/^export\s+/gm, '');
const engine = new Function(`${source}; return { parseTtml, parseLyricsPlus, parseLiriQo, pickBestCandidate, segmentProgress, webpDimensions, isValidIsrc, parseTtmlTime };`)();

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

test('ranking: syllable beats word, LRC.RED wins ties', () => {
  const c = (provider, syncLevel) => ({ provider, syncLevel, lines: [{ text: 'x' }] });
  assert.equal(engine.pickBestCandidate([c('lrc.red', 'word'), c('liriqo', 'syllable')]).provider, 'liriqo');
  assert.equal(engine.pickBestCandidate([c('liriqo', 'word'), c('lrc.red', 'word'), c('lyricsplus', 'word')]).provider, 'lrc.red');
  assert.equal(engine.pickBestCandidate([c('lrc.red', 'line'), c('lyricsplus', 'word')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('lrc.red', 'plain'), c('lyricsplus', 'line')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('betterlyrics', 'line')]).provider, 'betterlyrics');
});

test('timed spans survive a Line declaration (real structure wins)', () => {
  const parsed = engine.parseTtml(TTML_WORD_KO.replace('timing="Word"', 'timing="Line"'), 'betterlyrics');
  assert.equal(parsed.syncLevel, 'word');
  assert.equal(parsed.lines[0].segments.length, 2);
});

test('provider preference: LyricsPlus beats LiriQo on ties', () => {
  const c = (provider, syncLevel) => ({ provider, syncLevel, lines: [{ text: 'x' }] });
  assert.equal(engine.pickBestCandidate([c('liriqo', 'word'), c('lyricsplus', 'word')]).provider, 'lyricsplus');
  assert.equal(engine.pickBestCandidate([c('lrclib', 'line'), c('betterlyrics', 'line')]).provider, 'betterlyrics');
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
