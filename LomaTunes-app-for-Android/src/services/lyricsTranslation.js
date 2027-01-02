/**
 * Lyrics translation via Google Translate (keyless web endpoint),
 * requested by Davi (2026-12-31). The provider-supplied translation
 * (usually English, from the TTML localized block) is used only when
 * it already matches the chosen target language; otherwise lines are
 * translated here, cached per song text + language, and shown below
 * the original. Failure never breaks the lyric: it returns null and
 * the original stays on screen. No timestamps are invented: the
 * translation is aligned by line index to the original timing.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

export const TRANSLATION_LANGUAGES = [
  { code: 'pt', name: 'português' },
  { code: 'en', name: 'inglês' },
  { code: 'es', name: 'espanhol' },
  { code: 'fr', name: 'francês' },
  { code: 'de', name: 'alemão' },
  { code: 'it', name: 'italiano' },
  { code: 'ja', name: 'japonês' },
  { code: 'ko', name: 'coreano' },
  { code: 'zh-CN', name: 'chinês' },
  { code: 'ru', name: 'russo' },
  { code: 'ar', name: 'árabe' },
  { code: 'hi', name: 'hindi' },
];

const STORAGE_KEY = '@loma_lyrics_translation_v1';
const MAX_ENTRIES = 200;
const SEPARATOR = '\n@@@\n';
let memory = null;
let loadPromise = null;
const inFlight = new Map();

export function translationLanguageName(code) {
  return TRANSLATION_LANGUAGES.find(l => l.code === code)?.name || code;
}

function hashText(text) {
  let h1 = 0xdeadbeef; let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

async function loadCache() {
  if (memory) return memory;
  if (!loadPromise) {
    loadPromise = AsyncStorage.getItem(STORAGE_KEY)
      .then(raw => { memory = raw ? JSON.parse(raw) : {}; if (!memory || typeof memory !== 'object') memory = {}; return memory; })
      .catch(() => { memory = {}; return memory; })
      .finally(() => { loadPromise = null; });
  }
  return loadPromise;
}

async function persist() {
  try {
    const entries = Object.entries(memory || {});
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0));
      memory = Object.fromEntries(entries.slice(-MAX_ENTRIES));
    }
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(memory));
  } catch { /* cache is disposable */ }
}

async function translateChunk(texts, target) {
  const query = texts.join(SEPARATOR);
  const url = 'https://translate.googleapis.com/translate_a/single'
    + `?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(query)}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json();
  const segments = Array.isArray(payload?.[0]) ? payload[0] : [];
  const joined = segments.map(s => (Array.isArray(s) ? String(s[0] || '') : '')).join('');
  const parts = joined.split(/\s*@@@\s*/);
  if (parts.length !== texts.length) {
    // Separator lost: fall back to one request per line for this chunk.
    const single = [];
    for (const text of texts) single.push(await translateChunk([text], target).then(r => r[0]));
    return single;
  }
  return parts.map(p => p.trim());
}

/**
 * Translate lyric lines to `target`. Returns an array aligned by
 * index (empty string where the original line is empty), or null on
 * failure. Provider translation is NOT handled here.
 */
export async function translateLyricsLines(lines, target) {
  const texts = (lines || []).map(line => String(line?.text || '').trim());
  if (!texts.some(Boolean) || !target) return null;
  const key = `${target}:${hashText(texts.join('\n'))}`;
  if (inFlight.has(key)) return inFlight.get(key);
  const run = (async () => {
    const cache = await loadCache();
    const hit = cache[key];
    if (hit && Array.isArray(hit.lines) && hit.lines.length === texts.length) return hit.lines;
    const result = new Array(texts.length).fill('');
    const pending = texts.map((text, index) => ({ text, index })).filter(x => x.text);
    for (let i = 0; i < pending.length; i += 40) {
      const chunk = pending.slice(i, i + 40);
      const translated = await translateChunk(chunk.map(x => x.text), target);
      chunk.forEach((x, j) => { result[x.index] = translated[j] || ''; });
    }
    if (!result.some(Boolean)) return null;
    cache[key] = { lines: result, savedAt: Date.now() };
    persist().catch(() => {});
    return result;
  })().catch(() => null).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}
