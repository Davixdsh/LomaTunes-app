import { publisherEvidence, sameArtist } from '../utils/sourceIdentity';
import { searchTracks, isLocalYtDlpAvailable } from './searchService';
import { getVideoId, getChannelName, normalizeName, cleanTitleText, parseArtistFromTrack, cleanArtistName, isContaminatedArtistName } from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';
import { startOperation, logEvent } from './diagnosticsService';
import { officialClipCounterpart } from '../utils/counterpartSync';

const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 300;
const TOPIC_CHANNEL_PATTERN = /^(.*?)\s*(?:[-–—−]\s*|\s+)topic(?:\s*\(\d+\))?\s*$/i;
const CLIP_TITLE = /(?:\b(?:official\s*(?:music\s*)?(?:video|clip|mv|pv)|official\s*m\/?v|v[ií]deo\s*oficial|clipe\s*oficial|clip\s*oficial|videoclipe|music\s*(?:video|clip)|m\/?v|mv|pv)\b|뮤직비디오|ミュージックビデオ)/i;
const AUDIO_ONLY_TITLE = /\b(?:official\s*audio|[aá]udio\s*oficial|lyrics?|letra|visuali[sz]er|art\s*track|audio\s*only)\b/i;
const videoCache = new Map();
const videoInFlight = new Map();
// Proof that a completed, conclusive clip search found no
// official videoclip for a track (button hides for that track).
// Errors/timeouts/inconclusive searches never land here. Entries
// expire so a clip published later can be found again, and
// invalidateAudioSourceCache drops them explicitly.
const NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000;
const videoUnavailable = new Map();
// Session circuit breaker for the remote (Lavalink) clip search: one
// timeout means the remote server is not answering usefully (cold
// start / down), so no later clip search this session pays for it
// again. The local search and the remote video-info fallback
// (searchService SERVER_URL) are unaffected.
let remoteClipSearchTimedOut = false;

function trackCacheKey(track) {
  if (!track) return null;
  const vid = getVideoId(track);
  if (vid) return `vid:${vid}`;
  const uri = track.uri || track.id || '';
  if (uri) return `uri:${String(uri)}`;
  const title = String(track.title || '').trim();
  const artist = cleanArtistName(track.artist) || cleanArtistName(track.author);
  if (title || artist) return `ta:${normalizeName(artist)}::${normalizeName(title)}`;
  return null;
}

function pruneCache(cache) {
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  const entries = Array.from(cache.entries());
  entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const toDelete = entries.length - MAX_CACHE_ENTRIES;
  for (let i = 0; i < toDelete; i += 1) cache.delete(entries[i][0]);
}

function isCacheValid(entry) {
  if (!entry) return false;
  return Date.now() - (entry.at || 0) < POSITIVE_TTL_MS;
}

function readCache(cache, key, force, query = null) {
  if (force || !key) return null;
  const entry = cache.get(key);
  // Self-healing: an entry resolved under a contaminated artist
  // ("M\u00fasica \u2022 X", or the category alone) was searched with the
  // wrong query and may hold the wrong clip; never serve it again.
  if (entry && (isContaminatedArtistName(entry.artist)
      || isContaminatedArtistName(entry.channel))) {
    cache.delete(key);
    return null;
  }
  if (entry && query && ((query.artist && normalizeName(cleanArtistName(query.artist)) !== normalizeName(entry.artist)) ||
      (query.title && normalizeName(query.title) !== normalizeName(entry.title)))) {
    cache.delete(key);
    return null;
  }
  return entry && isCacheValid(entry) ? entry : null;
}

function writeCache(cache, key, value) {
  if (!key || value.fallback) return;
  cache.set(key, { ...value, at: Date.now() });
  pruneCache(cache);
}

function parseDurationToSec(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value);
  }
  const str = String(value).trim();
  if (!str) return 0;
  if (/^\d+:\d{2}(:\d{2})?$/.test(str)) {
    const parts = str.split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const num = Number(str);
  if (Number.isFinite(num)) return Math.floor(num);
  return 0;
}

function textSimilarity(aRaw, bRaw) {
  const a = normalizeName(aRaw);
  const b = normalizeName(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokensA = new Set(a.split(' ').filter(Boolean));
  const tokensB = new Set(b.split(' ').filter(Boolean));
  if (!tokensA.size || !tokensB.size) return a === b ? 1 : 0;
  let intersection = 0;
  tokensA.forEach((token) => {
    if (tokensB.has(token)) intersection += 1;
  });
  // Symmetric overlap avoids giving near-perfect scores to "Song" vs
  // "Song unrelated extra words" merely because one title contains the other.
  return 2 * intersection / (tokensA.size + tokensB.size);
}

function identificationTitle(raw) {
  return cleanTitleText(raw).replace(/\s*[([][^)\]]*\b(live|ao vivo|official video|music video|cover|remix|instrumental|acoustic)[^)\]]*[)\]]/gi, '').trim();
}

function resolveQuery(track) {
  // No verbatim shortcut for resultType 'song': Home/queue/playlist/
  // history/cache copies of a song can carry a contaminated artist
  // ("M\u00fasica \u2022 X", the whole subtitle, or "M\u00fasica" alone), and
  // trusting it verbatim poisoned the clip query and the
  // artist-mismatch gate. The central identity cleans the structured
  // artist; the fallback below cleans again.
  const central = getCentralQueryData(track);
  const centralArtist = cleanArtistName(central?.artist);
  if (centralArtist && central?.title) {
    const artist = centralArtist.replace(TOPIC_CHANNEL_PATTERN, '$1').trim();
    return {
      artist: cleanArtistName(artist),
      title: identificationTitle(central.titleClean || central.title),
      rawArtist: cleanArtistName(artist),
      rawTitle: central.title,
    };
  }
  const parsed = parseArtistFromTrack(track);
  const channel = getChannelName(track);
  let rawArtist = cleanArtistName(parsed?.artist)
    || (track?.artist && track.artist !== 'Desconhecido'
      ? cleanArtistName(track.artist) : '');
  rawArtist = rawArtist.match(TOPIC_CHANNEL_PATTERN)?.[1]?.trim() || rawArtist;
  rawArtist = cleanArtistName(rawArtist);
  const rawTitle = String(parsed?.title || track?.title || '').trim();
  const title = identificationTitle(rawTitle) || rawTitle;
  const artist = rawArtist || (channel && !/vevo|official|topic|labels|records|entertainment|company/i.test(channel) ? channel : '');
  return { artist: cleanArtistName(artist), title: String(title).trim(), rawArtist, rawTitle };
}

const VARIANT_TERMS = [
  { key: 'live', pattern: /\b(live|ao\s*vivo|aovivo|in\s*concert|concert|fancam|performance|perfomance)\b/i },
  { key: 'cover', pattern: /\b(cover|covered\s*by|tribute|par[oó]dia)\b/i },
  { key: 'remix', pattern: /\b(remix|rmx|bootleg|mashup|medley|flip)\b/i },
  { key: 'sped', pattern: /\b(sped\s*up|speed\s*up|nightcore|daycore|chipmunk)\b/i },
  { key: 'slowed', pattern: /\b(slowed(\s*\+\s*reverb)?|reverb|8d(\s*audio)?)\b/i },
  { key: 'instrumental', pattern: /\b(instrumental|karaoke|backing\s*track|playback)\b/i },
  { key: 'acoustic', pattern: /\b(acoustic|unplugged|piano\s*version)\b/i },
  { key: 'practice', pattern: /\b(dance\s*practice|behind\s*the\s*scenes|making\s*of|reaction|tutorial|lesson)\b/i },
];

function requestedVariantKeys(text) {
  const keys = new Set();
  const value = String(text || '');
  VARIANT_TERMS.forEach(({ key, pattern }) => {
    if (pattern.test(value)) keys.add(key);
  });
  return keys;
}

/** Variants present in the candidate that the user did NOT ask for. */
function findBlockedVariants(candidateTitle, queryTitle) {
  const allowed = requestedVariantKeys(queryTitle);
  const blocked = [];
  const value = String(candidateTitle || '');
  VARIANT_TERMS.forEach(({ key, pattern }) => {
    if (allowed.has(key)) return;
    if (pattern.test(value)) blocked.push(key);
  });
  return blocked;
}

function titleAlternatives(value) {
  const clean = cleanTitleText(value.replace(CLIP_TITLE, '').replace(/\(\s*\)|\[\s*\]/g, ''));
  return [clean, clean.replace(/\([^)]*\)/g, ' ').trim(), ...[...clean.matchAll(/\(([^)]+)\)/g)].map(match => match[1])].filter(Boolean);
}

// Same acceptance filter as always (no cover/live/variant loosening); the
// detailed form only names WHY a candidate was rejected, for counting.
function evaluateClipDetailed(candidate, { artist, title, durationSec, excludedVideoId }) {
  const videoId = getVideoId(candidate);
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '') || videoId === excludedVideoId) return { rejected: 'invalid-or-excluded-id' };
  const videoType = candidate.videoType || candidate.video_type;
  const rawTitle = candidate.originalTitle || candidate.rawTitle || candidate.title || '';
  const isCatalogAudio = videoType === 'MUSIC_VIDEO_TYPE_ATV' || (candidate.resultType || candidate.result_type) === 'song';
  if (isCatalogAudio || AUDIO_ONLY_TITLE.test(rawTitle) || candidate.is_live ||
      ['is_live', 'is_upcoming', 'was_live'].includes(candidate.live_status)) return { rejected: 'catalog-audio-only-or-live' };
  if (videoType !== 'MUSIC_VIDEO_TYPE_OMV' && !CLIP_TITLE.test(rawTitle)) return { rejected: 'not-a-clip-title' };
  const blockedVariants = findBlockedVariants(rawTitle, title);
  if (blockedVariants.length) return { rejected: `blocked-variant:${blockedVariants[0]}` };

  const publisher = publisherEvidence(candidate, artist);
  let publisherScore = { vevo: 34, official: 32, artist: 30, label: 26 }[publisher.kind];
  // A verified channel whose name is not the artist in Latin script (label
  // imprint, localized artist name) is still official evidence when the
  // title itself declares a clip; the artist-in-title check below still
  // has to pass, so a verified fan/aggregator channel cannot sneak a
  // different artist's song in.
  const verifiedChannel = candidate.channel_is_verified === true ||
    candidate.channelIsVerified === true || candidate.author?.isVerified === true;
  if (!publisherScore && verifiedChannel && (videoType === 'MUSIC_VIDEO_TYPE_OMV' || CLIP_TITLE.test(rawTitle))) {
    publisherScore = 28;
  }
  // YouTube Music's own OMV pairing is official evidence even when the
  // channel is a label imprint we do not know by name; the artist check
  // below (channel/title) still has to pass.
  if (!publisherScore && videoType === 'MUSIC_VIDEO_TYPE_OMV') {
    publisherScore = 28;
  }
  if (!publisherScore) return { rejected: 'publisher' };
  const parsed = parseArtistFromTrack({ ...candidate, title: rawTitle });
  const parsedArtistMatches = sameArtist(parsed?.artist, artist);
  const prefix = `${normalizeName(artist)} `;
  const candidateTitle = parsedArtistMatches ? parsed.title : rawTitle;
  if (!publisher.artistMatches && !parsedArtistMatches && !sameArtist(candidate.artist, artist) &&
      !normalizeName(rawTitle).startsWith(prefix)) return { rejected: 'artist-mismatch' };

  const names = titleAlternatives(candidateTitle).map(name => {
    const normalized = normalizeName(name);
    return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : name;
  });
  let similarity = Math.max(0, ...names.flatMap(name => titleAlternatives(title).map(expected => textSimilarity(name, expected))));
  // Containment: the exact song title inside a longer official title
  // ("Song (Official Video) [4K Remaster]") or the short official title
  // inside a bilingual song title is the same song when the publisher
  // is strong; symmetric similarity alone rejected those clips.
  if (similarity < 0.8 && publisherScore >= 28) {
    const expectedTokens = new Set(normalizeName(title).split(' ').filter(Boolean));
    const contained = names.some((name) => {
      const tokens = new Set(normalizeName(name).split(' ').filter(Boolean));
      if (!tokens.size || !expectedTokens.size) return false;
      const smaller = tokens.size <= expectedTokens.size ? tokens : expectedTokens;
      const larger = smaller === tokens ? expectedTokens : tokens;
      return [...smaller].every(token => larger.has(token));
    });
    if (contained) similarity = Math.max(similarity, 0.85);
  }
  if (similarity < 0.8) return { rejected: 'title-similarity' };
  const duration = parseDurationToSec(candidate.duration);
  const difference = duration && durationSec ? Math.abs(duration - durationSec) : 0;
  // Clips with a long intro/outro or story segment run well past the song;
  // an exact title from a strong publisher is not a different song just
  // for that. Weak matches keep the tight window.
  const durationLimit = similarity >= 0.95 && publisherScore >= 30 ? 180 : 90;
  if (difference > durationLimit) return { rejected: 'duration' };
  const score = Math.round(similarity * 50 + publisherScore + 10 - Math.min(difference / 4, 20));
  const kind = publisher.kind === 'unknown' ? 'official' : publisher.kind;
  return { selection: { candidate, videoId, channel: publisher.channel, kind, score, similarity } };
}

function evaluateClip(candidate, context) {
  return evaluateClipDetailed(candidate, context).selection || null;
}

async function searchClips(context) {
  const title = cleanTitleText(context.title);
  const query = `${context.artist} ${title}`;
  let best = null;
  // Conclusiveness of a negative answer: only a search that
  // actually answered (candidates evaluated, or every attempt
  // succeeding empty) proves there is no official clip. A failed
  // attempt (network/provider/timeout) with no candidate-bearing
  // answer is inconclusive and must never hide the button.
  let answeredWithCandidates = false;
  let anyAttemptFailed = false;
  let anyAttemptSucceeded = false;

  // One attempt: counts returned/accepted/rejected-by-reason for the
  // diagnostics log. Never logs the query, titles or URLs.
  const attempt = async (engine, suffix, maxResults, timeoutMs) => {
    const result = await searchTracks(`${query} ${suffix}`, {
      type: 'video', maxResults, useCache: !context.force,
      ...(engine === 'local' ? { forceLocal: true } : { timeoutMs }),
      operationId: context.operationId,
    });
    const tracks = result.tracks || [];
    const rejected = {};
    let accepted = 0;
    for (const track of tracks) {
      const { selection, rejected: reason } = evaluateClipDetailed(track, context);
      if (selection) {
        accepted += 1;
        if (!best || selection.score > best.score) best = selection;
      } else {
        rejected[reason] = (rejected[reason] || 0) + 1;
      }
    }
    logEvent('IDENTIFICATION', 'Busca de clipe: tentativa', {
      detail: {
        operationId: context.operationId || null,
        engine,
        suffix,
        success: result.success !== false,
        code: result.code || null,
        returned: tracks.length,
        accepted,
        rejected,
      },
    });
    const success = result.success !== false;
    if (success) {
      anyAttemptSucceeded = true;
      if (tracks.length > 0) answeredWithCandidates = true;
    } else {
      anyAttemptFailed = true;
    }
    return { returned: tracks.length, success, code: result.code || null };
  };

  // Local first when the caller allows it and the bridge exists (the
  // foreground player/stream paths): on-device yt-dlp sees regular YouTube
  // directly. One phrasing missing the clip used to end the local search
  // and fall to the slow remote catalog, which is how real clips came back
  // STREAM_VIDEO_NOT_FOUND; try the other phrasings locally first and stop
  // as soon as an exact-title clip is in hand.
  let localReturnedCandidates = false;
  if (context.allowLocalSearch && isLocalYtDlpAvailable()) {
    for (const suffix of ['official music video', 'M/V', '']) {
      const local = await attempt('local', suffix, 25);
      if (local.returned > 0) localReturnedCandidates = true;
      if (best?.similarity >= 0.95) return { selection: best, conclusive: true };
    }
    if (best) return { selection: best, conclusive: true };
    // Local search answered with candidates and every one was
    // rejected by the acceptance filter: the remote (Lavalink)
    // catalog searches the same YouTube and would only re-offer
    // rejected candidates after a slow round trip, so it no longer
    // runs in this case.
    if (localReturnedCandidates) {
      logEvent('IDENTIFICATION', 'Busca de clipe remota pulada: candidatos locais rejeitados', {
        detail: { operationId: context.operationId || null },
      });
      return { selection: best, conclusive: true };
    }
  }
  // Remote is only a last resort for when local search failed or
  // returned nothing (or is unavailable): a single attempt with a
  // short 1500ms budget, and a timeout opens the session circuit
  // breaker so later searches skip it entirely.
  if (remoteClipSearchTimedOut) {
    logEvent('IDENTIFICATION', 'Busca de clipe remota pulada: circuito aberto após timeout', {
      detail: { operationId: context.operationId || null },
    });
    return {
      selection: best,
      conclusive: answeredWithCandidates
        || (anyAttemptSucceeded && !anyAttemptFailed),
    };
  }
  const remote = await attempt('remote', 'official music video', 25, 1500);
  if (remote.code === 'TIMEOUT') remoteClipSearchTimedOut = true;
  return {
    selection: best,
    conclusive: Boolean(best) || answeredWithCandidates
      || (anyAttemptSucceeded && !anyAttemptFailed),
  };
}

/** The chosen track is the audio source, including for already saved items. */
export function getSelectedAudioSource(input) {
  const track = typeof input === 'string' ? { uri: input } : input;
  const uri = track?.uri;
  const videoId = getVideoId(track);
  if (!/^https?:\/\//i.test(uri || '') && !/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) return null;
  const catalog = track.resultType === 'song';
  return {
    uri: /^https?:\/\//i.test(uri || '') ? uri : `https://www.youtube.com/watch?v=${videoId}`,
    videoId,
    title: track.title || '',
    artist: cleanArtistName(track.artist),
    channel: cleanArtistName(track.channel),
    kind: catalog ? 'catalog' : 'selected',
    sourceType: catalog ? 'YouTube Music' : 'Faixa selecionada',
    fallback: false,
  };
}

export async function resolveAudioSource(track) {
  return getSelectedAudioSource(track);
}

function isLikelyOfficialMusicVideo(track, artist) {
  const raw = { ...track, title: track.originalTitle || track.rawTitle || track.title };
  return Boolean(evaluateClip(raw, { artist, title: resolveQuery(track).title, durationSec: parseDurationToSec(track.duration) }));
}

/**
 * Resolve the official MUSIC VIDEO for a track by searching regular YouTube.
 * Never reuse the YouTube Music result (Topic channel = static video).
 *
 * @param {object} track - Track playing (even if it is the Topic version)
 * @param {object} options - { force: boolean }
 */

/**
 * The official counterpart clip the queue slot already carries, as a
 * resolved video source. This is the same pair the YouTube Music
 * Song/Video toggle switches to: no search, no title matching. It
 * only exists when the server sent it (typically with the web
 * session); without it the search below runs exactly as before, so
 * no login and no Premium are ever required to flip.
 */
export function getOfficialCounterpartVideoSource(track) {
  const counterpart = officialClipCounterpart(track);
  if (!counterpart) return null;
  const query = resolveQuery(track);
  return {
    uri: `https://www.youtube.com/watch?v=${counterpart.videoId}`,
    videoId: counterpart.videoId,
    title: query.title,
    artist: query.artist,
    channel: '',
    confidence: 100,
    score: 100,
    kind: 'counterpart',
    sourceType: 'YouTube Music',
    verifiedOrigin: true,
    fallback: false,
    counterpart,
  };
}

export async function resolveVideoSource(track, options = {}) {
  const excludedVideoId = options?.excludedVideoId || null;
  const force = options?.force === true || Boolean(excludedVideoId);
  if (!track || typeof track !== 'object') {
    return { uri: null, videoId: null, fallback: true, fallbackReason: 'no-track', sourceType: 'fallback' };
  }

  const cacheKey = trackCacheKey(track);
  const query = resolveQuery(track);
  // Official counterpart first: the queue slot already knows its
  // clip. An excluded-id retry (the counterpart itself failed) and
  // only that falls through to the regular YouTube search.
  const official = getOfficialCounterpartVideoSource(track);
  if (official && official.videoId !== excludedVideoId) {
    writeCache(videoCache, cacheKey, official);
    logEvent('IDENTIFICATION', 'Videoclipe: counterpart oficial da fila', {
      detail: { kind: 'counterpart', segmentMap: Boolean(official.counterpart.segmentMap) },
    });
    return { ...official, fromCache: false };
  }
  const cached = readCache(videoCache, cacheKey, force, query);
  if (cached) {
    logEvent('CACHE', 'Fonte identificada reutilizada', { detail: { kind: cached.kind } });
    return { ...cached, fromCache: true };
  }
  const flightKey = cacheKey ? `${cacheKey}:${normalizeName(query.artist)}:${normalizeName(query.title)}:${options?.allowLocalSearch === true}` : null;
  if (!force && flightKey && videoInFlight.has(flightKey)) return videoInFlight.get(flightKey);
  if (!query.artist || !query.title) {
    return {
      uri: null,
      videoId: null,
      fallback: true,
      fallbackReason: 'missing-artist-title',
      sourceType: 'fallback',
    };
  }

  const originalVideoId = getVideoId(track) || null;

  // The track ALREADY is an official music video from regular YouTube: reusing
  // it preserves the position and avoids an extra extraction. Topic tracks
  // never get here (they would be the static audio video).
  if (!force && isLikelyOfficialMusicVideo(track, query.artist)) {
    const direct = {
      uri: track.uri || (originalVideoId ? `https://www.youtube.com/watch?v=${originalVideoId}` : null),
      videoId: originalVideoId,
      title: query.title,
      artist: query.artist,
      channel: getChannelName(track) || '',
      confidence: 100,
      score: 100,
      kind: 'official',
      sourceType: 'YouTube',
      verifiedOrigin: true,
      fallback: false,
    };
    writeCache(videoCache, cacheKey, direct);
    logEvent('IDENTIFICATION', `Videoclipe oficial confirmado na origem: ${query.artist} — ${query.title}`, {
      detail: { videoId: originalVideoId },
    });
    return { ...direct, fromCache: false };
  }

  const run = (async () => {
    const operation = startOperation(
      'IDENTIFICATION',
      `Buscando videoclipe oficial: ${query.artist} — ${query.title}`
    );

    try {
      const { selection, conclusive } = await searchClips({
        artist: query.artist,
        title: query.title,
        durationSec: parseDurationToSec(track.duration),
        force,
        excludedVideoId,
        allowLocalSearch: options?.allowLocalSearch === true,
        operationId: operation.id,
      });

      if (selection?.uri || selection?.videoId) {
        const success = {
          uri: selection.candidate.uri || `https://www.youtube.com/watch?v=${selection.videoId}`,
          videoId: selection.videoId,
          title: query.title,
          artist: query.artist,
          channel: selection.channel,
          kind: selection.kind,
          score: selection.score,
          confidence: Math.min(100, selection.score),
          sourceType: 'YouTube',
          fallback: false,
        };
        writeCache(videoCache, cacheKey, success);
        operation.success(`Videoclipe: ${success.kind} (${success.videoId})`, {
          kind: success.kind,
          score: success.score,
        });
        return success;
      }

      const fallback = {
        uri: null,
        videoId: null,
        title: query.title,
        artist: query.artist,
        channel: getChannelName(track) || '',
        confidence: 0,
        sourceType: 'fallback',
        kind: 'fallback',
        fallback: true,
        // Inconclusive (network/provider failure): not proof of
        // absence, never cached as negative, button stays.
        fallbackReason: conclusive
          ? 'no-official-video' : 'video-search-error',
      };
      if (conclusive && cacheKey) {
        videoUnavailable.set(cacheKey, Date.now());
      }
      operation.warn(conclusive
        ? 'Nenhum videoclipe oficial encontrado'
        : 'Busca de videoclipe inconclusiva (falha de rede/provedor)');
      return fallback;
    } catch (error) {
      operation.fail('Falha ao buscar videoclipe', { erro: error?.message || 'exceção' });
      return {
        uri: null,
        videoId: null,
        title: query.title,
        artist: query.artist,
        channel: getChannelName(track) || '',
        confidence: 0,
        sourceType: 'fallback',
        kind: 'fallback',
        fallback: true,
        fallbackReason: 'video-search-error',
      };
    }
  })();

  if (flightKey) videoInFlight.set(flightKey, run);
  try {
    const result = await run;
    return { ...result, fromCache: false };
  } finally {
    if (flightKey && videoInFlight.get(flightKey) === run) videoInFlight.delete(flightKey);
  }
}

export function invalidateAudioSourceCache(track) {
  const key = trackCacheKey(track);
  if (!key) return false;
  videoUnavailable.delete(key);
  return videoCache.delete(key);
}

export function clearAudioSourceCache() {
  videoCache.clear();
  videoInFlight.clear();
  videoUnavailable.clear();
}

export function hasKnownNoOfficialVideo(track) {
  if (getOfficialCounterpartVideoSource(track)) return false;
  const key = trackCacheKey(track);
  if (!key || !videoUnavailable.has(key)) return false;
  if (Date.now() - videoUnavailable.get(key) >= NEGATIVE_TTL_MS) {
    videoUnavailable.delete(key);
    return false;
  }
  return true;
}

/**
 * Background availability probe for the CURRENT track: resolves
 * only the clip's identity (counterpart/cache/search) -- never
 * extracts, downloads or remuxes -- so the flip button can hide
 * before the click when a conclusive search finds no official
 * clip. Returns 'available' | 'unavailable' | 'unknown'; an
 * inconclusive search stays 'unknown' and may retry on re-entry.
 */
export async function probeClipAvailability(track) {
  if (!track || typeof track !== 'object') return 'unknown';
  if (getOfficialCounterpartVideoSource(track)) return 'available';
  if (hasKnownNoOfficialVideo(track)) return 'unavailable';
  if (getCachedVideoSource(track)) return 'available';
  const resolved = await resolveVideoSource(
    track, { allowLocalSearch: true }).catch(() => null);
  if (resolved?.uri && !resolved.fallback) return 'available';
  if (resolved?.fallbackReason === 'no-official-video') {
    return 'unavailable';
  }
  return 'unknown';
}

export const getCachedAudioSource = getSelectedAudioSource;

export function getCachedVideoSource(track) {
  const official = getOfficialCounterpartVideoSource(track);
  if (official) return official;
  const key = trackCacheKey(track);
  return key ? readCache(videoCache, key, false, resolveQuery(track)) : null;
}

export default { resolveAudioSource, resolveVideoSource, probeClipAvailability, getCachedAudioSource, getCachedVideoSource, invalidateAudioSourceCache, clearAudioSourceCache };
