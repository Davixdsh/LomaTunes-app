/**
 * Audio/video source identity -- Davi's rule (2026-12-20): the app
 * NEVER searches another version of a track in the background, in
 * either direction.
 *
 * - Audio: a Músicas/Home/Familiar-queue/playlist track already IS
 *   the YouTube Music studio audio (ATV), so playback, prefetch and
 *   download use its own videoId. The only alternate audio identity
 *   is the official ATV counterpart YouTube Music delivered for a
 *   videoclip (OMV) slot; without it, a clip plays/downloads its own
 *   audio stream. No title/artist audio-version search, ever.
 * - Videoclip: only the official OMV counterpart delivered with the
 *   queue slot (`next`/seed), with its segmentMap. Without a
 *   delivered counterpart there is no clip to flip to and nothing
 *   is searched -- the flip button simply does not appear.
 *
 * Extracting the stream of an already-known videoId is not a
 * version search and stays in streamService/mediaService. The
 * explicit Clipes area of the Search screen is the user's own
 * search on regular YouTube and is untouched by this rule.
 *
 * Old searched-pair caches are gone with the search: nothing here
 * can resurrect a pair YouTube did not deliver.
 */

import { getVideoId, cleanArtistName, resolveQueryIdentity } from './artistService';
import { logEvent } from './diagnosticsService';
import {
  officialClipCounterpart,
  officialAudioCounterpart,
  audioClipSegmentMap,
} from '../utils/counterpartSync';
import { isDirectClipTrack } from '../utils/playbackMode';

const validId = (value) => /^[A-Za-z0-9_-]{11}$/.test(value || '');
const watchUri = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;
// Display artist only (never a search query): structured artist
// cleaned of category prefixes, identity fallback when the field
// arrived contaminated ("Música" alone).
const displayArtist = (track) => cleanArtistName(track?.artist)
  || cleanArtistName(resolveQueryIdentity(track)?.artist);

/**
 * The audio source of a track: its own videoId, except a videoclip
 * slot with an official ATV counterpart, whose studio audio is that
 * counterpart. Synchronous and local -- zero searches.
 */
export function getSelectedAudioSource(input) {
  const track = typeof input === 'string' ? { uri: input } : input;
  if (!track || typeof track !== 'object') return null;
  const audioCounterpart = officialAudioCounterpart(track);
  if (audioCounterpart) {
    return {
      uri: watchUri(audioCounterpart.videoId),
      videoId: audioCounterpart.videoId,
      title: track.title || '',
      artist: displayArtist(track),
      channel: '',
      kind: 'counterpart',
      sourceType: 'YouTube Music',
      verifiedOrigin: true,
      fallback: false,
      counterpart: audioCounterpart,
      segmentMap: audioClipSegmentMap(track),
    };
  }
  const uri = track.uri;
  const videoId = getVideoId(track);
  if (!/^https?:\/\//i.test(uri || '') && !validId(videoId)) return null;
  const catalog = track.resultType === 'song';
  return {
    uri: /^https?:\/\//i.test(uri || '') ? uri : watchUri(videoId),
    videoId,
    title: track.title || '',
    artist: displayArtist(track),
    channel: cleanArtistName(track.channel),
    kind: catalog ? 'catalog' : 'selected',
    sourceType: catalog ? 'YouTube Music' : 'Faixa selecionada',
    fallback: false,
  };
}

export async function resolveAudioSource(track) {
  return getSelectedAudioSource(track);
}

/**
 * The official videoclip of a track, only when YouTube Music
 * delivered the counterpart pair with the slot: an ATV slot flips
 * to its OMV counterpart; an OMV slot's clip is the track itself
 * (its counterpart is the ATV audio). No counterpart, no clip --
 * and no search. `segmentMap` is normalized to audio-primary
 * orientation for flip/lyrics translation.
 */
export function getOfficialCounterpartVideoSource(track) {
  if (!track || typeof track !== 'object') return null;
  const clip = officialClipCounterpart(track);
  if (clip) {
    return {
      uri: watchUri(clip.videoId),
      videoId: clip.videoId,
      title: track.title || '',
      artist: displayArtist(track),
      channel: '',
      confidence: 100,
      score: 100,
      kind: 'counterpart',
      sourceType: 'YouTube Music',
      verifiedOrigin: true,
      fallback: false,
      counterpart: clip,
      segmentMap: clip.segmentMap || null,
    };
  }
  const audio = officialAudioCounterpart(track);
  const ownId = getVideoId(track);
  if (!audio && validId(ownId) && isDirectClipTrack(track)) {
    // OMV/clip identity without a delivered counterpart: the
    // track itself is the clip. Requiring a pair here made a
    // selected videoclip unresolvable as itself and the load
    // diverted to the audio version.
    return {
      uri: watchUri(ownId),
      videoId: ownId,
      title: track.title || '',
      artist: displayArtist(track),
      channel: cleanArtistName(track.channel),
      confidence: 100,
      score: 100,
      kind: 'direct-clip',
      sourceType: 'Videoclipe selecionado',
      verifiedOrigin: true,
      fallback: false,
      counterpart: null,
      segmentMap: null,
    };
  }
  if (audio && validId(ownId)) {
    return {
      uri: watchUri(ownId),
      videoId: ownId,
      title: track.title || '',
      artist: displayArtist(track),
      channel: cleanArtistName(track.channel),
      confidence: 100,
      score: 100,
      kind: 'counterpart',
      sourceType: 'YouTube Music',
      verifiedOrigin: true,
      fallback: false,
      counterpart: audio,
      segmentMap: audioClipSegmentMap(track),
    };
  }
  return null;
}

/**
 * Resolve the videoclip identity for flip/prefetch/stream: the
 * official counterpart or an honest no-counterpart fallback.
 * `excludedVideoId` (the counterpart itself failed extraction)
 * never triggers a search for another clip.
 */
export async function resolveVideoSource(track, options = {}) {
  const official = getOfficialCounterpartVideoSource(track);
  if (official && official.videoId !== options?.excludedVideoId) {
    logEvent('IDENTIFICATION', 'Videoclipe: counterpart oficial da fila', {
      detail: {
        kind: 'counterpart',
        segmentMap: Boolean(official.segmentMap),
      },
    });
    return { ...official, fromCache: false };
  }
  logEvent('IDENTIFICATION', 'Videoclipe: sem counterpart oficial, sem busca', {
    detail: {
      counterpart: false,
      segmentMap: false,
      excluded: Boolean(official),
    },
  });
  return {
    uri: null,
    videoId: null,
    title: track?.title || '',
    artist: displayArtist(track),
    channel: cleanArtistName(track?.channel),
    confidence: 0,
    sourceType: 'fallback',
    kind: 'fallback',
    fallback: true,
    fallbackReason: 'no-counterpart',
    fromCache: false,
  };
}

export const getCachedAudioSource = getSelectedAudioSource;

/** Known clip identity without resolving: counterpart only. */
export function getCachedVideoSource(track) {
  return getOfficialCounterpartVideoSource(track);
}

/** No delivered counterpart means no clip -- settled, not searched. */
export function hasKnownNoOfficialVideo(track) {
  return !getOfficialCounterpartVideoSource(track);
}

/**
 * Availability of the flip button, answered locally from the
 * delivered counterpart alone. Kept async for existing callers;
 * it performs no search, extraction, download or remux.
 */
export async function probeClipAvailability(track) {
  return getOfficialCounterpartVideoSource(track)
    ? 'available' : 'unavailable';
}

/** Searched-pair caches no longer exist; kept as honest no-ops. */
export function invalidateAudioSourceCache() {
  return false;
}

export function clearAudioSourceCache() {}

export default {
  resolveAudioSource,
  resolveVideoSource,
  probeClipAvailability,
  getCachedAudioSource,
  getCachedVideoSource,
  invalidateAudioSourceCache,
  clearAudioSourceCache,
};
