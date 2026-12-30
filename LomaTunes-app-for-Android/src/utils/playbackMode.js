/**
 * Playback mode identity: which version of a track the user
 * actually selected, and the sticky audio/video intent of the
 * queue session.
 *
 * Rules (videoclip audit 2026-12-28, items 1-6/73-92):
 * - A track that IS a videoclip (OMV identity, an explicit Clipes
 *   pick, or a history entry recorded in video mode) opens as
 *   video. Loading its audio counterpart instead silently plays
 *   a different version than the one selected.
 * - The queue session remembers the user's mode intent across
 *   next/previous/queue clicks/natural end and across leaving
 *   and returning to the Player. A track without a known clip
 *   (or a clip that fails) falls back to audio for THAT track
 *   only; the intent is not demoted.
 * - Instrumental is an audio version: while it is on, tracks
 *   present as audio, but the video intent underneath is kept
 *   so turning instrumental off returns to the clip.
 *
 * Pure helpers + one in-memory session intent (the queue
 * session snapshot mirrors it for reattach). No searches, no
 * counterpart invention: clip availability still comes only
 * from the delivered counterpart or the track's own OMV
 * identity.
 */

import { getActiveProfileId } from '../services/profileService';

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

export function trackVideoId(track) {
  const id = String(track?.videoId || track?.id || '');
  return VIDEO_ID_PATTERN.test(id) ? id : '';
}

export function trackMusicVideoType(track) {
  return String(track?.musicVideoType || track?.videoType
    || track?.video_type || '').trim().toUpperCase();
}

/** The track itself is the official music video (OMV slot). */
export function isOfficialClipTrack(track) {
  return trackMusicVideoType(track).endsWith('_OMV');
}

/**
 * The track's own identity is a clip the user can open directly:
 * an OMV slot, an explicit video search pick, or a history entry
 * whose recorded clip is this very video. A history entry whose
 * clip is the counterpart (audio slot played as video) is NOT a
 * direct clip -- it flips through the counterpart pair.
 */
export function isDirectClipTrack(track) {
  if (!track || typeof track !== 'object') return false;
  // Every direct-clip claim needs a valid video id of its own:
  // an OMV type stamp on a track whose id is a playlist/doc id
  // (or missing) is not a clip that can be opened as itself.
  const ownId = trackVideoId(track);
  if (!ownId) return false;
  if (isOfficialClipTrack(track)) return true;
  if (track.resultType === 'video') return true;
  return Boolean(track.clipVideoId === ownId
    && track.playedMediaType === 'video');
}

/** Mode recorded on the track itself (history), if any. */
export function recordedMediaType(track) {
  if (track?.playedMediaType === 'video'
      || track?.playedMediaType === 'audio') {
    return track.playedMediaType;
  }
  if (isDirectClipTrack(track)) return 'video';
  return null;
}

/**
 * Mode a fresh explicit selection opens in: the recorded mode
 * wins, then the track's own clip identity, else audio. The
 * sticky session intent deliberately does NOT hijack a brand
 * new selection from Home/Search/Library -- it governs the
 * queue session the selection starts.
 */
export function initialMediaTypeForTrack(track, explicit) {
  if (explicit === 'video' || explicit === 'audio') return explicit;
  return recordedMediaType(track) || 'audio';
}

/**
 * Mode for a queue advance (next/previous/queue click/natural
 * end): the sticky intent, unless the track itself is a clip
 * (never diverted to its audio counterpart) or instrumental
 * mode is presenting audio versions.
 */
export function preferredQueueMediaType(track, stickyMediaType, {
  instrumental = false,
} = {}) {
  if (instrumental) return 'audio';
  // The sticky intent is the user's explicit mode choice for
  // the queue session: sticky audio is never forced back to
  // video by an OMV slot (its studio-audio counterpart, or its
  // own audio stream, presents instead), and sticky video
  // presents the clip when one is known. The track's own clip
  // identity only decides when no intent was chosen -- an
  // explicit selection of that clip sets the intent itself.
  if (stickyMediaType === 'audio') return 'audio';
  if (stickyMediaType === 'video') return 'video';
  if (isDirectClipTrack(track)) return 'video';
  if (recordedMediaType(track) === 'video') return 'video';
  return 'audio';
}

// ---------------------------------------------------------------------------
// Sticky session intent. In-memory so it survives leaving the
// Player (detached miniplayer session) and returning; the queue
// session snapshot carries the same value for reattach.
// Per profile: the intent belongs to the listening session of
// the profile that chose it. A single global carried one
// profile's video intent into the next profile after a switch
// (whose queue/session were correctly reset); keying by the
// active profile makes a switch land on that profile's own
// intent -- audio unless that profile chose video itself.
// ---------------------------------------------------------------------------
const stickyMediaTypeByProfile = new Map();

function stickyProfileKey() {
  try {
    // typeof guard: pure-logic test harnesses strip imports.
    return typeof getActiveProfileId === 'function'
      ? String(getActiveProfileId() || 'principal') : 'principal';
  } catch (_) {
    return 'principal';
  }
}

export function getStickyMediaType() {
  return stickyMediaTypeByProfile.get(stickyProfileKey()) || 'audio';
}

export function setStickyMediaType(mediaType) {
  if (mediaType === 'video' || mediaType === 'audio') {
    stickyMediaTypeByProfile.set(stickyProfileKey(), mediaType);
  }
  return getStickyMediaType();
}

/**
 * Identity fields a history/most-played entry must keep so the
 * entry reopens the version that actually played: the slot id,
 * the audio and clip video ids of the pair, the counterpart
 * metadata and the mode. Old entries without these fields keep
 * working (every field is optional on read).
 */
export function historyIdentityFields(track, mediaType, clipVideoId) {
  const ownId = trackVideoId(track);
  const counterpart = track?.counterpart
    && typeof track.counterpart === 'object'
    ? track.counterpart : null;
  const counterpartId = counterpart
    && VIDEO_ID_PATTERN.test(String(counterpart.videoId || ''))
    ? String(counterpart.videoId) : '';
  const clipId = VIDEO_ID_PATTERN.test(String(clipVideoId || ''))
    ? String(clipVideoId)
    : (isOfficialClipTrack(track) ? ownId
      : (counterpartId && String(counterpart?.musicVideoType || '')
        .toUpperCase().endsWith('_OMV') ? counterpartId : ''));
  const audioId = isOfficialClipTrack(track) ? counterpartId : ownId;
  return {
    videoId: ownId || track?.videoId || null,
    musicVideoType: trackMusicVideoType(track) || null,
    counterpart: counterpartId ? counterpart : null,
    playedMediaType: mediaType === 'video' ? 'video' : 'audio',
    clipVideoId: clipId || null,
    audioVideoId: audioId || null,
  };
}

/**
 * Track copy for "Salvar na playlist" from the Player: the
 * version actually presenting is what the playlist entry must
 * reopen. Saving while the clip plays used to store the bare
 * audio slot (no playedMediaType/clip id), so the entry came
 * back as audio and the clip identity was lost.
 */
export function trackForPlaylistSave(track, mediaType, clipVideoId) {
  if (!track || typeof track !== 'object') return track;
  const mode = mediaType === 'video' ? 'video' : 'audio';
  const identity = historyIdentityFields(track, mode, clipVideoId);
  return {
    ...track,
    playedMediaType: mode,
    clipVideoId: identity.clipVideoId,
    audioVideoId: identity.audioVideoId,
    counterpart: identity.counterpart || track.counterpart || null,
    musicVideoType: identity.musicVideoType
      || track.musicVideoType || null,
  };
}

/**
 * Is this finish event spurious (must not advance the queue)?
 * A finish far from the real end, during a load/switch, or in
 * the first moments after flipping to video at a position that
 * cannot be the end. A SHORT clip that really reaches its end
 * inside that post-flip window is a real finish: the old guard
 * trapped it and the queue never advanced.
 */
export function isSpuriousFinish({
  positionMs = 0,
  durationMs = 0,
  isLoading = false,
  modeSwitching = false,
  pendingVideoLoad = false,
  justFlippedToVideo = false,
} = {}) {
  if (isLoading || modeSwitching || pendingVideoLoad) return true;
  const position = Math.max(0, Number(positionMs) || 0);
  const duration = Math.max(0, Number(durationMs) || 0);
  const atRealEnd = duration > 0 && position >= duration - 500;
  if (atRealEnd) return false;
  if (justFlippedToVideo) return true;
  if (duration > 0 && position < duration - 3000) return true;
  return false;
}

/**
 * Classify a playback status for the shared status handler.
 * - 'error': a real failure to recover from, including the
 *   isLoaded+error shape the old handler swallowed.
 * - 'ignore': another mode's error, or one arriving mid-flip
 *   while the load gate owns recovery.
 * - 'ok': normal sample (including isLoaded+error while
 *   actually playing: stale error field, playback is truth).
 * A status without mediaType is attributed by generation when
 * the caller knows the video load generation; otherwise it is
 * the global audio sample, as before.
 */
export function classifyPlaybackStatus(status, {
  currentMediaType = 'audio',
  modeSwitching = false,
  pendingVideoLoad = false,
  videoLoadGeneration = null,
} = {}) {
  if (!status || typeof status !== 'object') return 'ignore';
  // A diagnostic object alone is NOT an error: the Windows
  // audio engine stamped every status sample with
  // diagnostic {code:'', message:''} (error/errorCode null),
  // and treating that shell as a failure made each
  // loaded-but-not-yet-playing audio sample "kill the clip"
  // and reload the audio -- Davi's 0.4.41 loop, restarting
  // the song every ~0.4s with code:"" in the log. Only a real
  // error string, errorCode, or diagnostic code counts.
  const hasError = Boolean(status.error || status.errorCode
    || (typeof status.diagnostic?.code === 'string'
      && status.diagnostic.code !== ''));
  if (!hasError) return status.isLoaded ? 'ok' : 'ignore';
  if (status.isLoaded && status.isPlaying) return 'ok';
  let statusMediaType = status.mediaType || null;
  if (!statusMediaType && videoLoadGeneration != null
      && status.generation != null
      && status.generation === videoLoadGeneration) {
    statusMediaType = 'video';
  }
  if (modeSwitching || pendingVideoLoad) return 'ignore';
  if (statusMediaType && statusMediaType !== currentMediaType) {
    return 'ignore';
  }
  return 'error';
}

/**
 * Bounded buffering overlay: the opaque cover/spinner may hide
 * the surface only while it is honest.
 * - Before the first frame: shown (the load gate's first-frame
 *   watchdog bounds this stage and falls back to audio).
 * - After the first frame: a short grace period, then shown
 *   only while buffering WITHOUT position progress, and never
 *   longer than maxBufferingMs continuously -- a stuck
 *   isBuffering flag must not hide a playing clip forever.
 * Feed every status sample; `visible` is the overlay decision.
 */
export function createBufferingOverlayTracker({
  graceMs = 1000,
  maxBufferingMs = 8000,
} = {}) {
  let firstFrameReady = false;
  let bufferingSince = null;
  let bufferingStartPosition = 0;
  let lastPosition = 0;
  return {
    reset() {
      firstFrameReady = false;
      bufferingSince = null;
      bufferingStartPosition = 0;
      lastPosition = 0;
    },
    note({ firstFrame = false, isBuffering = false,
      positionMs = 0, nowMs = 0 } = {}) {
      if (firstFrame) firstFrameReady = true;
      const position = Math.max(0, Number(positionMs) || 0);
      const now = Number(nowMs) || 0;
      if (!firstFrameReady) {
        lastPosition = position;
        return { visible: true, reason: 'first-frame', retryAfterMs: null };
      }
      if (!isBuffering) {
        bufferingSince = null;
        lastPosition = position;
        return { visible: false, reason: 'playing', retryAfterMs: null };
      }
      if (bufferingSince === null) {
        bufferingSince = now;
        bufferingStartPosition = position;
      }
      const progressed = position > bufferingStartPosition + 250
        || position > lastPosition + 250;
      lastPosition = position;
      if (progressed) {
        // Media is advancing behind the flag: not buffering in
        // any sense the user should be shielded from.
        bufferingSince = now;
        bufferingStartPosition = position;
        return { visible: false, reason: 'progressing', retryAfterMs: null };
      }
      const elapsed = now - bufferingSince;
      // retryAfterMs: when the caller must re-note even if no
      // further status sample arrives -- a stalled player may
      // stop sampling exactly while buffering, and without a
      // timer the overlay either never appears after the grace
      // or stays opaque past its bound forever.
      if (elapsed < graceMs) {
        return { visible: false, reason: 'grace',
          retryAfterMs: Math.max(1, graceMs - elapsed) };
      }
      if (elapsed > maxBufferingMs) {
        return { visible: false, reason: 'bounded', retryAfterMs: null };
      }
      return { visible: true, reason: 'buffering',
        retryAfterMs: Math.max(1, maxBufferingMs - elapsed + 1) };
    },
    get firstFrameReady() { return firstFrameReady; },
  };
}

/**
 * Position a failed clip load falls back to in audio.
 * Only a same-track flip (pending mode-switch seek, or the
 * engine still holding THIS track) keeps the sounding
 * position. A queue advance / fresh selection whose clip
 * extraction fails starts the audio at 0 -- reusing
 * positionRef there dropped the NEXT song at the previous
 * song's timestamp (Davi 2026-12-28: next clip, same 403,
 * same part of the song).
 */
export function videoFallbackPositionMs({
  pendingSeekPositionMs = null,
  autoplay = false,
  sameEngineTrack = false,
  currentPositionMs = 0,
} = {}) {
  if (Number.isFinite(pendingSeekPositionMs)
      && pendingSeekPositionMs >= 0) {
    return pendingSeekPositionMs;
  }
  if (autoplay || !sameEngineTrack) return 0;
  return Math.max(0, Number(currentPositionMs) || 0);
}

/** Video id of the studio-audio version of a track, if known. */
export function audioIdentityVideoId(track) {
  const counterpart = track?.counterpart;
  const counterpartId = counterpart
    && VIDEO_ID_PATTERN.test(String(counterpart.videoId || ''))
    ? String(counterpart.videoId) : '';
  const counterpartType = String(counterpart?.musicVideoType || '')
    .toUpperCase();
  // Direct clip (OMV slot or explicit Clipes pick) with a known
  // studio-audio counterpart: that counterpart is the audio
  // version even without an _OMV stamp on the track itself.
  if (counterpartId && isDirectClipTrack(track)
      && counterpartId !== trackVideoId(track)
      && !counterpartType.endsWith('_OMV')) {
    return counterpartId;
  }
  if (VIDEO_ID_PATTERN.test(String(track?.audioVideoId || ''))
      && isDirectClipTrack(track)
      && track.audioVideoId !== trackVideoId(track)) {
    return track.audioVideoId;
  }
  return historyIdentityFields(track, 'audio', null).audioVideoId;
}

/**
 * Ownership of the Player loading state across load generations.
 *
 * A clip failure recurses inside one chain (1080p -> 720p ->
 * studio-audio fallback), each recursion claiming a fresh
 * generation. The old rule cleared loading only in the finally
 * of the generation still current at settle time, so any
 * generation bump without a load behind it -- a stale-chain
 * recursion claiming a generation and returning superseded --
 * left "Preparando URL do áudio…" on screen over audio already
 * playing, until leaving and re-entering the Player remounted
 * the state (Davi, 0.4.73Testing).
 *
 * The tracker registers every load actually in flight. Loading
 * may clear when the settling load is the current generation
 * (the normal case, including the fallback recursion) or when
 * no load remains in flight at all (every chain unwound, so
 * nothing is legitimately loading anymore). A load superseded
 * by a real newer load never clears the newer load's loading:
 * that load is still registered.
 */
export function createLoadLoadingTracker() {
  const inFlight = new Map(); // generation -> chainId
  return {
    begin(generation, chainId) {
      inFlight.set(generation, chainId);
    },
    settle(generation, currentGeneration) {
      inFlight.delete(generation);
      return generation === currentGeneration || inFlight.size === 0;
    },
    inFlightCount() {
      return inFlight.size;
    },
  };
}

/**
 * Loading derived from the real playback state: a status sample
 * proving the current track/mode is loaded (playing or paused)
 * clears a stuck loading flag, but only when no load is in
 * flight -- during a legitimate track change the engine still
 * holds the previous track loaded while the next one extracts,
 * and that loading must stay. Identity is checked whenever the
 * status/engine provides it, so a sample from the other mode or
 * another track never clears this mode's loading.
 */
export function shouldClearLoadingForStatus({
  isLoading = false,
  inFlightCount = 0,
  status = null,
  currentMediaType = null,
  engineTrackUri = null,
  currentTrackUri = null,
} = {}) {
  if (!isLoading || inFlightCount > 0) return false;
  if (!status || status.isLoaded !== true) return false;
  if (status.error || status.errorCode) return false;
  if (status.mediaType != null && currentMediaType != null
      && status.mediaType !== currentMediaType) return false;
  if (engineTrackUri && currentTrackUri
      && engineTrackUri !== currentTrackUri) return false;
  return true;
}

/**
 * "Preparando URL do áudio…" visibility (Davi, 2026-12-29): with
 * Crossfade OFF, a queue advance (natural end or manual next) is
 * preloaded in the background and swaps directly -- no preparing
 * screen. The text remains for a manual open with nothing ready
 * and for real errors. Crossfade ON is frozen and unchanged: its
 * promotion never shows the text because the URL is prefetched.
 */
export function shouldShowPreparingUrl({
  isLoading = false,
  prefetchedReady = false,
  queueAdvance = false,
  transitionMode = null,
  mediaType = 'audio',
} = {}) {
  if (!isLoading || prefetchedReady) return false;
  if (queueAdvance && transitionMode === 'off' && mediaType === 'audio') {
    return false;
  }
  return true;
}
