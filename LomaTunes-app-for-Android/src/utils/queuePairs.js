/**
 * ATV/OMV pair deduplication for audio queues.
 *
 * Artist/Library lists can contain both the studio audio (ATV) and
 * the official videoclip (OMV) of one song. In an audio queue those
 * are ONE slot: keep the ATV, attach the OMV as its counterpart so
 * the flip still opens the clip, and drop the duplicate OMV entry.
 * Explicit video lists (Clipes / artist Vídeos) must not call this:
 * there the OMV entries are exactly what the person chose.
 */
import {
  cleanTitleText, normalizeName, resolveQueryIdentity,
} from '../services/artistService.js';

function trackId(track) {
  return String(track?.videoId || track?.id || '');
}

function trackType(track) {
  return String(track?.musicVideoType || track?.videoType || '')
    .trim().toUpperCase();
}

export function isStudioAudioTrack(track) {
  const id = trackId(track);
  return trackType(track).endsWith('_ATV')
    || (!!id && String(track?.audioVideoId || '') === id);
}

export function isVideoclipTrack(track) {
  const id = trackId(track);
  return trackType(track).endsWith('_OMV')
    || (!!id && String(track?.clipVideoId || '') === id)
    || track?.playedMediaType === 'video';
}

/** Every video id this slot is known by (own + pair ids). */
function slotIds(track) {
  return [
    trackId(track),
    String(track?.audioVideoId || ''),
    String(track?.clipVideoId || ''),
    String(track?.counterpart?.videoId || ''),
  ].filter(Boolean);
}

/**
 * Song identity for pair matching only: structured/query artist +
 * title with video markers removed, so "Dynamite" (ATV) matches
 * "BTS - Dynamite (Official MV)" (OMV). Used solely to recognize an
 * ATV/OMV pair, never to rename anything displayed.
 */
export function queueSongIdentity(track) {
  const identity = resolveQueryIdentity(track || {});
  const artist = normalizeName(identity.artist || track?.artist || '');
  const title = normalizeName(
    cleanTitleText(identity.title || track?.title || ''));
  return artist && title ? `${artist}|${title}` : '';
}

function sameSongPair(a, b) {
  const aIds = slotIds(a);
  const bIds = new Set(slotIds(b));
  if (aIds.some((id) => bIds.has(id))) return true;
  // Title identity only bridges a proven audio/clip pair; two
  // same-title audios (or two clips) are left alone.
  const pair = (isStudioAudioTrack(a) && isVideoclipTrack(b))
    || (isVideoclipTrack(a) && isStudioAudioTrack(b));
  if (!pair) return false;
  const key = queueSongIdentity(a);
  return !!key && key === queueSongIdentity(b);
}

/** ATV slot carrying the OMV as counterpart (flip keeps working). */
function mergePair(audio, clip) {
  const clipId = trackId(clip);
  const merged = { ...audio };
  if (clipId && !merged.counterpart?.videoId) {
    merged.counterpart = {
      videoId: clipId,
      musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
      durationMs: Number(clip.durationMs)
        || (Number(clip.duration) > 0 ? Number(clip.duration) * 1000 : 0),
      segmentMap: clip.counterpart?.segmentMap || null,
    };
  }
  if (clipId && !merged.clipVideoId) merged.clipVideoId = clipId;
  const audioId = trackId(audio);
  if (audioId && !merged.audioVideoId) merged.audioVideoId = audioId;
  return merged;
}

/**
 * An OMV slot with a delivered ATV counterpart becomes the ATV
 * slot (OMV kept as counterpart, segment map re-oriented to
 * audio-primary). Without a counterpart the track is untouched:
 * history identity is never invented or erased.
 */
function audioSlot(track) {
  if (!isVideoclipTrack(track)) return track;
  const counterpart = track.counterpart || {};
  const audioId = String(counterpart.videoId || '');
  const counterpartType = String(
    counterpart.musicVideoType || counterpart.videoType || '')
    .trim().toUpperCase();
  if (!audioId || audioId === trackId(track)
      || (counterpartType && !counterpartType.endsWith('_ATV'))) {
    return track;
  }
  const clipId = trackId(track);
  const segmentMap = Array.isArray(counterpart.segmentMap)
    ? counterpart.segmentMap.map((segment) => ({
      primaryStartMs: segment.counterpartStartMs,
      counterpartStartMs: segment.primaryStartMs,
      durationMs: segment.durationMs,
    }))
    : null;
  return {
    ...track,
    id: audioId,
    videoId: audioId,
    uri: `https://www.youtube.com/watch?v=${audioId}`,
    musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
    videoType: 'MUSIC_VIDEO_TYPE_ATV',
    audioVideoId: audioId,
    clipVideoId: clipId,
    playedMediaType: 'audio',
    duration: Number(counterpart.durationMs) > 0
      ? Math.round(Number(counterpart.durationMs) / 1000)
      : track.duration,
    artworkUrl: counterpart.artworkUrl || track.artworkUrl,
    counterpart: {
      videoId: clipId,
      musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
      durationMs: Number(track.durationMs)
        || (Number(track.duration) > 0 ? Number(track.duration) * 1000 : 0),
      segmentMap,
    },
  };
}

/**
 * Deduplicate ATV/OMV pairs in an audio list/queue.
 * Returns { queue, index } where index tracks the selected entry:
 * selecting the OMV of a pair selects the merged ATV slot (the
 * caller may still open it in video mode through the counterpart).
 * A lone OMV (no ATV twin in the list) is kept untouched, so
 * history entries and explicit picks are never erased.
 */
export function dedupeAudioVideoPairs(tracks, selectedIndex = 0) {
  const list = (tracks || []).filter(Boolean);
  const queue = [];
  const indexByInput = new Map();
  list.forEach((rawTrack, inputIndex) => {
    const track = audioSlot(rawTrack);
    const existingAt = queue.findIndex((entry) => sameSongPair(entry, track));
    if (existingAt < 0) {
      indexByInput.set(inputIndex, queue.length);
      queue.push(track);
      return;
    }
    const existing = queue[existingAt];
    if (isVideoclipTrack(existing) && isStudioAudioTrack(track)) {
      // OMV arrived first: the ATV takes its place (same position),
      // carrying the OMV as counterpart.
      queue[existingAt] = mergePair(track, existing);
    } else if (isStudioAudioTrack(existing) && isVideoclipTrack(track)) {
      queue[existingAt] = mergePair(existing, track);
    }
    // Same-kind duplicates (same id twice) collapse to the first.
    indexByInput.set(inputIndex, existingAt);
  });
  const wanted = Math.min(
    Math.max(0, Number(selectedIndex) || 0), Math.max(0, list.length - 1));
  return { queue, index: indexByInput.get(wanted) ?? 0 };
}
