/**
 * TrackIdentificationService - LomaTunes Mobile
 *
 * Centralized song identification: ONE single query defines artist +
 * title, and the result is shared between audio, video, lyrics,
 * preloading and Player.
 *
 * Flow:
 *  1. Player/prefetch calls identify(track).
 *  2. The service does an immediate local parse (quick guess for the UI).
 *  3. In the background, it queries MusicBrainz to confirm.
 *  4. Confirmed result → stored in cache (memory + AsyncStorage
 *     via artistService).
 *  5. Any consumer (audioSource, lyrics, prefetch) gets the result
 *     with getIdentification(track) — never re-parses the title on its
 *     own.
 *
 * Main rule:
 *  - Artist + title come from ONE identification.
 *  - Audio uses that result + "Topic" to search for the audio version.
 *  - Video uses the result to search for the video version.
 *  - Lyrics use the result to search LRCLIB.
 *  - No service should call parseArtistFromTrack() independently.
 */

import {
  identifyTrack,
  parseArtistFromTrack,
  enrichTrack,
  getCachedIdentification,
  getTrackKey,
  cleanTitleText,
  getChannelName,
  getVideoId,
} from './artistService';

// ---------------------------------------------------------------------------
// In-memory cache: trackKey -> { artist, title, confidence, verified, ... }
// ---------------------------------------------------------------------------

const identificationCache = new Map();
const inFlight = new Map(); // trackKey -> Promise
const listeners = new Set();

// In-memory cache TTL (30 min; persistence lives in artistService)
const MEMORY_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isCacheValid(entry) {
  if (!entry) return false;
  return Date.now() - (entry.timestamp || 0) < MEMORY_TTL_MS;
}

function cacheKey(track) {
  return getTrackKey(track) || null;
}

function notifyListeners(track, identification) {
  listeners.forEach((listener) => {
    try {
      listener(track, identification);
    } catch (error) {
      console.warn('[TrackId] Erro em listener:', error?.message);
    }
  });
}

// ---------------------------------------------------------------------------
// Identification
// ---------------------------------------------------------------------------

/**
 * Identify a song (parse + MusicBrainz) and store the result.
 * Deduplicates simultaneous calls for the same track.
 *
 * Returns the identification result (never throws).
 * The result is the SAME object used by audio, video and lyrics.
 */
export async function identify(track) {
  if (!track) {
    return { artist: null, title: null, confidence: 0, verified: false };
  }

  const key = cacheKey(track);
  if (!key) {
    // No stable key: return the immediate local parse.
    const parsed = parseArtistFromTrack(track);
    return {
      artist: parsed.artist,
      artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
      title: parsed.title || track.title || '',
      confidence: parsed.confidence || 20,
      verified: false,
      source: 'title-parse',
    };
  }

  // Valid cache hit?
  const cached = identificationCache.get(key);
  if (cached && isCacheValid(cached)) {
    console.log(`[TrackId] CACHE HIT → ${cached.artist || '?'} - ${cached.title || '?'} (${cached.confidence}%)`);
    return cached.identification;
  }

  // Already in progress? Reuse it.
  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    try {
      // 1) Immediate local parse (quick guess).
      const parsed = parseArtistFromTrack(track);
      const provisional = {
        artist: parsed.artist,
        artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
        title: parsed.title || track.title || '',
        confidence: parsed.confidence || 20,
        verified: false,
        source: 'title-parse',
      };

      // 2) MusicBrainz in the background.
      const result = await identifyTrack(track);
      const identification = {
        artist: result?.artist || provisional.artist,
        artists: result?.artists?.length ? result.artists : provisional.artists,
        title: result?.title || provisional.title,
        confidence: result?.confidence || provisional.confidence,
        verified: !!result?.verified,
        source: result?.source || 'title-parse',
        musicbrainzId: result?.musicbrainzId || null,
      };

      // Store in cache.
      identificationCache.set(key, {
        timestamp: Date.now(),
        identification,
      });

      console.log(`[TrackId] IDENTIFIED → ${identification.artist || '?'} - ${identification.title || '?'} (${identification.confidence}%, verified=${identification.verified})`);
      notifyListeners(track, identification);

      return identification;
    } catch (error) {
      console.warn('[TrackId] Erro na identificação:', error?.message);
      // Fallback: local parse.
      const parsed = parseArtistFromTrack(track);
      return {
        artist: parsed.artist,
        artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
        title: parsed.title || track.title || '',
        confidence: parsed.confidence || 20,
        verified: false,
        source: 'title-parse',
      };
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

/**
 * Return the best identification available for a track.
 * If there is already a cache (memory or artistService), return immediately.
 * Otherwise, return the synchronous local parse (quick guess).
 *
 * Does NOT trigger MusicBrainz — use identify() for that.
 * This function is synchronous and safe for hot paths.
 */
export function getIdentification(track) {
  if (!track) return null;

  const key = cacheKey(track);
  if (key) {
    // In-memory cache.
    const cached = identificationCache.get(key);
    if (cached && isCacheValid(cached)) {
      return cached.identification;
    }

    // Persisted cache (artistService).
    // No await — returns null if not ready, and the consumer
    // should use the local parse as fallback.
  }

  // Synchronous local parse (quick guess).
  const parsed = parseArtistFromTrack(track);
  return {
    artist: parsed.artist,
    artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
    title: parsed.title || track.title || '',
    confidence: parsed.confidence || 20,
    verified: false,
    source: 'title-parse',
  };
}

/**
 * Return the cached identification (synchronous, without a new query).
 * Returns null if there is no valid cache.
 */
export function getCached(track) {
  if (!track) return null;
  const key = cacheKey(track);
  if (!key) return null;
  const cached = identificationCache.get(key);
  if (!cached || !isCacheValid(cached)) return null;
  return cached.identification;
}

/**
 * Fetch the persisted identification from artistService (AsyncStorage).
 * Returns a Promise — use it when you need the best identification available
 * and cannot call identify() (e.g. prefetch without blocking).
 */
export async function getPersistentIdentification(track) {
  if (!track) return null;
  try {
    const cached = await getCachedIdentification(track);
    if (cached?.artist) return cached;
  } catch (error) {
    // Silent: the cache never crashes the app.
  }
  return null;
}

/**
 * Enrich a track with the standard identification fields.
 * Uses the central cache; if there is none, does a local parse.
 */
export function enrichWithIdentification(track) {
  if (!track) return track;
  const id = getIdentification(track);
  return enrichTrack(track, id);
}

// ---------------------------------------------------------------------------
// Query normalization (for audio, video, lyrics)
// ---------------------------------------------------------------------------

/**
 * Return the normalized query data from the central identification.
 * Every service should use this function instead of parseArtistFromTrack.
 *
 * @returns {{ artist, title, artistTopic, artistVideo, titleClean, channel, videoId, duration }}
 */
export function getQueryData(track) {
  const id = getIdentification(track);
  const channel = getChannelName(track);
  const videoId = getVideoId(track);
  const duration = track?.duration || 0;

  const artist = id?.artist || '';
  const title = id?.title || track?.title || '';
  const titleClean = cleanTitleText(title) || title;

  // For audio search: "Artist Song "Topic""
  const artistTopic = artist ? `${artist} "${titleClean}" "Topic"` : '';

  // For video search: "Artist Song"
  const artistVideo = artist ? `${artist} ${titleClean}` : titleClean;

  return {
    artist,
    artists: id?.artists || (artist ? [artist] : []),
    title,
    titleClean,
    artistTopic,
    artistVideo,
    confidence: id?.confidence || 0,
    verified: !!id?.verified,
    channel,
    videoId,
    duration,
    identificationSource: id?.source || 'unknown',
  };
}

// ---------------------------------------------------------------------------
// Listeners (the Player can react to confirmed identifications)
// ---------------------------------------------------------------------------

/**
 * Register a listener called when an identification is confirmed.
 * @param {(track, identification) => void} callback
 * @returns {() => void} Cancellation function.
 */
export function onIdentified(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

export function clearCache() {
  identificationCache.clear();
  inFlight.clear();
}

export default {
  identify,
  getIdentification,
  getCached,
  getPersistentIdentification,
  enrichWithIdentification,
  getQueryData,
  onIdentified,
  clearCache,
};
