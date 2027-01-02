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
  // Keep Unicode letters/numbers, not only a-z0-9: a Korean,
  // Chinese, Japanese or Russian title normalized to '' and
  // could never match its own instrumental version.
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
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
// says so -- Davi's rule (2026-12-28): the title must carry
// "instrumental" or "playback", nothing else qualifies.
// Looser markers (karaoke version, off vocal, backing track)
// let vocal versions through, including the original
// videoclip itself. Fan uploads are welcome; a plain cover,
// remix or lyric video with vocals is not what the row
// promises.
const INSTRUMENTAL_MARKER = /\b(instrumental|playback)\b/;
const REJECT_MARKER = /\b(remix|live|ao vivo|sped up|slowed|nightcore|8d audio|reverb|reaction|tutorial|how to play|guitar lesson|piano tutorial)\b/;

// CJK scripts do not delimit words with spaces: a title
// token is routinely glued to its neighbours in an upload
// title (晴天钢琴版, 봄날피아노, 夜に駆けるinstrumental), and
// a whole title can be one or two characters (晴天, 愛).
// Such tokens therefore match by containment in the
// space-removed candidate title and are never dropped for
// being short; Latin tokens keep exact word matching, so
// "love" still does not match "glove".
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function isCjkToken(token) {
  return CJK_CHAR.test(token);
}

function keepMatchToken(token) {
  return token.length > 2 || isCjkToken(token);
}

function tokenMatches(token, paddedText, compactText) {
  return isCjkToken(token)
    ? compactText.includes(token)
    : paddedText.includes(` ${token} `);
}

// The original itself never counts, in either identity:
// the slot's own id AND its official counterpart. An ATV
// slot's counterpart is the original videoclip (OMV), and
// excluding only the slot id let that clip be picked as
// its own "instrumental" whenever its title carried a
// marker word (Davi 2026-12-28). History/playlist identity
// also carries the pair as clipVideoId/audioVideoId.
function excludedOriginalIds(track) {
  return new Set([
    track?.videoId, track?.id,
    track?.counterpart?.videoId,
    track?.clipVideoId, track?.audioVideoId,
  ].filter((id) => /^[A-Za-z0-9_-]{11}$/.test(String(id || ''))));
}

// A candidate picked earlier is revalidated against the
// track as known NOW: counterpart metadata can arrive after
// the entry search already cached a pick, and that pick may
// be the original clip itself. Marker rechecked too, so a
// candidate cached under looser rules never survives.
function candidateValidForTrack(track, candidate) {
  if (!candidate) return false;
  const videoId = candidate.videoId
    || (/^[A-Za-z0-9_-]{11}$/.test(String(candidate.id || ''))
      ? candidate.id : null);
  if (!videoId || excludedOriginalIds(track).has(videoId)) return false;
  return INSTRUMENTAL_MARKER.test(normalizeText(candidate.title));
}

export function pickInstrumentalCandidate(track, results) {
  if (!track || !Array.isArray(results)) return null;
  const excludedIds = excludedOriginalIds(track);
  const allTitleTokens = normalizeText(track.title).split(' ').filter(Boolean);
  const titleTokens = allTitleTokens.filter(keepMatchToken);
  const effectiveTitleTokens = titleTokens.length ? titleTokens : allTitleTokens;
  const cjkTitleTokens = effectiveTitleTokens.filter(isCjkToken);
  const artistTokens = normalizeText(cleanArtistName(track.artist))
    .split(' ').filter(keepMatchToken);
  const ownDuration = durationSecondsOf(track);
  let best = null;
  for (const candidate of results) {
    const videoId = candidate?.videoId
      || (/^[A-Za-z0-9_-]{11}$/.test(String(candidate?.id || ''))
        ? candidate.id : null);
    if (!videoId || excludedIds.has(videoId) || !candidate.uri) continue;
    const title = normalizeText(candidate.title);
    if (!INSTRUMENTAL_MARKER.test(title) || REJECT_MARKER.test(title)) continue;
    const paddedTitle = ` ${title} `;
    const compactTitle = title.replace(/ /g, '');
    const titleHits = effectiveTitleTokens
      .filter((token) => tokenMatches(token, paddedTitle, compactTitle)).length;
    if (effectiveTitleTokens.length && titleHits < Math.ceil(effectiveTitleTokens.length / 2)) continue;
    // Mixed CJK/Latin title: the Latin half alone is not the
    // song (晴天 Sunny Day is not "Sunny Day instrumental"),
    // however many Latin tokens hit. At least one CJK title
    // token must be present, glued or spaced.
    if (cjkTitleTokens.length && !cjkTitleTokens
      .some((token) => tokenMatches(token, paddedTitle, compactTitle))) continue;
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
    else if (/\bplayback\b/.test(title)) score += 15;
    const channel = normalizeText(candidate.channel || candidate.artist);
    if (artistTokens.some((token) => tokenMatches(token, paddedTitle, compactTitle)
      || channel.includes(token))) {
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
  if (entry?.status === 'ready'
    && !candidateValidForTrack(track, entry.prepared?.track)) {
    cache.delete(key);
    return null;
  }
  return preparedUsable(entry) ? entry.prepared : null;
}

// Every cache write goes through here so the cap holds on
// ALL branches (none / found-but-unextracted / ready /
// stale-aborted with a candidate), not only the ones that
// remembered the eviction loop. Delete-then-set also makes
// the entry most-recent, so eviction never drops the entry
// just written for an older slot it already occupied.
function setCacheEntry(key, entry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > 50) cache.delete(cache.keys().next().value);
}

// One search+extraction run. Resolves an outcome object so a
// stale-aborted background run is distinguishable from a
// genuine "none found": the two used to both resolve null,
// and a click/advance that had JOINED the background run
// inherited its abort (its isStale sees the load's isLoading)
// as a spurious "instrumental não encontrado".
function startPrepareInstrumental(track, key, cached, options) {
  const entry = { promise: null };
  entry.promise = (async () => {
    try {
      const artist = cleanArtistName(track.artist);
      const queries = [
        artist ? `${artist} ${track.title} instrumental` : null,
        `${track.title} instrumental`,
        // "Playback" is the other title word Davi accepts;
        // searched only when no instrumental-titled version
        // was found, so the common path costs no extra query.
        artist ? `${artist} ${track.title} playback` : null,
        `${track.title} playback`,
      ].filter(Boolean);
      // A version already found (stream expired or its
      // preparation failed) is re-extracted, never re-searched.
      let candidate = cached?.status === 'ready'
        ? cached.prepared?.track || null : null;
      let searchAnswered = Boolean(candidate);
      for (const query of candidate ? [] : queries) {
        if (options.isStale?.()) {
          return { prepared: null, staleAborted: true };
        }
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
          setCacheEntry(key, { status: 'none', prepared: null, at: Date.now() });
        }
        logEvent('PLAYER', 'Instrumental não encontrado', {
          level: 'warn', detail: { title: track.title || '' },
        });
        return { prepared: null, staleAborted: false };
      }
      if (options.isStale?.()) {
        // Keep the found version: the fresh retry (or the
        // click) re-extracts it instead of re-searching.
        setCacheEntry(key, {
          status: 'ready',
          prepared: { track: candidate, stream: null },
          at: Date.now(),
        });
        return { prepared: null, staleAborted: true };
      }
      const stream = await getStreamUrl(candidate.uri, 'audio', {
        purpose: 'prefetch',
        trackMeta: candidate,
      }).catch(() => null);
      if (!stream?.success || !stream.url) {
        // Keep the found version: the click can still extract
        // it as an explicit playback request.
        const prepared = { track: candidate, stream: null };
        setCacheEntry(key, { status: 'ready', prepared, at: Date.now() });
        logEvent('PLAYER', 'Instrumental achado; extração preparada falhou', {
          level: 'warn',
          detail: { title: track.title || '', code: stream?.code || null },
        });
        return { prepared, staleAborted: false };
      }
      const prepared = {
        track: candidate,
        stream: { ...stream, mediaUrl: candidate.uri },
      };
      setCacheEntry(key, { status: 'ready', prepared, at: Date.now() });
      logEvent('PLAYER', 'Instrumental preparado', {
        detail: { title: track.title || '' },
      });
      return { prepared, staleAborted: false };
    } catch (error) {
      logEvent('PLAYER', 'Preparação do instrumental falhou', {
        level: 'warn',
        detail: { title: track.title || '', code: error?.code || null },
      });
      return { prepared: null, staleAborted: false };
    } finally {
      // Identity-guarded: a fresh retry may already have
      // replaced this entry in pending; deleting by key alone
      // would drop the live run and let a third caller start
      // a duplicate search beside it.
      if (pending.get(key) === entry) pending.delete(key);
    }
  })();
  pending.set(key, entry);
  return entry;
}

/**
 * Search + extract the instrumental version of a track.
 * Resolves { track, stream } or null (none found / failed);
 * never rejects, so background preparation cannot break
 * playback. Joins an identical in-flight preparation --
 * except that a foreground caller (the menu click, forced;
 * or a load/advance, which carries no stale guard) never
 * inherits a background run's stale abort: it drops that
 * entry and retries fresh, without the stale guard, so the
 * load that made the background run stale gets a real
 * search instead of a spurious not-found.
 */
export async function prepareInstrumental(track, options = {}) {
  const key = instrumentalKey(track);
  if (!key || !track?.title) return null;
  let effectiveOptions = options;
  for (;;) {
    let cached = cache.get(key);
    // Counterpart arrived after the pick was cached: a ready
    // entry that is now known to be the original (or no
    // longer passes the title rule) is dropped and searched
    // again, never served or re-extracted.
    if (cached?.status === 'ready'
      && !candidateValidForTrack(track, cached.prepared?.track)) {
      cache.delete(key);
      cached = null;
    }
    if (preparedUsable(cached)) return cached.prepared;
    if (cached?.status === 'none' && effectiveOptions.force !== true
      && Date.now() - cached.at < NONE_TTL_MS) {
      return null;
    }
    // Found version whose stream preparation just failed: the
    // window must not re-extract on every effect; the click
    // (force) still can.
    if (cached?.status === 'ready' && !cached.prepared?.stream?.url
      && effectiveOptions.force !== true && Date.now() - cached.at < 60 * 1000) {
      return cached.prepared;
    }
    const inFlight = pending.get(key);
    if (!inFlight) {
      const entry = startPrepareInstrumental(
        track, key, cached, effectiveOptions);
      const outcome = await entry.promise;
      return outcome.prepared;
    }
    const outcome = await inFlight.promise;
    const foreground = effectiveOptions.force === true
      || typeof effectiveOptions.isStale !== 'function';
    // Joined a run started from a copy without the
    // counterpart: its pick can be the original clip. A
    // foreground caller drops it and searches fresh with
    // the identity known now; background just gets none.
    if (outcome.prepared?.track
      && !candidateValidForTrack(track, outcome.prepared.track)) {
      cache.delete(key);
      if (!foreground) return null;
      if (pending.get(key) === inFlight) pending.delete(key);
      effectiveOptions = { ...effectiveOptions, force: true, isStale: undefined };
      continue;
    }
    if (!outcome.staleAborted || !foreground) return outcome.prepared;
    // Drop only the stale entry we joined (a fellow foreground
    // caller may already have replaced it with the fresh run,
    // which the next loop iteration then joins), and retry
    // fresh: forced, and with no stale guard to abort again.
    if (pending.get(key) === inFlight) pending.delete(key);
    effectiveOptions = { ...effectiveOptions, force: true, isStale: undefined };
  }
}
