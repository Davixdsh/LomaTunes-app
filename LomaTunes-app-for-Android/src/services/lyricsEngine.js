/**
 * LyricsEngine (pure, shared Android + Windows).
 *
 * Normalizes every provider into one model and ranks by REAL sync
 * granularity first (syllable > word > line > plain), then by provider
 * preference (LyricsPlus > LRC.RED > Better Lyrics > LiriQo > LRCLIB;
 * Davi, 2026-12-29: LRCLIB last -- it only supports word at best
 * and most of its catalogue is line-only).
 * Never invents timestamps: a segment only exists when the source timed it.
 * Internal times are integer milliseconds; `lines[].time` stays in seconds
 * for the existing player contract.
 */

export const PROVIDER_ORDER = ['lyricsplus', 'lrc.red', 'betterlyrics', 'liriqo', 'lrclib'];
export const SYNC_RANK = { syllable: 3, word: 2, line: 1, plain: 0 };

export function rankCandidate(candidate) {
  const sync = SYNC_RANK[candidate?.syncLevel] ?? 0;
  const idx = PROVIDER_ORDER.indexOf(candidate?.provider);
  const provider = idx < 0 ? 0 : PROVIDER_ORDER.length - idx;
  // Original non-Latin script beats a romanized version of the same
  // song at the SAME granularity (Davi's standing rule); granularity
  // itself outranks script and provider order absolutely (syllable
  // from a later provider beats word from an earlier one).
  const text = (candidate?.lines || []).map((line) => line.text).join(' ')
    || candidate?.plainText || '';
  const originalScript = detectScript(text) ? 250 : 0;
  return sync * 1000 + originalScript + provider;
}

// Davi (2026-12-29): never accept QQ Music lyrics, even when an
// intermediary (LyricsPlus/LiriQo/...) declares QQ as the origin.
// The candidate is refused and the next provider in the hierarchy
// wins; with no alternative there is simply no lyric.
export function isQqOrigin(candidate) {
  const fields = [candidate?.origin, candidate?.upstreamProvider,
    candidate?.originName, candidate?.attribution?.name,
    candidate?.provider];
  return fields.some((field) => {
    const key = String(field || '').toLowerCase().replace(/[^a-z]/g, '');
    return key === 'qq' || key === 'qqmusic' || key === 'qqportato';
  });
}

export function pickBestCandidate(candidates) {
  const usable = (candidates || []).filter(c => c && (c.lines?.length || c.plainText) && !isQqOrigin(c));
  if (!usable.length) return null;
  return usable.slice().sort((a, b) => rankCandidate(b) - rankCandidate(a))[0];
}

/**
 * TTML clock: "0:10.435", "1:02:03.5", "10.5s", "500ms". Returns ms or null.
 * LRC.RED (and Better Lyrics serving the same documents) writes times
 * under one minute as bare seconds — begin="4.795" — switching to "1:00.054"
 * only at 60s. A bare number is therefore seconds here; rejecting it
 * silently dropped every line and segment before 1:00, so songs such as
 * CASE 143 only showed lyrics from the second chorus on.
 */
export function parseTtmlTime(value) {
  if (value == null) return null;
  const text = String(value).trim();
  let match = text.match(/^(\d+(?:\.\d+)?)ms$/);
  if (match) return Math.round(Number(match[1]));
  match = text.match(/^(\d+(?:\.\d+)?)s?$/);
  if (match) return Math.round(Number(match[1]) * 1000);
  match = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4] ? Number(`0.${match[4]}`) : 0;
  return Math.round(((hours * 60 + minutes) * 60 + seconds + fraction) * 1000);
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function stripTags(fragment) {
  return decodeEntities(String(fragment || '').replace(/<[^>]+>/g, ''));
}

function attr(tag, name) {
  const match = String(tag).match(new RegExp(`(?:[\\w-]+:)?${name}\\s*=\\s*"([^"]*)"`));
  return match ? decodeEntities(match[1]) : null;
}

export function detectScript(text) {
  const value = String(text || '');
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(value)) return 'ko';
  if (/[\u3040-\u309F\u30A0-\u30FF]/.test(value)) return 'ja';
  if (/[\u4E00-\u9FFF]/.test(value)) return 'zh';
  return null;
}

function normalizeSyncLevel(raw, hasSegments, lines) {
  const value = String(raw || '').toLowerCase();
  // Real structure wins over the declared label: timed spans are kept even
  // when a document declares Line, and word/syllable requires real coverage
  // (at least half the lines carry timed segments with positive duration).
  let coverage = hasSegments ? 1 : 0;
  if (Array.isArray(lines) && lines.length) {
    const timed = lines.filter(l => (l.segments || []).some(seg => seg.endMs > seg.startMs)).length;
    coverage = timed / lines.length;
  }
  const segmented = hasSegments && coverage >= 0.5;
  if (/syllab/.test(value)) return segmented ? 'syllable' : (hasSegments ? 'word' : 'line');
  if (/word/.test(value) && hasSegments) return 'word';
  if (segmented) return 'word';
  return 'line';
}

/**
 * Parse TTML (LRC.RED / Better Lyrics / Apple style). Original text comes
 * only from body/div/p/span; translations and transliterations in the head
 * are kept separate, keyed by line id. xml:lang is NOT trusted for the
 * content language (real documents ship Korean text with xml:lang="en").
 */
export function parseTtml(xml, provider) {
  const source = String(xml || '');
  if (!/<tt[\s>]/.test(source)) return null;
  const rootTag = source.match(/<tt\b[^>]*>/)?.[0] || '';
  const timing = attr(rootTag, 'timing');
  const byModel = attr(rootTag, 'byModel') === 'true';

  const localized = { translation: {}, transliteration: {} };
  for (const kind of Object.keys(localized)) {
    const block = source.match(new RegExp(`<${kind}\\b[^>]*>([\\s\\S]*?)</${kind}>`, 'i'));
    if (!block) continue;
    const lang = attr(block[0].match(new RegExp(`<${kind}\\b[^>]*>`, 'i'))?.[0] || '', 'lang');
    localized[kind].lang = lang;
    for (const m of block[1].matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)) {
      const key = attr(m[1], 'for');
      if (key) localized[kind][key] = stripTags(m[2]).trim();
    }
  }

  const body = source.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] || '';
  const lines = [];
  for (const m of body.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi)) {
    const beginMs = parseTtmlTime(attr(m[1], 'begin'));
    const endMs = parseTtmlTime(attr(m[1], 'end'));
    const key = attr(m[1], 'key') || attr(m[1], 'id');
    const vocalist = attr(m[1], 'agent');
    const segments = [];
    let cursor = 0;
    for (const s of m[2].matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi)) {
      const between = stripTags(m[2].slice(cursor, s.index));
      if (segments.length && /\s/.test(between)) segments[segments.length - 1].text += ' ';
      const startMs = parseTtmlTime(attr(s[1], 'begin'));
      const segEndMs = parseTtmlTime(attr(s[1], 'end'));
      const text = stripTags(s[2]);
      if (text && startMs != null) {
        segments.push({ text, startMs, endMs: segEndMs != null && segEndMs >= startMs ? segEndMs : startMs });
      }
      cursor = s.index + s[0].length;
    }
    const text = segments.length
      ? segments.map(s => s.text).join('').trim()
      : stripTags(m[2]).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const startMs = beginMs ?? segments[0]?.startMs ?? null;
    if (startMs == null) continue;
    lines.push({
      key, text, startMs,
      endMs: endMs ?? segments[segments.length - 1]?.endMs ?? null,
      time: startMs / 1000, vocalist: vocalist || null,
      segments: segments.length ? segments : undefined,
      romanized: key ? localized.transliteration[key] || null : null,
      translation: key ? localized.translation[key] || null : null,
    });
  }
  if (!lines.length) return null;
  lines.sort((a, b) => a.startMs - b.startMs);
  const hasSegments = lines.some(l => l.segments?.length);
  const syncLevel = normalizeSyncLevel(timing, hasSegments, lines);
  return {
    provider, syncLevel, byModel, timing: timing || null,
    language: detectScript(lines.map(l => l.text).join(' ')),
    lines, synced: true,
    plainText: lines.map(l => l.text).join('\n'),
    romanization: lines.some(l => l.romanized)
      ? { lang: localized.transliteration.lang || null, lines: lines.map(l => l.romanized) } : null,
    translation: lines.some(l => l.translation)
      ? { lang: localized.translation.lang || null, lines: lines.map(l => l.translation) } : null,
  };
}

/** LyricsPlus V2 JSON. `syllabus` is only syllable sync when type says so. */
export function parseLyricsPlus(json) {
  if (!json || !Array.isArray(json.lyrics) || !json.lyrics.length) return null;
  const lines = json.lyrics.map(entry => {
    const startMs = Math.round(Number(entry.time) || 0);
    const durationMs = Math.round(Number(entry.duration) || 0);
    const segments = Array.isArray(entry.syllabus) && entry.syllabus.length
      ? entry.syllabus.map(s => ({
        text: String(s.text || ''),
        startMs: Math.round(Number(s.time) || 0),
        endMs: Math.round((Number(s.time) || 0) + (Number(s.duration) || 0)),
      })).filter(s => s.text)
      : undefined;
    return {
      key: entry.element?.key || null,
      text: String(entry.text || '').trim(),
      startMs, endMs: startMs + durationMs, time: startMs / 1000,
      vocalist: entry.element?.singer || null, segments,
    };
  }).filter(l => l.text);
  if (!lines.length) return null;
  // activeLineIndex binary-searches by time; never trust provider order.
  lines.sort((a, b) => a.startMs - b.startMs);
  const hasSegments = lines.some(l => l.segments?.length);
  const syncLevel = normalizeSyncLevel(json.type, hasSegments, lines);
  const meta = json.metadata || {};
  const sourceUrl = meta.sourceUrl || null;
  const isrc = sourceUrl?.match(/lrc\.red\/s\/([A-Z0-9]{12})/i)?.[1]?.toUpperCase()
    || json.processingTime?.selectedSongMetadata?.songISRC || null;
  return {
    provider: 'lyricsplus', syncLevel, type: json.type || null,
    title: meta.title || '', artist: meta.artist || '', album: meta.album || null,
    language: meta.language || detectScript(lines.map(l => l.text).join(' ')),
    totalDuration: meta.totalDuration || null, isrc,
    origin: meta.source || null, attributionUrl: sourceUrl,
    lines, synced: true, plainText: lines.map(l => l.text).join('\n'),
  };
}

/** LiriQo: candidates in primary/tracks; real granularity from structure. */
export function parseLiriQo(json) {
  const raw = [json?.primary, ...(Array.isArray(json?.tracks) ? json.tracks : [])].filter(Boolean);
  const seen = new Set();
  const candidates = [];
  for (const entry of raw) {
    const signature = `${entry.provider}:${entry.title}:${entry.timed?.length || 0}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    const lines = (Array.isArray(entry.timed) ? entry.timed : []).map(t => {
      const words = Array.isArray(t.words) && t.words.length
        ? t.words.map(w => ({
          text: String(w.text ?? w.word ?? ''),
          startMs: Math.round(Number(w.start ?? w.startMs) || 0),
          endMs: Math.round(Number(w.end ?? w.endMs) || 0),
        })).filter(w => w.text)
        : undefined;
      return {
        text: String(t.text || '').trim(),
        startMs: Math.round(Number(t.start) || 0),
        endMs: Math.round(Number(t.end) || 0),
        time: (Number(t.start) || 0) / 1000, segments: words,
      };
    }).filter(l => l.text);
    lines.sort((a, b) => a.startMs - b.startMs);
    const plainText = String(entry.plain || '').trim() || null;
    if (!lines.length && !plainText) continue;
    const hasSegments = lines.some(l => l.segments?.length);
    candidates.push({
      provider: 'liriqo',
      syncLevel: lines.length ? normalizeSyncLevel(entry.syncLevel, hasSegments, lines) : 'plain',
      nativeWordTiming: entry.nativeWordTiming === true,
      upstreamProvider: entry.upstreamProvider || entry.provider || null,
      title: entry.title || '', artist: entry.artist || '', album: entry.album || null,
      duration: Number(entry.duration) || 0, isrc: entry.isrc || null,
      lines, synced: lines.length > 0, plainText,
    });
  }
  return candidates;
}

/** Segment fill progress from the REAL player position. 0..1, never invented. */
export function segmentProgress(segment, positionMs) {
  if (!segment) return 0;
  const start = Number(segment.startMs) || 0;
  const end = Number(segment.endMs) || start;
  if (positionMs <= start) return 0;
  if (end <= start || positionMs >= end) return 1;
  return (positionMs - start) / (end - start);
}

/**
 * Display layout for timed segments: trimmed text plus whether a real word
 * space follows it. The gap must NOT be encoded as a trailing space inside
 * the rendered Text: React Native (Android and Windows) trims trailing
 * whitespace when measuring, so "Quaking " + "reality" collapsed into
 * "Quakingreality" in the karaoke overlay. The renderer turns `spaceAfter`
 * into an explicit margin with the measured space width instead.
 *
 * A boundary is a word space when the provider kept whitespace there
 * (TTML/LyricsPlus segment text ending/starting with a space) OR when the
 * line text has whitespace between this segment and the next one (LiriQo
 * word segments carry no spaces at all). Syllable segments inside a word —
 * Latin or Korean — have no whitespace between them in the line text, so
 * they stay joined exactly as before.
 */
export function layoutSegments(segments, lineText) {
  const list = Array.isArray(segments) ? segments : [];
  const line = String(lineText || '').normalize('NFC');
  const lineLower = line.toLowerCase();
  let cursor = 0;
  const laidOut = [];
  list.forEach((segment, index) => {
    const raw = String(segment?.text || '');
    const text = raw.trim();
    if (!text) return;
    let spaceAfter = /\s$/.test(raw) || /^\s/.test(String(list[index + 1]?.text || ''));
    if (line) {
      const needle = text.normalize('NFC');
      let found = line.indexOf(needle, cursor);
      if (found < 0) found = lineLower.indexOf(needle.toLowerCase(), cursor);
      if (found >= 0) {
        cursor = found + needle.length;
        if (/^\s/.test(line.slice(cursor))) spaceAfter = true;
      }
    }
    laidOut.push({ ...segment, text, spaceAfter });
  });
  if (laidOut.length) laidOut[laidOut.length - 1].spaceAfter = false;
  return laidOut;
}

/**
 * Group laid-out segments into whole WORDS for line wrapping.
 *
 * A word is a run of segments with no word space between them (Latin or
 * Korean syllables of one word, or one word segment). The renderer wraps
 * only BETWEEN these groups: a word that does not fit the rest of the
 * visual line moves whole to the next visual line, never split mid-word
 * ("leg / endary") and never leaving a blank line behind. Each group
 * keeps whether a real space follows it.
 */
export function groupSegmentsIntoWords(laidOutSegments) {
  const words = [];
  let current = [];
  for (const segment of laidOutSegments || []) {
    current.push(segment);
    if (segment.spaceAfter) {
      words.push({ segments: current, spaceAfter: true });
      current = [];
    }
  }
  if (current.length) words.push({ segments: current, spaceAfter: false });
  return words;
}

/**
 * Active line for a real player position: the last line whose timestamp has
 * passed (50ms early tolerance, same as the previous linear scan). Binary
 * search so a position update never walks the whole lyric.
 */
export function activeLineIndex(lines, positionMs) {
  if (!Array.isArray(lines) || !lines.length) return -1;
  const limitSeconds = Math.max(0, Number(positionMs) || 0) / 1000 + 0.05;
  let low = 0;
  let high = lines.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((Number(lines[mid].time) || 0) <= limitSeconds) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

/**
 * Smooth karaoke clock anchored on the last REAL player position sample:
 * interpolates only while playing and never more than 1s past that sample,
 * so buffering cannot run away and pause/seek re-anchor immediately.
 */
export function karaokeDisplayPosition(anchor, nowMs, isPlaying) {
  const pos = Number(anchor?.pos) || 0;
  if (!isPlaying) return pos;
  const elapsed = Math.min(1000, Math.max(0, (Number(nowMs) || 0) - (Number(anchor?.at) || 0)));
  return pos + elapsed;
}

/** Parse WebP dimensions from header bytes (VP8X / VP8L / VP8). */
export function webpDimensions(bytes) {
  if (!bytes || bytes.length < 30) return null;
  const riff = String.fromCharCode(...bytes.slice(0, 4));
  const webp = String.fromCharCode(...bytes.slice(8, 12));
  if (riff !== 'RIFF' || webp !== 'WEBP') return null;
  const chunk = String.fromCharCode(...bytes.slice(12, 16));
  if (chunk === 'VP8X') {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    return {
      width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
      height: (bytes[28] | (bytes[29] << 8)) & 0x3fff,
    };
  }
  return null;
}

export function isValidIsrc(value) {
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(String(value || '').toUpperCase());
}

/**
 * Provider cascade (Davi, 2026-12-29): LyricsPlus and LRC.RED are
 * the syllable-capable providers. Syllable from either stops
 * everything. Word from LyricsPlus still lets LRC.RED be asked
 * (it may have syllable). With no syllable from the two, the best
 * word in provider order wins and the remaining providers are
 * word/line reserve only -- no hunting syllable where it cannot
 * exist: once a word is in hand and no syllable-capable provider
 * remains unasked, stop. QQ-origin candidates are refused and
 * the cascade continues. Steps run sequentially in the corrected
 * hierarchy order; each step's fetch returns a candidate, an
 * array of candidates, or null.
 */
export async function runLyricsCascade(steps) {
  const candidates = [];
  const requested = [];
  const bestSync = () => candidates.reduce(
    (best, c) => Math.max(best, SYNC_RANK[c.syncLevel] || 0), 0);
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    requested.push(step.provider);
    let result = null;
    try { result = await step.fetch(); } catch { result = null; }
    const found = (Array.isArray(result) ? result : [result])
      .filter(Boolean)
      .filter((candidate) => !isQqOrigin(candidate));
    candidates.push(...found);
    if (bestSync() >= SYNC_RANK.syllable) break;
    const syllableStillPossible = steps
      .slice(index + 1)
      .some((later) => later.syllableCapable);
    if (bestSync() >= SYNC_RANK.word && !syllableStillPossible) break;
  }
  return { candidates, requested };
}
