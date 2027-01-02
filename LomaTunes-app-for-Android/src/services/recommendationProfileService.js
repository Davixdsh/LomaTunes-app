/**
 * Local, offline-first taste profile shared by Android and Windows.
 *
 * Signals are intentionally stored as decayed aggregates instead of a raw
 * event log: the profile learns continuously, stays small, and never
 * leaves the device. Playback, completion, repeats, skips, searches, explicit
 * feedback and playlist membership all update the same artist / genre /
 * recording weights used by recommendationService's ranking.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { cleanTitleText, getChannelName, normalizeName, parseArtistFromTrack, cleanArtistName, cleanNormalizedArtistKey } from './artistService';
import { getPreferenceScope } from './musicPreferencesService';

const PREFIX = '@loma/recommendation-profile/v1/';
const HALF_LIFE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 600;
const EVENT_WEIGHTS = {
  play: 1,
  complete: 2.2,
  repeat: 3,
  favorite: 5,
  playlist: 3.5,
  import: 1.2,
  search: 0.7,
  skip: -2.4,
  blocked: -8,
  neutral: 0,
};

const cache = new Map();
const loads = new Map();
let writeQueue = Promise.resolve();

const blank = () => ({
  version: 1,
  updatedAt: 0,
  artists: {},
  genres: {},
  tracks: {},
  searches: {},
  recentSongs: [],
});

export function recommendationArtistKey(track) {
  const parsed = parseArtistFromTrack(track || {});
  const raw = cleanArtistName(parsed?.artist) || cleanArtistName(track?.artist)
    || cleanArtistName(track?.author) || cleanArtistName(track?.uploader)
    || cleanArtistName(track?.channelTitle) || getChannelName(track) || '';
  const key = normalizeName(raw).replace(/\s+(vevo|official|topic|hq|channel)$/g, '').trim();
  // A key built from a contaminated artist ("musica stray kids") and
  // the clean key must be the same key, or the profile splits.
  return cleanNormalizedArtistKey(key);
}

export function recommendationSongKey(track) {
  const parsed = parseArtistFromTrack(track || {});
  const title = normalizeName(cleanTitleText(parsed?.title || track?.title || ''))
    .replace(/\b(official|audio|video|music|lyric|lyrics|mv|remix|live|cover|version|ver|sped up|slowed|instrumental|karaoke)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return null;
  return `${recommendationArtistKey(track) || '?'}::${title}`;
}

export function recommendationGenres(track) {
  const values = [
    track?.genre,
    ...(Array.isArray(track?.genres) ? track.genres : []),
    track?.category,
    ...(Array.isArray(track?.categories) ? track.categories : []),
    ...(Array.isArray(track?.tags) ? track.tags : []),
  ];
  return [...new Set(values.map(value => normalizeName(
    typeof value === 'string' ? value : value?.name || value?.title || ''
  )).filter(value => value && value.length <= 40 && !/music|song|video/.test(value)))].slice(0, 6);
}

function decayFactor(updatedAt, now) {
  if (!updatedAt || now <= updatedAt) return 1;
  return Math.pow(0.5, (now - updatedAt) / HALF_LIFE_MS);
}

function prune(map) {
  const entries = Object.entries(map || {})
    .filter(([, value]) => Number.isFinite(value?.score) && Math.abs(value.score) > 0.01)
    .sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
    .slice(0, MAX_ENTRIES);
  return Object.fromEntries(entries);
}

function cleanProfileKey(field, key) {
  if (field === 'artists') return cleanNormalizedArtistKey(key);
  if (field === 'tracks') {
    const at = String(key).indexOf('::');
    if (at < 0) return String(key);
    const artist = cleanNormalizedArtistKey(String(key).slice(0, at)) || '?';
    return `${artist}::${String(key).slice(at + 2)}`;
  }
  return String(key);
}

export function normalizeRecommendationProfile(raw, now = Date.now()) {
  const profile = { ...blank(), ...(raw && typeof raw === 'object' ? raw : {}) };
  const factor = decayFactor(Number(profile.updatedAt) || 0, now);
  for (const field of ['artists', 'genres', 'tracks', 'searches']) {
    const source = profile[field] && typeof profile[field] === 'object' ? profile[field] : {};
    // Merge keys that only differ by category contamination
    // ("musica stray kids" + "stray kids"): scores/counts add up,
    // nothing learned is dropped, and re-normalizing the merged
    // profile is a no-op (keys are already clean).
    const merged = {};
    for (const [rawKey, value] of Object.entries(source)) {
      const key = cleanProfileKey(field, rawKey);
      if (!key) continue;
      const label = field === 'artists'
        ? cleanArtistName(value?.label) || key
        : String(value?.label || key);
      const entry = {
        score: (Number(value?.score) || 0) * factor,
        count: Math.max(0, Number(value?.count) || 0),
        skips: Math.max(0, Number(value?.skips) || 0),
        lastAt: Math.max(0, Number(value?.lastAt) || 0),
        label: label.slice(0, 120),
      };
      const existing = merged[key];
      if (!existing) { merged[key] = entry; continue; }
      existing.score += entry.score;
      existing.count += entry.count;
      existing.skips += entry.skips;
      existing.lastAt = Math.max(existing.lastAt, entry.lastAt);
      if (entry.label && entry.label !== key
          && (existing.label === key || entry.lastAt >= existing.lastAt)) {
        existing.label = entry.label;
      }
    }
    profile[field] = prune(merged);
  }
  const recentSeen = new Set();
  profile.recentSongs = Array.isArray(profile.recentSongs)
    ? profile.recentSongs.filter(item => item?.key)
      .map(item => ({ ...item, key: cleanProfileKey('tracks', item.key) }))
      .filter(item => !recentSeen.has(item.key) && recentSeen.add(item.key))
      .slice(0, 100)
    : [];
  profile.updatedAt = now;
  return profile;
}

function bump(map, key, weight, now, label = key, skipped = false) {
  if (!key || !weight) return;
  const current = map[key] || { score: 0, count: 0, skips: 0, lastAt: 0, label };
  current.score = Math.max(-30, Math.min(60, current.score + weight));
  current.count += weight > 0 ? 1 : 0;
  current.skips += skipped ? 1 : 0;
  current.lastAt = now;
  current.label = String(label || key).slice(0, 120);
  map[key] = current;
}

export function applyRecommendationSignal(profile, signal, now = Date.now()) {
  const next = normalizeRecommendationProfile(profile, now);
  const type = signal?.type;
  const weight = EVENT_WEIGHTS[type];
  if (!Number.isFinite(weight)) return next;
  const track = signal.track || null;
  if (track) {
    const artist = recommendationArtistKey(track);
    const parsed = parseArtistFromTrack(track);
    bump(next.artists, artist, weight, now,
      cleanArtistName(parsed?.artist) || cleanArtistName(track.artist) || artist,
      type === 'skip');
    for (const genre of recommendationGenres(track)) bump(next.genres, genre, weight * 0.7, now, genre, type === 'skip');
    bump(next.tracks, recommendationSongKey(track), weight, now, track.title, type === 'skip');
    if (weight > 0 && ['play', 'complete', 'repeat', 'favorite', 'playlist'].includes(type)) {
      const key = recommendationSongKey(track);
      if (key) {
        next.recentSongs = [{ key, at: now }, ...next.recentSongs.filter(item => item.key !== key)].slice(0, 100);
      }
    }
  }
  if (type === 'search' && signal.query) {
    const query = normalizeName(signal.query);
    if (next.searches[query] && now - next.searches[query].lastAt < 10 * 60 * 1000) return next;
    bump(next.searches, query, weight, now, signal.query);
    // A search naming a known artist is a weak artist signal; unknown text
    // remains only a search term and is never treated as a genre.
    if (next.artists[query]) bump(next.artists, query, weight, now, signal.query);
  }
  next.updatedAt = now;
  return next;
}

function storageKey(scope = getPreferenceScope()) {
  return `${PREFIX}${scope}`;
}

const consolidatedScopes = new Set();

/**
 * Older builds kept a copy of this profile under a per-account scope
 * inside the same local profile. Consolidate once per scope: the
 * most recently updated copy wins whole (summing would double-count
 * the learning both copies share), it is written to the local scope,
 * and the emptied scope keys are removed.
 */
async function consolidateRecommendationScopes(scope) {
  if (consolidatedScopes.has(scope)) return null;
  consolidatedScopes.add(scope);
  try {
    if (typeof AsyncStorage.getAllKeys !== 'function') return null;
    const match = /^profile:([A-Za-z0-9_-]+):/.exec(scope);
    const belongs = other => match
      ? other.startsWith(`profile:${match[1]}:`)
      : !other.startsWith('profile:');
    const keys = await AsyncStorage.getAllKeys();
    let winner = null;
    const staleKeys = [];
    for (const key of keys) {
      const text = String(key);
      if (!text.startsWith(PREFIX)) continue;
      const other = text.slice(PREFIX.length);
      if (other === scope || !belongs(other)) continue;
      let raw = null;
      try { raw = JSON.parse(await AsyncStorage.getItem(text) || 'null'); }
      catch (_) { continue; }
      if (raw && typeof raw === 'object') {
        if (!winner || (Number(raw.updatedAt) || 0) > (Number(winner.updatedAt) || 0)) {
          winner = raw;
        }
        staleKeys.push(text);
      }
    }
    if (!winner) return null;
    let current = null;
    try { current = JSON.parse(await AsyncStorage.getItem(storageKey(scope)) || 'null'); }
    catch (_) { current = null; }
    const chosen = current && (Number(current.updatedAt) || 0) >= (Number(winner.updatedAt) || 0)
      ? current : winner;
    if (chosen !== current) {
      await AsyncStorage.setItem(storageKey(scope), JSON.stringify(chosen));
    }
    for (const key of staleKeys) await AsyncStorage.removeItem(key);
    return chosen;
  } catch (_) {
    consolidatedScopes.delete(scope);
    return null;
  }
}

export async function getRecommendationProfile(scope = getPreferenceScope()) {
  if (cache.has(scope)) return normalizeRecommendationProfile(cache.get(scope));
  if (!loads.has(scope)) {
    loads.set(scope, (async () => {
      const consolidated = await consolidateRecommendationScopes(scope);
      let raw = consolidated;
      if (!raw) {
        try { raw = JSON.parse(await AsyncStorage.getItem(storageKey(scope)) || 'null'); } catch (_) { raw = null; }
      }
      const profile = normalizeRecommendationProfile(raw);
      cache.set(scope, profile);
      return profile;
    })().finally(() => loads.delete(scope)));
  }
  return loads.get(scope);
}

/** Fire-and-forget friendly: failures never block playback or search. */
export function recordRecommendationSignal(signal, scope = getPreferenceScope()) {
  const run = writeQueue.catch(() => {}).then(async () => {
    const current = await getRecommendationProfile(scope);
    const next = applyRecommendationSignal(current, signal);
    cache.set(scope, next);
    try { await AsyncStorage.setItem(storageKey(scope), JSON.stringify(next)); } catch (_) { /* local profile is best-effort */ }
    return next;
  });
  writeQueue = run.catch(() => {});
  return run;
}

export function recordRecommendationSignals(signals, scope = getPreferenceScope()) {
  const list = (signals || []).filter(Boolean).slice(0, 300);
  if (!list.length) return Promise.resolve(null);
  const run = writeQueue.catch(() => {}).then(async () => {
    let next = await getRecommendationProfile(scope);
    for (const signal of list) next = applyRecommendationSignal(next, signal);
    cache.set(scope, next);
    try { await AsyncStorage.setItem(storageKey(scope), JSON.stringify(next)); } catch (_) { /* best-effort */ }
    return next;
  });
  writeQueue = run.catch(() => {});
  return run;
}

export function resetRecommendationProfileMemory() { cache.clear(); loads.clear(); consolidatedScopes.clear(); }

export function topProfileEntries(map, limit = 8) {
  return Object.entries(map || {})
    .filter(([, value]) => value.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, limit)
    .map(([key, value]) => ({ key, ...value }));
}

export default {
  applyRecommendationSignal,
  getRecommendationProfile,
  normalizeRecommendationProfile,
  recordRecommendationSignal,
  recordRecommendationSignals,
  recommendationArtistKey,
  recommendationGenres,
  recommendationSongKey,
  topProfileEntries,
};
