/**
 * Official audio <-> videoclip counterpart metadata from the YouTube
 * Music queue (`next`) response.
 *
 * A queue slot may carry a `counterpart`: the alternate version of the
 * SAME slot (studio audio ATV <-> official music video OMV) plus a
 * `segmentMap` describing which stretches of the two timelines are the
 * same music. The counterpart is slot metadata only -- it is never a
 * queue entry, never changes queue order and never feeds
 * recommendations. It may be absent (no web session, imported
 * playlist, plain search result, or a slot without a pair); every
 * consumer must keep working without it. The app requests the pair
 * logged out too -- the anonymous next request is identical -- but
 * YouTube only delivers counterpart wrappers to authenticated
 * answers (verified 2026-12-23: anonymous panel of 50 items,
 * counterpartCount 0 across request variants), so without a web
 * session there is normally no pair and, per Davi's no-background-
 * search rule, no videoclip button. Nothing in the app gates the
 * request on login; the absence is server-side.
 *
 * Segment shape (milliseconds, primary = the queued track itself):
 *   { primaryStartMs, counterpartStartMs, durationMs }
 */

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const MAX_SEGMENTS = 64;
const MAX_TIME_MS = 24 * 60 * 60 * 1000;

function cleanTimeMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > MAX_TIME_MS) {
    return null;
  }
  return Math.round(number);
}

/**
 * Validate a raw segment list. Returns a sorted, non-overlapping copy
 * or null when anything is malformed: a partial/invalid map is worse
 * than none, because a wrong jump is more confusing than the plain
 * same-position flip. Gaps between segments are legitimate (extra
 * scene in one version); overlaps on either timeline are not.
 */
export function sanitizeSegmentMap(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SEGMENTS) {
    return null;
  }
  const segments = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const primaryStartMs = cleanTimeMs(
      entry.primaryStartMs ?? entry.primaryVideoStartTimeMilliseconds);
    const counterpartStartMs = cleanTimeMs(
      entry.counterpartStartMs
        ?? entry.counterpartVideoStartTimeMilliseconds);
    const durationMs = cleanTimeMs(
      entry.durationMs ?? entry.durationMilliseconds);
    if (primaryStartMs === null || counterpartStartMs === null
        || !durationMs) {
      return null;
    }
    // A segment may not run past the timeline bound on either
    // side: an overflowing end translated flips beyond any real
    // duration and the clamp below could not recover it.
    if (primaryStartMs + durationMs > MAX_TIME_MS
        || counterpartStartMs + durationMs > MAX_TIME_MS) return null;
    segments.push({ primaryStartMs, counterpartStartMs, durationMs });
  }
  segments.sort((a, b) => a.primaryStartMs - b.primaryStartMs);
  for (let i = 1; i < segments.length; i += 1) {
    const previous = segments[i - 1];
    const current = segments[i];
    if (current.primaryStartMs
        < previous.primaryStartMs + previous.durationMs) return null;
    if (current.counterpartStartMs
        < previous.counterpartStartMs + previous.durationMs) return null;
  }
  return segments;
}

/**
 * Validate counterpart metadata attached to a track. `primaryVideoId`
 * guards against a pair pointing at the track itself. The segment map
 * is optional: a counterpart without a usable map still identifies
 * the official clip, only the position translation falls back.
 */
export function sanitizeCounterpart(raw, primaryVideoId = '') {
  if (!raw || typeof raw !== 'object') return null;
  const videoId = String(raw.videoId || '');
  if (!VIDEO_ID_PATTERN.test(videoId) || videoId === primaryVideoId) {
    return null;
  }
  const musicVideoType = String(raw.musicVideoType || raw.videoType || '')
    .trim().toUpperCase();
  const durationMs = cleanTimeMs(
    raw.durationMs ?? (Number(raw.duration) > 0
      ? Number(raw.duration) * 1000 : null));
  return {
    videoId,
    musicVideoType,
    durationMs: durationMs || 0,
    segmentMap: sanitizeSegmentMap(raw.segmentMap),
    // Square studio cover when the pair was found by the
    // authorized studio search: the settled audio presentation
    // shows it instead of the rectangular clip thumbnail.
    artworkUrl: typeof raw.artworkUrl === 'string'
      && /^https?:\/\//i.test(raw.artworkUrl) ? raw.artworkUrl : null,
  };
}

/** Counterpart of a track, validated, or null. */
export function trackCounterpart(track) {
  if (!track || typeof track !== 'object') return null;
  return sanitizeCounterpart(
    track.counterpart, String(track.videoId || track.id || ''));
}

/**
 * The official videoclip counterpart of an audio track, or null.
 * Only an OMV counterpart counts as the clip: an ATV counterpart is
 * the studio audio of a clip slot and must never be opened as video.
 * A counterpart with unknown type is accepted only when the track
 * itself is declared ATV (the pair of a studio-audio slot).
 */
export function officialClipCounterpart(track) {
  const counterpart = trackCounterpart(track);
  if (!counterpart) return null;
  if (counterpart.musicVideoType.endsWith('_OMV')) return counterpart;
  const primaryType = String(
    track?.musicVideoType || track?.videoType || '')
    .trim().toUpperCase();
  if (!counterpart.musicVideoType && primaryType.endsWith('_ATV')) {
    return counterpart;
  }
  return null;
}

/**
 * The official studio-audio counterpart of a videoclip track, or
 * null. Mirror of officialClipCounterpart: only an ATV counterpart
 * counts as the audio; an unknown-type counterpart is accepted only
 * when the track itself is declared OMV (the pair of a clip slot).
 * This is the ONLY way back from a clip to its audio -- Davi's rule
 * (2026-12-20) forbids searching another audio version by
 * title/artist; Músicas/Home/queue tracks already are the ATV.
 */
export function officialAudioCounterpart(track) {
  const counterpart = trackCounterpart(track);
  if (!counterpart) return null;
  if (counterpart.musicVideoType.endsWith('_ATV')) return counterpart;
  const primaryType = String(
    track?.musicVideoType || track?.videoType || '')
    .trim().toUpperCase();
  if (!counterpart.musicVideoType && primaryType.endsWith('_OMV')) {
    return counterpart;
  }
  return null;
}

/**
 * Translate a position between the primary and counterpart timelines.
 *
 * Policy (no invented timestamps, never skips music, never lands past
 * the target end):
 * - inside a segment: exact offset within the segment. The replay
 *   margin stays inside the segment, so flipping just after an extra
 *   scene does not drop back into the scene.
 * - before the first segment (intro): keep the distance to the first
 *   mapped music, clamped at 0. Audio 0 with a 6.4s clip intro lands
 *   at the clip start; flipping back from inside the intro lands at
 *   the audio start.
 * - in a gap between segments (extra scene / section missing from
 *   the other version): clamp to the end of the previous segment on
 *   the target timeline, so the other version resumes from the last
 *   shared music point instead of skipping ahead.
 * - after the last segment (outro): keep the distance past the last
 *   shared music, clamped so the flip cannot finish the track by
 *   itself (at most duration - 1s when the target duration is known).
 *
 * Returns { positionMs, region, segmentIndex } or null without a
 * usable map (caller falls back to the previous behaviour).
 */
export function translateSegmentPosition(positionMs, segmentMap, from, {
  replayMs = 0,
  targetDurationMs = 0,
} = {}) {
  const segments = sanitizeSegmentMap(segmentMap);
  if (!segments || (from !== 'primary' && from !== 'counterpart')) {
    return null;
  }
  const position = Math.min(
    MAX_TIME_MS, Math.max(0, Number(positionMs) || 0));
  const replay = Math.max(0, Number(replayMs) || 0);
  const sourceStart = (segment) => (from === 'primary'
    ? segment.primaryStartMs : segment.counterpartStartMs);
  const targetStart = (segment) => (from === 'primary'
    ? segment.counterpartStartMs : segment.primaryStartMs);

  let result = null;
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (position < sourceStart(first)) {
    result = {
      positionMs: Math.max(
        0, targetStart(first) - (sourceStart(first) - position) - replay),
      region: 'before',
      segmentIndex: 0,
    };
  } else if (position >= sourceStart(last) + last.durationMs) {
    result = {
      positionMs: targetStart(last) + last.durationMs
        + (position - (sourceStart(last) + last.durationMs)) - replay,
      region: 'after',
      segmentIndex: segments.length - 1,
    };
  } else {
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      const start = sourceStart(segment);
      const end = start + segment.durationMs;
      if (position >= start && position < end) {
        result = {
          positionMs: Math.max(
            targetStart(segment),
            targetStart(segment) + (position - start) - replay),
          region: 'inside',
          segmentIndex: i,
        };
        break;
      }
      const next = segments[i + 1];
      if (next && position >= end && position < sourceStart(next)) {
        result = {
          positionMs: Math.max(
            targetStart(segment),
            targetStart(segment) + segment.durationMs - replay),
          region: 'gap',
          segmentIndex: i,
        };
        break;
      }
    }
  }
  if (!result) return null;
  result.positionMs = clampTimelinePositionMs(
    result.positionMs, targetDurationMs, { endMarginMs: 1000 });
  return result;
}

/**
 * Clamp a position inside a known timeline, keeping an end
 * margin so a flip/seek cannot finish the track by itself.
 * Unknown duration only floors at 0; a duration shorter than
 * the margin clamps to the start instead of past the end
 * (the old `duration > 1000` check left short clips unclamped).
 */
export function clampTimelinePositionMs(positionMs, durationMs, {
  endMarginMs = 0,
} = {}) {
  const position = Math.min(
    MAX_TIME_MS, Math.max(0, Number(positionMs) || 0));
  const duration = Number(durationMs) || 0;
  if (!(duration > 0)) return Math.round(position);
  const ceiling = Math.max(
    0, Math.min(duration, MAX_TIME_MS) - Math.max(0, Number(endMarginMs) || 0));
  return Math.round(Math.min(position, ceiling));
}

/** Convenience: translated milliseconds or null. */
export function translateSegmentPositionMs(positionMs, segmentMap, from, options) {
  const translated = translateSegmentPosition(
    positionMs, segmentMap, from, options);
  return translated ? translated.positionMs : null;
}

/**
 * The pair's segmentMap normalized to audio-primary orientation
 * (primary = studio audio timeline, counterpart = clip timeline),
 * whichever side the queue slot delivered. An ATV slot carries the
 * map as-is; an OMV slot (clip primary, ATV counterpart) has its
 * segment starts swapped, so flip/lyrics translation always reads
 * 'primary' as audio and 'counterpart' as clip. Null without an
 * official pair or a usable map.
 */
export function audioClipSegmentMap(track) {
  const clip = officialClipCounterpart(track);
  if (clip) return clip.segmentMap || null;
  const audio = officialAudioCounterpart(track);
  if (!audio?.segmentMap) return null;
  // Re-sanitize after swapping: the swapped list is sorted by
  // the audio timeline, which the original order did not
  // guarantee, and consumers read it as already-validated.
  return sanitizeSegmentMap(audio.segmentMap.map((segment) => ({
    primaryStartMs: segment.counterpartStartMs,
    counterpartStartMs: segment.primaryStartMs,
    durationMs: segment.durationMs,
  })));
}

/**
 * Honest videoclip availability for the flip button (Davi's rule,
 * 2026-12-20): the app never searches a videoclip version in the
 * background -- YouTube Music delivers the official counterpart or
 * there is no clip to flip to.
 * - 'available': official counterpart pair known (ATV slot with OMV
 *   counterpart, or OMV slot with ATV counterpart).
 * - 'unavailable': no counterpart delivered (no session, playlist,
 *   plain search, authoritative absence -- all the same now). The
 *   button is hidden and nothing is searched on click, because
 *   there is no click.
 */
export function clipAvailability(track) {
  if (officialClipCounterpart(track)
      || officialAudioCounterpart(track)) return 'available';
  // An OMV slot without a delivered counterpart is still its
  // own clip: the identity itself suffices, no pair needed.
  const primaryType = String(
    track?.musicVideoType || track?.videoType || '')
    .trim().toUpperCase();
  if (primaryType.endsWith('_OMV')
      && VIDEO_ID_PATTERN.test(String(track?.videoId || track?.id || ''))) {
    return 'available';
  }
  return 'unavailable';
}

/**
 * Back-to-audio always shows in video mode (the audio is the ATV
 * counterpart when one exists, otherwise the clip's own audio --
 * never a searched version). To-clip shows only with a known
 * official counterpart pair.
 */
export function showMediaToggle(track, mediaType) {
  if (mediaType === 'video') return true;
  return clipAvailability(track) === 'available';
}
