/**
 * Instrumental mode ("Ouvir só instrumental", Davi 2026-12-26).
 *
 * The instrumental version is searched as soon as the Player
 * opens a track (fan-made versions are fine), its audio stream
 * is extracted in the background, and clicking the menu row
 * then swaps the sounding source at the same position with no
 * transition of its own. While the mode is on, the next queue
 * tracks are prepared the same way, so advances and the
 * Crossfade between them also play instrumental.
 *
 * The search is the regular-YouTube video search, always
 * anonymous (local InnerTube, never the account), so nothing
 * searched here lands in the user's YouTube history -- the
 * same rule as the explicit Clipes search. Background
 * extraction uses the prefetch purpose: anonymous only, no
 * account reserve spent for a version nobody clicked yet.
 *
 * Identity stays the original song everywhere (title, cover,
 * lyrics, queue slot); only the audio source changes. This
 * module owns the mode flag and the prepared cache so a
 * Player remount and the detached session agree on both.
 */
import { searchTracks } from './searchService';
import { getStreamUrl } from './mediaService';
import { cleanArtistName } from './artistService';
import { logEvent } from './diagnosticsService';
import { onProfileChange, loadProfiles } from './profileService';

let instrumentalMode = false;
const listeners = new Set();
// key -> { status: 'ready'|'none', prepared, at } and in-flight
// promises, so entry search, toggle and next-track preparation
// join one search+extraction instead of racing the native
// bridge (one InnerTube request at a time).
const cache = new Map();
const pending = new Map();
const NONE_TTL_MS = 10 * 60 * 1000;

export function isInstrumentalMode() {
  return instrumentalMode;
}

export function setInstrumentalMode(enabled) {
  const next = enabled === true;
  if (next === instrumentalMode) return instrumentalMode;
  instrumentalMode = next;
  listeners.forEach((listener) => {
    try { listener(instrumentalMode); } catch (_) {}
  });
  return instrumentalMode;
}

// The mode belongs to the listening session of one profile:
// switching profile never carries it into the next one.
let lastActiveProfileId = null;
// Seed before any switch can happen: loadProfiles does not
// notify, and setActiveProfile awaits the same load, so the
// first switch is always compared against the real profile.
loadProfiles().then((snapshot) => {
  if (!lastActiveProfileId) lastActiveProfileId = snapshot?.activeId || null;
}).catch(() => {});
onProfileChange((snapshot) => {
  const activeId = snapshot?.activeId || null;
  if (lastActiveProfileId && activeId && activeId !== lastActiveProfileId) {
    setInstrumentalMode(false);
  }
  if (activeId) lastActiveProfileId = activeId;
});

export function onInstrumentalModeChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function instrumentalKey(track) {
  if (!track) return null;
  const id = track.videoId || track.id;
  if (id && /^[A-Za-z0-9_-]{11}$/.test(String(id))) return `vid:${id}`;
  return track.uri ? `uri:${track.uri}` : null;
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function durationSecondsOf(track) {
  const direct = Number(track?.durationSeconds
    ?? (Number(track?.durationMs) > 0 ? Number(track.durationMs) / 1000 : NaN));
  if (Number.isFinite(direct) && direct > 0) return direct;
  const raw = track?.duration;
  if (typeof raw === 'string' && raw.includes(':')) {
    const parts = raw.split(':').map(Number);
    if (parts.length >= 2 && parts.length <= 3
      && parts.every((part) => Number.isFinite(part) && part >= 0)) {
      return parts.reduce((acc, part) => acc * 60 + part, 0);
    }
    return 0;
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

// A version only counts as instrumental when its own title
// says so. Fan uploads are welcome; a plain cover, remix or
// lyric video with vocals is not what the row promises.
const INSTRUMENTAL_MARKER = /\b(instrumental|off vocal|no vocals?|without vocals?|backing track|karaoke version|instrumental version)\b/;
const REJECT_MARKER = /\b(remix|live|ao vivo|sped up|slowed|nightcore|8d audio|reverb|reaction|tutorial|how to play|guitar lesson|piano tutorial)\b/;

export function pickInstrumentalCandidate(track, results) {
  if (!track || !Array.isArray(results)) return null;
  const ownId = track.videoId || track.id;
  const allTitleTokens = normalizeText(track.title).split(' ').filter(Boolean);
  const titleTokens = allTitleTokens.filter((token) => token.length > 2);
  const effectiveTitleTokens = titleTokens.length ? titleTokens : allTitleTokens;
  const artistTokens = normalizeText(cleanArtistName(track.artist))
    .split(' ').filter((token) => token.length > 2);
  const ownDuration = durationSecondsOf(track);
  let best = null;
  for (const candidate of results) {
    const videoId = candidate?.videoId
      || (/^[A-Za-z0-9_-]{11}$/.test(String(candidate?.id || ''))
        ? candidate.id : null);
    if (!videoId || videoId === ownId || !candidate.uri) continue;
    const title = normalizeText(candidate.title);
    if (!INSTRUMENTAL_MARKER.test(title) || REJECT_MARKER.test(title)) continue;
    const paddedTitle = ` ${title} `;
    const titleHits = effectiveTitleTokens.filter((token) => paddedTitle.includes(` ${token} `)).length;
    if (effectiveTitleTokens.length && titleHits < Math.ceil(effectiveTitleTokens.length / 2)) continue;
    const duration = durationSecondsOf(candidate);
    // A fan version may carry a short intro/outro, but a
    // 10-minute loop or a 40-second snippet is another thing.
    if (ownDuration > 0 && duration > 0) {
      const ratio = duration / ownDuration;
      if (ratio < 0.7 || ratio > 1.35) continue;
    }
    if (ownDuration > 90 && duration > 0 && duration < 60) continue;
    let score = titleHits * 10;
    if (/\binstrumental\b/.test(title)) score += 20;
    if (artistTokens.some((token) => paddedTitle.includes(` ${token} `)
      || normalizeText(candidate.channel || candidate.artist).includes(token))) {
      score += 15;
    }
    if (ownDuration > 0 && duration > 0) {
      score -= Math.min(30, Math.abs(duration - ownDuration) / 3);
    }
    if (!best || score > best.score) best = { candidate, videoId, score };
  }
  return best ? best.candidate : null;
}

function preparedUsable(entry) {
  if (!entry || entry.status !== 'ready' || !entry.prepared?.stream?.url) {
    return false;
  }
  const expiresAt = entry.prepared.stream.expiresAt;
  if (expiresAt && Date.now() + 60 * 1000 >= expiresAt) return false;
  // No expire in the URL: cap reuse at the stream cache TTL
  // instead of trusting a signed URL forever.
  const obtainedAt = entry.prepared.stream.obtainedAt || entry.at;
  return Date.now() - obtainedAt < 8 * 60 * 1000;
}

/** Synchronously usable prepared instrumental, or null. */
export function getPreparedInstrumental(track) {
  const key = instrumentalKey(track);
  if (!key) return null;
  const entry = cache.get(key);
  return preparedUsable(entry) ? entry.prepared : null;
}

/**
 * Search + extract the instrumental version of a track.
 * Resolves { track, stream } or null (none found / failed);
 * never rejects, so background preparation cannot break
 * playback. Joins an identical in-flight preparation.
 */
export function prepareInstrumental(track, options = {}) {
  const key = instrumentalKey(track);
  if (!key || !track?.title) return Promise.resolve(null);
  const cached = cache.get(key);
  if (preparedUsable(cached)) return Promise.resolve(cached.prepared);
  if (cached?.status === 'none' && options.force !== true
    && Date.now() - cached.at < NONE_TTL_MS) {
    return Promise.resolve(null);
  }
  // Found version whose stream preparation just failed: the
  // window must not re-extract on every effect; the click
  // (force) still can.
  if (cached?.status === 'ready' && !cached.prepared?.stream?.url
    && options.force !== true && Date.now() - cached.at < 60 * 1000) {
    return Promise.resolve(cached.prepared);
  }
  if (pending.has(key)) return pending.get(key);
  const request = (async () => {
    try {
      const artist = cleanArtistName(track.artist);
      const queries = [
        artist ? `${artist} ${track.title} instrumental` : null,
        `${track.title} instrumental`,
      ].filter(Boolean);
      // A version already found (stream expired or its
      // preparation failed) is re-extracted, never re-searched.
      let candidate = cached?.status === 'ready'
        ? cached.prepared?.track || null : null;
      let searchAnswered = Boolean(candidate);
      for (const query of candidate ? [] : queries) {
        if (options.isStale?.()) return null;
        // Regular YouTube, always anonymous: forceLocal keeps
        // it on the local InnerTube video search, which never
        // carries the account session.
        const result = await searchTracks(query, {
          type: 'video', forceLocal: true, maxResults: 20,
        }).catch(() => null);
        if (result?.success) searchAnswered = true;
        candidate = pickInstrumentalCandidate(track, result?.tracks || []);
        if (candidate) break;
      }
      if (!candidate) {
        // A cancelled/failed search is not proof none exists:
        // only a search that actually answered earns the
        // negative cache.
        if (searchAnswered) {
          cache.set(key, { status: 'none', prepared: null, at: Date.now() });
          while (cache.size > 50) cache.delete(cache.keys().next().value);
        }
        logEvent('PLAYER', 'Instrumental não encontrado', {
          level: 'warn', detail: { title: track.title || '' },
        });
        return null;
      }
      if (options.isStale?.()) return null;
      const stream = await getStreamUrl(candidate.uri, 'audio', {
        purpose: 'prefetch',
        trackMeta: candidate,
      }).catch(() => null);
      if (!stream?.success || !stream.url) {
        // Keep the found version: the click can still extract
        // it as an explicit playback request.
        const prepared = { track: candidate, stream: null };
        cache.set(key, { status: 'ready', prepared, at: Date.now() });
        logEvent('PLAYER', 'Instrumental achado; extração preparada falhou', {
          level: 'warn',
          detail: { title: track.title || '', code: stream?.code || null },
        });
        return prepared;
      }
      const prepared = {
        track: candidate,
        stream: { ...stream, mediaUrl: candidate.uri },
      };
      cache.set(key, { status: 'ready', prepared, at: Date.now() });
      while (cache.size > 50) cache.delete(cache.keys().next().value);
      logEvent('PLAYER', 'Instrumental preparado', {
        detail: { title: track.title || '' },
      });
      return prepared;
    } catch (error) {
      logEvent('PLAYER', 'Preparação do instrumental falhou', {
        level: 'warn',
        detail: { title: track.title || '', code: error?.code || null },
      });
      return null;
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, request);
  return request;
}
