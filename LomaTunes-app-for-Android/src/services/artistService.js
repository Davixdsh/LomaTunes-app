/**
 * ArtistService - LomaTunes Mobile
 *
 * Automatic identification of a song's artist, regardless of the
 * channel that published the video on YouTube (record label, distributor,
 * official channel or third-party channel).
 *
 * Flow:
 *  1. Local synchronous title parse (ARTIST - SONG, ARTIST | SONG,
 *     "ARTIST 'Song' Official MV", feat./ft., etc.) for a quick guess.
 *  2. Background query to the public MusicBrainz API to confirm.
 *  3. A confirmed result updates the UI (via events) and the cache.
 *  4. If the API is unavailable, the persisted cache serves as fallback.
 *
 * The service never invents an artist: without enough evidence the artist
 * stays null/unknown with verified=false.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

// Old parser results could contain truncated quoted titles or lose Hangul.
// Invalidate only inferred identities; explicit approvals use their own store.
const STORAGE_KEY = '@loma_artist_identification_v2';
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days as offline fallback
const MUSICBRAINZ_API = 'https://musicbrainz.org/ws/2';
const REQUEST_TIMEOUT_MS = 9000;

// Typical marks of channels that are NOT the artist (label/company/etc.).
const CHANNEL_ORGANIZATION_HINTS = /(labels?|records?|entertainment|company|distribut|network|productions?|studios?|corp|inc|tv|vevo|media|official)\b/i;

// Common markers in YouTube titles that are not part of the
// song name.
const TITLE_ARTIFACTS = [
  'videoclipe oficial',
  'clipe oficial',
  'vídeo oficial',
  'video oficial',
  'áudio oficial',
  'audio oficial',
  'official music video',
  'official mv',
  'music video',
  'official video',
  'official audio',
  'lyric video',
  'lyrics video',
  'official lyric video',
  'audio only',
  'official 4k',
  '4k remaster',
  'hd video',
  'official hd',
];

const listeners = new Set();

// In-memory cache (key -> result). Persisted asynchronously.
let memoryCache = null;
let loadPromise = null;

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/** Extract the video ID (YouTube) from a track object or URL. */
export function getVideoId(trackOrUrl) {
  if (!trackOrUrl) return null;
  if (typeof trackOrUrl === 'string') {
    const match = String(trackOrUrl).match(/[?&]v=([A-Za-z0-9_-]{6,})/);
    return match ? match[1] : null;
  }
  const track = trackOrUrl;
  const rawId = track.id || track.videoId || track.video_id;
  if (rawId && typeof rawId === 'string' && /^[A-Za-z0-9_-]{6,}$/.test(rawId)) {
    // Lavalink IDs (encoded) may contain characters outside the YouTube
    // pattern; in that case the URL is the most reliable source.
    if (/^[A-Za-z0-9_-]{11}$/.test(rawId)) return rawId;
  }
  if (track.uri) {
    const fromUri = getVideoId(track.uri);
    if (fromUri) return fromUri;
  }
  return (rawId && typeof rawId === 'string') ? rawId : null;
}

/** Return a stable key for caching a track's identification. */
export function getTrackKey(track) {
  if (!track) return null;
  const videoId = getVideoId(track);
  if (videoId) return `vid:${videoId}`;
  if (track.uri) return `uri:${track.uri}`;
  return `id:${String(track.id || '')}:${String(track.title || '')}`;
}

export function getChannelName(track) {
  if (!track) return '';
  for (const value of [track.channel, track.channelTitle, track.uploader, track.author, track.artist]) {
    const name = typeof value === 'string' ? value : value?.name || value?.title || value?.text;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return '';
}

/** Compare names ignoring accents/case/punctuation. */
export function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Remove common video markers (MV, Official, etc.) from a text. */
export function cleanTitleText(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  // Remove "[...]" and "(...)" attachments that are only markers.
  text = text
    .replace(/\[(official\s*)?(music\s*video|mv|lyric\s*video|audio|video)\]/gi, '')
    .replace(/\((official\s*)?(music\s*video|mv|lyric\s*video|audio|video)\)/gi, '');
  TITLE_ARTIFACTS.forEach((artifact) => {
    text = text.replace(new RegExp(`\\s*${artifact.replace(/\s+/g, '\\s*')}\\s*`, 'gi'), ' ');
  });
  text = text
    .replace(/\b(m\/v|mv|4k|hd)\b/gi, ' ')
    .replace(/[|·•]\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  return text.replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, '').trim();
}

function looksLikeOrganization(name) {
  const value = normalizeName(name);
  if (!value) return false;
  // An organization usually has too short a name to be a real artist?
  // Here we only use the known label/corporate channel markers.
  if (CHANNEL_ORGANIZATION_HINTS.test(String(name || ''))) return true;
  return /^(vevo|official|topic|label)/i.test(String(name || '').trim());
}

function splitFeaturing(segment) {
  const parts = segment.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i);
  return parts
    .map((part) => part.replace(/^\(|\)$/g, '').trim())
    .filter(Boolean);
}

/**
 * Local synchronous parse of the video title.
 *
 * Recognizes:
 *  - ARTIST - SONG / ARTIST – SONG / ARTIST | SONG
 *  - SONG - ARTIST (when the suffix matches the channel)
 *  - ARTIST feat./ft. ARTIST - SONG
 *  - ARTIST (nickname) 'Song' Official MV
 *
 * Returns a partial result (verified=false) used for immediate display
 * and as a starting point for the external query.
 */
export function parseArtistFromTrack(track) {
  const channel = getChannelName(track);
  const rawTitle = String(track.title || '').replace(/^\s*\[(?:mv|m\/v|official\s*(?:video|mv)|clipe\s*oficial)\]\s*/i, '').trim();
  const noResult = {
    artist: null,
    artists: [],
    title: rawTitle,
    confidence: 20,
    verified: false,
    source: 'title-parse',
  };
  if (!rawTitle) return noResult;

  const quoted = rawTitle.match(/^\s*(.+?)\s*["“]([^"”]+)["”]/)
    || rawTitle.match(/^\s*(.+?)\s*[「『]([^」』]+)[」』]/)
    || rawTitle.match(/^\s*(.+?)\s+'(.+)'/);
  const sepMatch = rawTitle.match(/^\s*(.+?)\s*(?:-\s|–\s|—\s|_\s|\|\s?)\s*(.+?)\s*$/);

  const build = (artistSegment, titleSegment) => {
    const artists = splitFeaturing(artistSegment);
    const artist = artists.length ? artists.join(' feat. ') : null;
    const title = cleanTitleText(titleSegment) || cleanTitleText(rawTitle);
    if (!artist) {
      return { ...noResult, title: title || rawTitle };
    }
    // Name with a nickname in parentheses, e.g.: "ILLIT (아일릿)" -> "ILLIT".
    const mainArtist = artist.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    const artistList = artists.map((item) => item.replace(/\s*\([^)]*\)\s*/g, ' ').trim());
    const artistMain = mainArtist || artistList[0];
    const confidence = titleSegment ? 68 : 55;
    return {
      artist: artistMain,
      artists: artistList,
      title: title || rawTitle,
      confidence,
      verified: false,
      source: 'title-parse',
      channelName: channel,
    };
  };

  // Form "ARTIST (alias) 'SONG' Official MV" — no separator.
  if (quoted) {
    const artistPart = quoted[1].trim();
    // The artist cannot be just the channel (e.g.: "HYBE LABELS 'Magnetic'").
    const candidate = build(artistPart, quoted[2]);
    if (candidate.artist && !looksLikeOrganization(candidate.artist)) {
      return candidate;
    }
  }

  if (sepMatch) {
    const left = sepMatch[1].trim();
    const right = sepMatch[2].trim();
    const leftArtists = splitFeaturing(left);
    const leftIsArtist = leftArtists.length > 0 &&
      !looksLikeOrganization(leftArtists[0] || left);

    if (leftIsArtist) {
      return build(left, right);
    }

    // Inverted form "SONG - ARTIST": the suffix usually matches the
    // channel/uploader when the video is by the artist or the title comes first.
    const rightClean = cleanTitleText(right);
    const rightArtists = splitFeaturing(rightClean);
    if (rightArtists.length && looksLikeOrganization(left)) {
      // E.g.: "New Song (Official Video) - ARTIST Official"
      return build(right, left);
    }
    const leftClean = cleanTitleText(left);
    if (rightArtists.length && channel && normalizeName(rightArtists[0]) === normalizeName(channel)) {
      return build(right, leftClean || left);
    }
    // Fallback: keep the usual artist - song order.
    return build(left, right);
  }

  return noResult;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

async function loadCache() {
  if (memoryCache) return memoryCache;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      memoryCache = raw ? JSON.parse(raw) : {};
    } catch (error) {
      console.warn('[ArtistService] Falha ao ler cache local:', error?.message);
      memoryCache = {};
    }
    return memoryCache;
  })();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persistCache() {
  try {
    if (memoryCache) {
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(memoryCache));
    }
  } catch (error) {
    // The cache must never crash playback.
    console.warn('[ArtistService] Falha ao gravar cache local:', error?.message);
  }
}

export async function getCachedIdentification(track) {
  const key = getTrackKey(track);
  if (!key) return null;
  await loadCache();
  const entry = memoryCache[key];
  if (!entry) return null;
  if (entry.timestamp && Date.now() - entry.timestamp > CACHE_TTL_MS) return null;
  return entry.result || null;
}

async function saveIdentification(track, result) {
  const key = getTrackKey(track);
  if (!key || !result) return;
  await loadCache();
  const previous = memoryCache[key];
  // Confirmed results (MusicBrainz) always replace; partial-only results
  // are only saved when there is nothing better in the cache yet.
  if (previous?.result?.verified && !result.verified) return;
  memoryCache[key] = {
    timestamp: Date.now(),
    result,
  };
  await persistCache();
}

// ---------------------------------------------------------------------------
// MusicBrainz
// ---------------------------------------------------------------------------

async function fetchMusicBrainz(query) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${MUSICBRAINZ_API}/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=10`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          // MusicBrainz requires a User-Agent identifying the app.
          'User-Agent': 'LomaTunes/1.0 (https://github.com/lomatunes)',
        },
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      const error = new Error(`MusicBrainz HTTP ${response.status}`);
      error.code = 'MUSICBRAINZ_HTTP_ERROR';
      error.status = response.status;
      throw error;
    }
    const data = await response.json();
    return {
      success: true,
      recordings: Array.isArray(data.recordings) ? data.recordings : [],
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      error.code = 'MUSICBRAINZ_TIMEOUT';
    }
    return { success: false, error: error?.code || 'MUSICBRAINZ_ERROR' };
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeRecordingTitle(title) {
  return normalizeName(cleanTitleText(title));
}

function recordingArtistNames(recording) {
  const credits = Array.isArray(recording?.['artist-credit']) ? recording['artist-credit'] : [];
  const names = credits
    .map((credit) => (credit?.name || credit?.artist?.name || '').trim())
    .filter(Boolean);
  // Join with " / " for duos like "A & B".
  return {
    joined: names.join(' / '),
    names,
  };
}

function nameMatches(candidate, referenceList) {
  const a = normalizeName(candidate);
  if (!a) return false;
  return referenceList.some((reference) => {
    const b = normalizeName(reference);
    if (!b) return false;
    if (a === b) return true;
    if (a.length >= 5 && (a.includes(b) || b.includes(a))) return true;
    return false;
  });
}

/**
 * Query MusicBrainz trying to confirm the artist.
 * Returns null when there is not enough confidence (never invents).
 */
export async function queryMusicBrainz({ title, artistHint, channelName }) {
  const cleanTitle = cleanTitleText(title);
  const candidates = [
    ...(artistHint ? [artistHint] : []),
    ...(channelName && !looksLikeOrganization(channelName) ? [channelName] : []),
  ].filter(Boolean);

  const titleTerm = cleanTitle ? `recording:"${cleanTitle}"` : '';
  const artistTerm = candidates.length ? `AND artist:"${candidates[0]}"` : '';
  const primaryQuery = [titleTerm, artistTerm].filter(Boolean).join(' ');

  const attempts = [];
  if (primaryQuery) attempts.push(primaryQuery);
  if (cleanTitle) attempts.push(`recording:"${cleanTitle}"`);

  const expectedTitle = normalizeRecordingTitle(cleanTitle);
  const expectedArtists = candidates.map(normalizeName).filter(Boolean);

  for (const query of attempts) {
    const response = await fetchMusicBrainz(query);
    if (!response.success) return { ...response, attempts };
    const recordings = response.recordings || [];
    if (!recordings.length) continue;

    const titleMatches = recordings.filter((recording) => {
      const recordingTitle = normalizeRecordingTitle(recording?.title);
      if (!recordingTitle || !expectedTitle) return false;
      return recordingTitle === expectedTitle ||
        (expectedTitle.length >= 6 &&
          (recordingTitle.includes(expectedTitle) || expectedTitle.includes(recordingTitle)));
    });

    // 1) Title AND artist match -> high confidence.
    if (titleMatches.length) {
      const withArtist = titleMatches.find((recording) => {
        const { joined, names } = recordingArtistNames(recording);
        const refs = expectedArtists.length ? expectedArtists : [normalizeName(recording?.artist)];
        return nameMatches(joined || recording?.artist, candidates) || names.some((name) => nameMatches(name, candidates)) ||
          (refs.length === 1 && nameMatches(names[0] || recording?.artist, [candidates[0] || names[0] || '']));
      });
      const recording = withArtist || titleMatches[0];
      const { names } = recordingArtistNames(recording);
      const artist = (names[0] || recording?.artist || artistHint || null);
      const confidence = withArtist ? 98 : 92;
      return {
        success: true,
        artist,
        artists: names.length ? names : (artist ? [artist] : []),
        title: recording?.title || cleanTitle,
        confidence,
        verified: true,
        source: 'musicbrainz',
        musicbrainzId: recording?.id || null,
        artistConfirmed: !!withArtist,
      };
    }

    // 2) No title match: do not invent.
    continue;
  }

  return { success: true, artist: null, recordings: null, attempts, noMatch: true };
}

// ---------------------------------------------------------------------------
// Main API
// ---------------------------------------------------------------------------

function emitIdentified(enrichedTrack) {
  listeners.forEach((listener) => {
    try {
      listener(enrichedTrack);
    } catch (error) {
      console.warn('[ArtistService] Erro em listener:', error?.message);
    }
  });
}

/**
 * Full identification (local parse + MusicBrainz + fallback cache).
 * Never blocks playback: use in the background.
 */
export async function identifyTrack(track, options = {}) {
  const provisional = parseArtistFromTrack(track);
  const enrichedProvisional = enrichTrack(track, provisional);

  try {
    const mbResult = await queryMusicBrainz({
      title: provisional.title || track.title,
      artistHint: provisional.artist || null,
      channelName: getChannelName(track),
    });

    if (mbResult?.verified && mbResult.artist) {
      const result = {
        artist: mbResult.artist,
        artists: mbResult.artists?.length ? mbResult.artists : [mbResult.artist],
        title: mbResult.title || provisional.title || track.title,
        confidence: mbResult.confidence || 90,
        verified: true,
        source: 'musicbrainz',
        musicbrainzId: mbResult.musicbrainzId || null,
        originalChannel: getChannelName(track) || null,
      };
      await saveIdentification(track, result);
      const merged = enrichTrack(track, result);
      emitIdentified(merged);
      return result;
    }

    // MusicBrainz did not confirm (or there is no data). The cache serves as
    // fallback only when the external query failed/was unavailable.
    if (!mbResult.success && !mbResult.noMatch) {
      const cached = await getCachedIdentification(track);
      if (cached?.verified && cached.artist) {
        const merged = enrichTrack(track, cached);
        emitIdentified(merged);
        return { ...cached, fromCache: true };
      }
    }

    // Nothing confirmed: persist the partial guess as a future fallback (only
    // if there is nothing better already saved).
    await saveIdentification(track, {
      artist: enrichedProvisional.artist,
      artists: enrichedProvisional.artists,
      title: enrichedProvisional.title,
      confidence: enrichedProvisional.confidence,
      verified: false,
      source: 'title-parse',
    });
    return { ...provisional, fromCache: false };
  } catch (error) {
    console.warn('[ArtistService] Identificação em segundo plano falhou:', error?.message);
    const cached = await getCachedIdentification(track).catch(() => null);
    if (cached?.artist) return { ...cached, fromCache: true };
    return { ...provisional, fromCache: false };
  }
}

/**
 * Normalize a track object with the standard identification fields.
 */
export function enrichTrack(track, identification = null) {
  const base = track && typeof track === 'object' ? { ...track } : { title: '' };
  const id = identification && typeof identification === 'object' ? identification : null;
  const hasArtistEvidence = !!(id?.artist);
  const originalArtist = base.artist || base.author || base.uploader || getChannelName(base) || '';
  const provisional = id?.artist ? parseArtistFromTrack(base) : null;

  return {
    ...base,
    originalTitle: base.originalTitle || base.title || '',
    channel: base.channel || base.channelTitle || base.uploader || base.author || originalArtist,
    title: (id?.title && id.title !== base.title) ? id.title : (base.title || ''),
    // Never replace a trusted channel with nothing; only apply an artist with
    // evidence (parse or MusicBrainz).
    artist: hasArtistEvidence ? id.artist : (provisional?.artist || originalArtist || 'Desconhecido'),
    artists: Array.isArray(id?.artists) && id.artists.length
      ? id.artists
      : (Array.isArray(base.artists) ? base.artists : []),
    confidence: typeof id?.confidence === 'number' ? id.confidence : (base.confidence || 0),
    verified: !!id?.verified || !!base.verified,
    artistSource: id?.source || base.artistSource || null,
    musicbrainzId: id?.musicbrainzId || base.musicbrainzId || null,
  };
}

/**
 * Full asynchronous identification used by the Player, without blocking the UI.
 * The callback is called when the result (confirmed or fallback) arrives.
 * Returns an identification cancellation function.
 */
export function startTrackIdentification(track, onUpdate = null) {
  if (!track) return () => {};
  let cancelled = false;

  const run = async () => {
    // Immediate delivery of the local guess (no network) to the UI.
    if (!cancelled) {
      const merged = enrichTrack(track, parseArtistFromTrack(track));
      if (merged.artist && !merged.verified && onUpdate) {
        onUpdate(merged);
      }
    }
    const result = await identifyTrack(track);
    if (cancelled) return;
    if (onUpdate) {
      const merged = enrichTrack(track, result);
      onUpdate(merged);
    }
  };

  // Never let a slow query stall or delay playback.
  run().catch((error) => {
    console.warn('[ArtistService] Falha no startTrackIdentification:', error?.message);
  });

  return () => {
    cancelled = true;
  };
}

/** Register a listener for when an artist is identified/confirmed. */
export function onIdentified(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Immediately return a cached (memory) identification if one exists. */
export function getIdentifiedSnapshot(track) {
  if (!track || !memoryCache) return null;
  const key = getTrackKey(track);
  if (!key) return null;
  const entry = memoryCache[key];
  return entry?.result || null;
}

/** Check whether two objects describe the same video/song. */
export function sameTrack(a, b) {
  if (!a || !b) return false;
  const keyA = getTrackKey(a);
  const keyB = getTrackKey(b);
  if (keyA && keyB && keyA === keyB) return true;
  return false;
}

export default {
  getVideoId,
  getTrackKey,
  getChannelName,
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  enrichTrack,
  identifyTrack,
  startTrackIdentification,
  getCachedIdentification,
  getIdentifiedSnapshot,
  onIdentified,
  sameTrack,
  queryMusicBrainz,
};
