/**
 * TrackIdentificationService - LomaTunes Mobile
 *
 * Internal query identity for the audio/video flip, lyrics and recording
 * preferences. There is no external identification anymore (the old
 * MusicBrainz query, its caches and the renaming of the displayed
 * title/artist were removed): the displayed track always keeps the
 * original YouTube title/artist.
 *
 * getQueryData() is synchronous and local: it prefers the structured
 * track.artist and only parses the video title when there is no structured
 * artist (see resolveQueryIdentity in artistService). The result is search
 * input only and must never be written back to the displayed track/queue.
 */

import {
  resolveQueryIdentity,
  enrichTrack,
  cleanTitleText,
  getChannelName,
  getVideoId,
} from './artistService';

/**
 * Formerly identified a song over the network and cached the result.
 * Now it only resolves the internal query identity, synchronously and
 * locally; the async shape is kept for existing callers.
 */
export async function identify(track) {
  if (!track) {
    return { artist: null, title: null, confidence: 0, verified: false };
  }
  return resolveQueryIdentity(track);
}

/**
 * The internal query identity for a track (structured artist preferred,
 * title parse only without one). Synchronous, no network, no cache.
 */
export function getIdentification(track) {
  if (!track) return null;
  return resolveQueryIdentity(track);
}

/** The identification cache is gone; there is nothing cached to return. */
export function getCached(_track) {
  return null;
}

/** The persisted identification cache is gone and never read. */
export async function getPersistentIdentification(_track) {
  return null;
}

/**
 * Return the track with its ORIGINAL YouTube title/artist (enrichTrack
 * ignores any identification). Kept for existing callers.
 */
export function enrichWithIdentification(track) {
  if (!track) return track;
  return enrichTrack(track);
}

// ---------------------------------------------------------------------------
// Query normalization (for audio, video, lyrics)
// ---------------------------------------------------------------------------

/**
 * Normalized INTERNAL search data for a track. Synchronous: structured
 * track.artist first, title parse only when there is no structured artist.
 *
 * @returns {{ artist, title, artistTopic, artistVideo, titleClean, channel, videoId, duration }}
 */
export function getQueryData(track) {
  const id = track ? resolveQueryIdentity(track) : null;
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
// Compatible no-ops (identification events/cache were removed)
// ---------------------------------------------------------------------------

/** Formerly fired when an identification was confirmed; now never fires. */
export function onIdentified(_callback) {
  return () => {};
}

/** There is no identification cache left to clear. */
export function clearCache() {}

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
