import { useEffect, useCallback, useRef, useState } from 'react';
import { Platform } from 'react-native';

import {
  playAudio,
  pauseAudio,
  resumeAudio,
  stopAudio,
  seekTo,
  getPlaybackStatus,
  getCurrentTrack,
  rememberPlaybackTrack,
  adoptTransitionTrack,
  getActiveAudioSource,
  getCurrentStreamDiagnostics,
  invalidateStreamCache,
  invalidateActiveStream,
  getStreamUrl,
} from '../../services/mediaService';
import { resolveVideoSource, getSelectedAudioSource, getCachedVideoSource } from '../../services/audioSourceService';
import {
  parseArtistFromTrack,
  enrichTrack,
  sameTrack,
  startTrackIdentification,
} from '../../services/artistService';
import { identify as identifyTrackCentral } from '../../services/trackIdentificationService';
import { getSongPreferences, sourcePairKey } from '../../services/musicPreferencesService';
import { trackIdentityKey } from '../../services/recommendationService';
import { alignedPlaybackPosition } from '../../utils/playbackAlignment';
import { officialClipCounterpart, officialAudioCounterpart, audioClipSegmentMap, translateSegmentPositionMs, clampTimelinePositionMs } from '../../utils/counterpartSync';
import { createFinishGuard, isAtTrackEnd, reanchorPosition } from '../../utils/playbackClock';
import { createPlaybackSource, sameVideoUri } from '../../utils/streamMetadata';
import { createVideoLoadGate } from '../../utils/videoLoadGate';
import {
  isDirectClipTrack,
  trackVideoId,
  preferredQueueMediaType,
  getStickyMediaType,
  setStickyMediaType,
  isSpuriousFinish,
  classifyPlaybackStatus,
  videoFallbackPositionMs,
  audioIdentityVideoId,
  createLoadLoadingTracker,
  shouldClearLoadingForStatus,
} from '../../utils/playbackMode';
import { logEvent, elapsedSince, monotonicNowMs, redactUrl } from '../../services/diagnosticsService';
import {
  createStreamDiagnostic,
  getHttpStatus,
  isRetryablePlayerLoadError,
  withRetryContext,
  hasDiagnosticEvidence,
} from '../../utils/errors';
import * as YtDlpBridge from '../../native/YtDlpBridge';
import * as cacheMaintenance from '../../services/cacheMaintenanceService';
import { reportPlay } from '../../services/musicService';
import { recordRecommendationSignal, recommendationSongKey } from '../../services/recommendationProfileService';
import { cancelPrefetch, clearPrefetchState, getPrefetchedStream, getPrefetchState, onPrefetchChange } from '../../services/prefetchService';
import { getPlayerSettings, onPlayerSettingsChange } from '../../services/playerSettingsService';
import { createAudioTransitionController, audioTransitionTrackKey, parseTrackDurationMs } from '../../utils/audioTransitionController';
import { reportYouTubeHistory } from '../../services/youtubeHistoryService';
import {
  isInstrumentalMode, setInstrumentalMode, onInstrumentalModeChange,
  prepareInstrumental, getPreparedInstrumental, instrumentalKey,
} from '../../services/instrumentalService';
import { scheduleBackgroundWork, PRIORITY } from '../../services/backgroundWorkScheduler';
import { findStudioAudioForFailedClip } from '../../services/studioFallbackService';
import {
  clipBreakerOpen, tripClipBreaker, rearmClipBreaker,
} from '../../utils/clipSessionBreaker';
import { onYouTubeAccountChange } from '../../services/youtubeAccountService';

const SEEK_MIN_STEP_MS = 5000;
// Automatic recovery ladder for a refused/expired stream URL: attempt 1 as
// extracted, attempt 2 with a freshly extracted URL, attempt 3 forcing the
// alternate extraction client. The user only sees an error if all fail.
const MAX_LOAD_ATTEMPTS = 3;
// Recommendation signal state: mode switches/retries of the same recording
// are not new plays; finishing then hearing it again is a repeat.
let lastSignalledSongKey = null;
let finishedSongKey = null;
let lastKnownDurationMs = 0;
// Controller of an unmounted Player: kept listening while detached
// (miniplayer/outside) so a fade completing there still promotes
// identity; the next Player adopts its live pair (see effect).
let detachedTransitionSession = null;

function isForbiddenPlayerError(error) {
  return getHttpStatus(error) === 403 || /403|Forbidden|InvalidResponseCode/i.test(String(error?.message || error || ''));
}

// A load replaced by a newer generation is not a failure and must not be
// mistaken for one (undefined used to read as a failed flip): callers get
// an explicit superseded result and leave the newer load's state alone.
function supersededResult(chainId) {
  return { success: false, reason: 'superseded', chainId, diagnostic: { code: 'SUPERSEDED' } };
}

// Extraction failures where a fresh local extraction with the
// alternate client/format can plausibly succeed (antibot answering
// one client, a bridge/Python failure, a timeout). Permanent
// failures (unavailable, no format, no clip) skip straight to
// another clip / audio restoration.
const ALTERNATE_VIDEO_CODES = new Set([
  'PYTHON_ERROR', 'INNERTUBE_PROVIDER_BLOCKED', 'INNERTUBE_AUTH_REQUIRED',
  'INNERTUBE_TIMEOUT', 'INNERTUBE_EXTRACTION_ERROR', 'STREAM_TIMEOUT',
  'PLAYER_LOAD_ERROR', 'PLAYER_LOAD_TIMEOUT',
  'PLAYER_FIRST_FRAME_TIMEOUT',
]);

/**
 * Windows clip failures one alternate extraction of the SAME
 * clip (720p, alternate client, caches invalidated) can
 * plausibly fix: an expired/refused signed URL, a decode
 * rejection, a remux/FFmpeg failure, a network failure during
 * extraction, a Windows format/stream refusal, or the MP4
 * codec guard rejecting the delivered format. Permanent
 * answers (no counterpart, unavailable video, cancellation)
 * never retry. Exported for the behavioral tests.
 */
export function isWindowsVideoRecoveryError(diagnostic, error) {
  const codes = [diagnostic?.code, error?.code, error?.errorCode]
    .filter(Boolean).map((code) => String(code));
  const httpStatus = getHttpStatus(diagnostic) || error?.httpStatus || 0;
  if ([403, 410].includes(httpStatus)) return true;
  return codes.some((code) =>
    code.startsWith('FFMPEG_') || code.startsWith('WINDOWS_')
    || code === 'NETWORK_ERROR' || code === 'WEBVIDEO_NETWORK_ERROR'
    || code === 'WEBVIDEO_DECODE_ERROR' || code === 'STREAM_URL_EXPIRED'
    || code === 'STREAM_TIMEOUT' || code === 'STREAM_INCOMPATIBLE_FORMAT'
    || code === 'PLAYER_LOAD_ERROR' || code === 'PLAYER_LOAD_TIMEOUT'
    || code === 'PLAYER_FIRST_FRAME_TIMEOUT');
}

/**
 * Rebuild a prefetched clip stream for createPlaybackSource,
 * preserving every extraction field the codec guard and the
 * quality log key on. Dropping vcodec/acodec/format here made
 * a known video-only or non-AVC prefetch look like unknown
 * metadata and sail past the Windows MP4 guard.
 */
export function buildPrefetchedVideoStream(prefetchedVideo, videoUri) {
  if (!prefetchedVideo?.url
      || !sameVideoUri(prefetchedVideo.mediaUrl, videoUri)) return null;
  const format = prefetchedVideo.format
    && typeof prefetchedVideo.format === 'object'
    ? prefetchedVideo.format : {};
  return {
    success: true,
    url: prefetchedVideo.url,
    headers: prefetchedVideo.headers,
    ext: prefetchedVideo.ext || format.ext,
    protocol: prefetchedVideo.protocol || format.protocol,
    playback_ext: prefetchedVideo.playback_ext || format.playback_ext,
    mimeType: prefetchedVideo.mimeType || prefetchedVideo.mime_type
      || format.mime_type || format.mimeType,
    vcodec: prefetchedVideo.vcodec || format.vcodec || '',
    acodec: prefetchedVideo.acodec || format.acodec || '',
    width: Number(prefetchedVideo.width || format.width) || 0,
    height: Number(prefetchedVideo.height || format.height) || 0,
    fps: Number(prefetchedVideo.fps || format.fps) || 0,
    quality: prefetchedVideo.quality || format.quality || '',
    formatId: prefetchedVideo.formatId || prefetchedVideo.format_id
      || format.formatId || format.format_id || '',
    duration: Number(prefetchedVideo.duration || format.duration) || 0,
    format: {
      ...format,
      vcodec: prefetchedVideo.vcodec || format.vcodec || '',
      acodec: prefetchedVideo.acodec || format.acodec || '',
    },
    obtainedAt: prefetchedVideo.obtainedAt,
    expiresAt: prefetchedVideo.expiresAt,
    prefetched: true,
    // In-flow DASH sides (Windows clip): dropping the manifest here
    // left a bare protocol "dash" / ext "mpd" stream that the codec
    // guard rightly rejects, so a prefetched clip could never play.
    ...(prefetchedVideo.dashManifest || format.dashManifest ? {
      dashManifest: prefetchedVideo.dashManifest || format.dashManifest,
      dashVideoUrl: prefetchedVideo.dashVideoUrl || format.dashVideoUrl,
      dashAudioUrl: prefetchedVideo.dashAudioUrl || format.dashAudioUrl,
      dashVideoHeaders: prefetchedVideo.dashVideoHeaders
        || format.dashVideoHeaders,
      dashAudioHeaders: prefetchedVideo.dashAudioHeaders
        || format.dashAudioHeaders,
      preparation: 'dash-stream',
    } : {}),
    ...(prefetchedVideo.clipRoute || format.clipRoute
      ? {clipRoute: prefetchedVideo.clipRoute || format.clipRoute} : {}),
  };
}

/** Quality/codec evidence for the clip logs (never the URL). */
export function videoQualityLogDetail(stream, targetQuality) {
  const format = stream?.format && typeof stream.format === 'object'
    ? stream.format : {};
  return {
    targetQuality: targetQuality || null,
    quality: stream?.quality || format.quality || null,
    width: Number(stream?.width || format.width) || null,
    height: Number(stream?.height || format.height) || null,
    vcodec: stream?.vcodec || format.vcodec || null,
    acodec: stream?.acodec || format.acodec || null,
    ext: stream?.ext || format.ext || null,
    prefetched: stream?.prefetched === true,
  };
}

/**
 * Seek target clamped inside the known timeline. An unknown
 * duration must not clamp every seek to 0 (the old
 * Math.min(duration || 0, target)); the last known duration
 * is the fallback ceiling.
 */
export function clampSeekTargetMs(targetMs, durationMs, lastKnownDurationMs) {
  const ceiling = Number(durationMs) > 0
    ? Number(durationMs) : Number(lastKnownDurationMs) || 0;
  return clampTimelinePositionMs(targetMs, ceiling);
}

/**
 * Player playback: load/play (audio and video), play/pause,
 * previous/next, audio-video switching, seek, track identification and
 * playback diagnostics.
 *
 * Logic hook: the state and its refs stay in the Player (which also uses
 * them on mount, in render and in the lyrics) and arrive here as parameters
 * — the callbacks keep the same dependencies as the original. Functions
 * called by other hooks (next, playQueueTrack) resolve their
 * dependencies at call time, as in the original file.
 */
export default function usePlayerPlayback({
  videoSource,
  setVideoSource,
  setCurrentTrack,
  currentTrackRef,
  setIsPlaying,
  isPlayingRef,
  setPosition,
  positionRef,
  playbackClockRef,
  setDuration,
  duration,
  setIsLoading,
  isLoadingRef,
  setQueueAdvanceLoad,
  setError,
  setErrorDiagnostic,
  error,
  errorDiagnostic,
  mediaType,
  setMediaType,
  mediaTypeRef,
  setSeekPreviewMs,
  seekPreviewRef,
  videoRef,
  videoRefreshLoggedRef,
  videoStreamMediaUrlRef,
  seekBarWidthRef,
  loadGenerationRef,
  hasRetriedRef,
  pendingVideoLoadRef,
  modeSwitchSeekRef,
  modeSwitchingRef,
  identifyCancelRef,
  identifyKeyRef,
  statusHandlerRef,
  diagnosticScrollRef,
  diagnosticOffsetRef,
  diagnosticContentHeightRef,
  diagnosticViewportHeightRef,
  setDiagnosticScrollInfo,
  diagnosticMaxHeight,
  setQueue,
  setQueueIndex,
  queueRef,
  queueIndexRef,
  playlistQueueRef,
  queueMetaRef,
  videoFilePathRef,
  userIdRef,
  controlsVisibleRef,
  lyricsVisibleRef,
  markTrackPlayed,
  rebuildQueueAround,
  maybeExtendQueue,
  scheduleQueuePrefetch,
  showControls,
  restartControlsTimer,
  clearControlsTimer,
  touchVisibleControls,
  hudOpacity,
  setControlsVisible,
  setLyricsVisible,
  onTrackSelected,
  onAudioTransitionState,
}) {
  // Instrumental mode lives in instrumentalService (survives
  // Player remount/detach); this state only mirrors it for the
  // menu check mark.
  const [instrumentalMode, setInstrumentalModeState] = useState(isInstrumentalMode());
  useEffect(() => onInstrumentalModeChange(setInstrumentalModeState), []);
  // Clip session breaker rearms on login/session change: the
  // route refused anonymously may be accepted with the account
  // reserve/counterpart. App restart rearms it too (in-memory).
  useEffect(() => onYouTubeAccountChange(() => {
    if (rearmClipBreaker()) {
      logEvent('PLAYER', 'Disjuntor do videoclipe rearmado (mudança de login/sessão)');
    }
  }), []);
  // Sticky mode intent of this queue session (audit items 6,
  // 73-74): next/previous/queue click/natural end present the
  // mode the user chose; a track without a clip or a failed
  // clip falls back to audio for that track only and never
  // demotes the intent. Mirrored to the module session so
  // leaving/returning (detached miniplayer) keeps it.
  const desiredMediaTypeRef = useRef(
    mediaTypeRef.current === 'video' ? 'video' : getStickyMediaType());
  const setDesiredMediaType = useCallback((mode) => {
    if (mode !== 'video' && mode !== 'audio') return;
    desiredMediaTypeRef.current = mode;
    setStickyMediaType(mode);
  }, []);
  // Post-load video recovery is attempted once per track+mode;
  // a second failure falls back to audio instead of looping.
  const videoRecoveryKeyRef = useRef('');
  // Post-load clip failure falls back to audio ONCE per slot:
  // a repeated error status for the same dead clip must not
  // reload (restart) the audio again -- that was the audible
  // half of Davi's 0.4.41 loop. Cleared by any clip load that
  // actually lands, so a fresh flip can fall back again.
  const videoFallbackKeyRef = useRef('');
  const modeSwitchTargetRef = useRef(null);
  // Ownership token for the mode-switch guard: a cancelled
  // flip's finally must not clear the guard of a NEWER flip
  // started after returning to the Player.
  const modeSwitchTokenRef = useRef(0);
  // Which load generations actually own the loading state (see
  // createLoadLoadingTracker): the fallback recursion settles
  // loading even if a stale generation bump intervened.
  const loadLoadingTrackerRef = useRef(null);
  if (!loadLoadingTrackerRef.current) {
    loadLoadingTrackerRef.current = createLoadLoadingTracker();
  }
  // Latest loadAndPlay for callbacks with narrow deps (cancel
  // flip): loadAndPlay is recreated per render and closes over
  // state, so a captured copy can go stale.
  const loadAndPlayRef = useRef(null);
  // Count each physical play once (audit item 81): flips and
  // retries of the same queue slot share the session key, and
  // musicService refreshes the recorded mode without recounting.
  const playEpochRef = useRef(Date.now());
  const reportPlayOnce = useCallback((track, mode, clipVideoId) => {
    if (!userIdRef.current || !track) return;
    const slot = queueIndexRef.current;
    const identity = track.videoId || track.id || track.uri || '';
    reportPlay(userIdRef.current, {
      ...track,
      playedMediaType: mode,
      clipVideoId: clipVideoId || track.clipVideoId || null,
      playSessionKey: `${playEpochRef.current}:${slot}:${identity}`,
    });
  }, []);
  const applyIdentifiedTrack = useCallback((identifiedTrack) => {
    if (!identifiedTrack || !identifiedTrack.uri) return;
    setCurrentTrack((prev) => {
      if (!prev || !sameTrack(prev, identifiedTrack)) return prev;
      return { ...prev, ...identifiedTrack };
    });
    setQueue((prev) =>
      prev.map((item) =>
        sameTrack(item, identifiedTrack) ? { ...item, ...identifiedTrack } : item
      )
    );
  }, []);

  const beginIdentification = useCallback((track) => {
    if (!track || (!track.uri && !track.title)) return;
    const key = trackIdentityKey(track) || track.uri || String(track.title);
    if (identifyKeyRef.current === key) return;
    identifyKeyRef.current = key;
    if (identifyCancelRef.current) {
      identifyCancelRef.current();
      identifyCancelRef.current = null;
    }
    identifyCancelRef.current = startTrackIdentification(track, applyIdentifiedTrack);
  }, [applyIdentifiedTrack]);

  // Audio transition (Crossfade), independent from the
  // LomaMix visual lead: when the mode is on and the existing
  // prefetch window resolved the next track's URL, the engine
  // prepares the overlap; the queue identity advances only when
  // the engine reports the transition completed (see controller).
  // Declared before the transition controller: its completion
  // claims a fresh chain+generation (see onCompleted).
  const activeChainRef = useRef(0);
  const chainCounterRef = useRef(0);
  const playerSettingsRef = useRef(null);
  const audioTransitionPrepareAtRef = useRef(0);
  const transitionCallbacksRef = useRef({});
  const prepareInstrumentalWindowRef = useRef(null);
  const instrumentalKickRef = useRef(new Map());
  transitionCallbacksRef.current = {
    markTrackPlayed, onTrackSelected, scheduleQueuePrefetch, beginIdentification, onAudioTransitionState,
  };
  const audioTransitionRef = useRef(null);
  if (!audioTransitionRef.current) {
    audioTransitionRef.current = createAudioTransitionController({
      // Assumed service API (prepareNext/setTransitionMode); the
      // controller guards their absence, so builds without them
      // keep the classic end-of-track advance.
      getEngine: async () => import('../../services/audioEngineService'),
      onStateChange: (snap) => transitionCallbacksRef.current.onAudioTransitionState?.(snap),
      onDiagnostic: (diag) => {
        // Crossfade audit (diagnostic only): one PLAYER line per
        // controller/native audit event, correlated by
        // transitionId, in Diagnóstico e Logs (Perfil > Copiar).
        logEvent('PLAYER', `Crossfade audit: ${diag.event}`, {
          // Native audit lines arrive as event=native_audit
          // with the real name in reason/audit.ev; a refused
          // cancel or a failure result is warn, not info. An
          // explicit controller level wins, and the expected
          // status/event dedupe drop is never a WARN.
          level: diag.level
            || (diag.reason === 'duplicate-event-seq' ? 'info'
              : /failed|fallback|dropped|stale|refused|rejected|invalid|waiting/.test(
                `${diag.event} ${diag.reason || ''} ${diag.audit?.ev || ''}`,
              ) || diag.result === 'failure'
                || diag.result === 'invalid-state'
                ? 'warn' : 'info'),
          detail: {
            auditEvent: diag.event,
            transitionId: diag.transitionId || null,
            state: diag.state, mode: diag.mode,
            currentKey: diag.currentKey || null,
            nextKey: diag.nextKey || null,
            currentTitle: diag.currentTitle || null,
            nextTitle: diag.nextTitle || null,
            nextIndex: diag.nextIndex, reason: diag.reason,
            prepareReason: diag.prepareReason || null,
            eventSeq: diag.eventSeq, generation: diag.generation,
            nextGeneration: diag.nextGeneration || null,
            result: diag.result || null, stage: diag.stage || null,
            planKind: diag.plan?.kind || null,
            planValid: diag.plan?.validPlan ?? diag.plan?.valid ?? null,
            fadeSeconds: diag.plan?.fadeSeconds ?? null,
            startInSeconds: diag.plan?.startInSeconds ?? null,
            exitSeconds: diag.plan?.exitSeconds ?? null,
            entrySeconds: diag.plan?.entrySeconds ?? null,
            planRevision: diag.plan?.planRevision ?? null,
            fallbackReason: diag.plan?.fallbackReason || null,
            native: diag.audit || null,
            extra: diag.extra || null,
          },
        });
      },
      onStuck: () => {
        // Never advance over a deliberate pause.
        if (desiredPlayingRef.current) advanceAfterFinishRef.current();
      },
      onCompleted: (done) => {
        const q = queueRef.current || [];
        const currentKey = audioTransitionTrackKey(currentTrackRef.current)
          || audioTransitionTrackKey(q[queueIndexRef.current]);
        // Already promoted (duplicate delivery): never advance
        // twice. A repeated same song at a later index is NOT a
        // duplicate: the index must still advance.
        if (currentKey && currentKey === done.nextKey
          && (queueIndexRef.current === done.nextIndex
            || done.nextIndex < 0)) return;
        // The engine already promoted the incoming deck; JS identity
        // must follow it. Resolve the track by identity, not by the
        // index captured at prepare time: a queue rebuild between
        // prepare and completion used to discard the promotion, so
        // audio was the next song while title/cover/lyrics reverted
        // to the previous one once the visual preview expired.
        let nextIndex = -1;
        let nextTrack = null;
        if (q[done.nextIndex]
          && audioTransitionTrackKey(q[done.nextIndex]) === done.nextKey) {
          nextIndex = done.nextIndex;
          nextTrack = q[done.nextIndex];
        } else {
          nextIndex = q.findIndex(
            (item) => audioTransitionTrackKey(item) === done.nextKey,
          );
          if (nextIndex >= 0) nextTrack = q[nextIndex];
          else if (done.nextTrack
            && audioTransitionTrackKey(done.nextTrack) === done.nextKey) {
            nextTrack = done.nextTrack;
            nextIndex = done.nextIndex;
          }
        }
        // The engine already promoted the incoming deck: when the
        // prepared queue slot still holds that track, a changed
        // current uri/key must not veto following it.
        const slotMatches = q[done.nextIndex]
          && audioTransitionTrackKey(q[done.nextIndex]) === done.nextKey;
        const currentMatches = slotMatches || !done.currentKey
          || currentKey === done.currentKey
          || audioTransitionTrackKey(q[queueIndexRef.current]) === done.currentKey;
        if (!nextTrack || !currentMatches) {
          logEvent('PLAYER', 'Transição concluída sem fila correspondente', {
            level: 'warn',
            detail: { nextIndex: done.nextIndex, queueIndex: queueIndexRef.current },
          });
          return;
        }
        // Claim a fresh load chain+generation exactly like a normal
        // load: any still in-flight load/retry of the PREVIOUS track
        // becomes superseded and can no longer republish its
        // title/cover/lyrics over the promoted track.
        activeChainRef.current = ++chainCounterRef.current;
        loadGenerationRef.current += 1;
        isLoadingRef.current = false;
        setIsLoading(false);
        setError(null);
        setErrorDiagnostic(null);
        queueIndexRef.current = nextIndex;
        setQueueIndex(nextIndex);
        currentTrackRef.current = nextTrack;
        setCurrentTrack(nextTrack);
        adoptTransitionTrack(nextTrack);
        const incomingDuration = parseTrackDurationMs(nextTrack);
        if (incomingDuration > 0) {
          lastKnownDurationMs = incomingDuration;
          setDuration(incomingDuration);
        }
        // The incoming track already consumed the overlap: keep
        // its real position, never reset to zero. The next
        // status sample refines it.
        const incomingPosition = Number.isFinite(done.positionMs)
          && done.positionMs > 0 ? done.positionMs
          : (done.plan?.fadeSeconds > 0
            ? Math.round(done.plan.fadeSeconds * 1000) : 0);
        positionRef.current = incomingPosition;
        setPosition(incomingPosition);
        // A pause pressed mid-fade survives promotion: completion
        // racing the pause must not start playing on its own.
        const shouldPlay = desiredPlayingRef.current !== false;
        if (playbackClockRef) {
          // Fresh clock for the promoted track: never carry the
          // outgoing track's end anchor into lyrics sync.
          playbackClockRef.current = { pos: incomingPosition, at: monotonicNowMs(),
            playing: shouldPlay, durationMs: incomingDuration > 0 ? incomingDuration : lastKnownDurationMs };
        }
        lastPublishedPositionRef.current = { at: monotonicNowMs(), ms: incomingPosition };
        desiredPlayingRef.current = shouldPlay;
        isPlayingRef.current = shouldPlay;
        setIsPlaying(shouldPlay);
        const callbacks = transitionCallbacksRef.current;
        callbacks.markTrackPlayed?.(nextTrack);
        callbacks.beginIdentification?.(nextTrack);
        Promise.resolve(callbacks.onTrackSelected?.(nextTrack)).catch(() => {});
        reportPlayOnce(nextTrack, 'audio');
        const songKey = recommendationSongKey(nextTrack);
        if (songKey !== lastSignalledSongKey) {
          recordRecommendationSignal({ type: 'play', track: nextTrack });
          lastSignalledSongKey = songKey;
          finishedSongKey = null;
        }
        logEvent('PLAYER', 'Crossfade audit: identity_promoted', {
          detail: { auditEvent: 'identity_promoted',
            transitionId: done.transitionId || null,
            mode: done.mode, source: done.source, nextIndex,
            nextKey: done.nextKey || null,
            positionMs: incomingPosition },
        });
        callbacks.scheduleQueuePrefetch?.();
        prepareInstrumentalWindowRef.current?.();
      },
    });
  }

  const buildAudioTransitionArgs = useCallback(async (settingsOverride) => {
    const settings = settingsOverride || await getPlayerSettings();
    playerSettingsRef.current = settings;
    const idx = queueIndexRef.current;
    const q = queueRef.current || [];
    const nextTrack = q[idx + 1];
    const selection = {
      queueIndex: idx, nextIndex: idx + 1,
      currentKey: audioTransitionTrackKey(
        currentTrackRef.current || q[idx]) || null,
      currentTitle: (currentTrackRef.current || q[idx])?.title || null,
      nextKey: audioTransitionTrackKey(nextTrack) || null,
      nextTitle: nextTrack?.title || null,
      mode: settings.audioTransitionMode || null,
      crossfadeDurationMs: settings.crossfadeDurationMs ?? null,
      mediaType: mediaTypeRef.current,
    };
    if (settings.audioTransitionMode === 'off'
      || mediaTypeRef.current !== 'audio'
      // Sticky video intent with an audio fallback sounding:
      // Crossfade is audio-only and its promotion would present
      // the next track as audio, ignoring the intent (item 75).
      // The natural-end advance presents the clip instead.
      // Curve/planner/mixer untouched -- mode integration only.
      || (desiredMediaTypeRef.current === 'video'
        && !isInstrumentalMode())) {
      return { settings, args: null, selection,
        skipReason: settings.audioTransitionMode === 'off'
          ? 'mode-off' : 'video-mode' };
    }
    if (!nextTrack) {
      return { settings, args: null, selection,
        skipReason: 'queue-end-no-next' };
    }
    // Only a URL already resolved ahead: preparing never starts
    // a new extraction of its own. In instrumental mode that
    // URL is the next track's prepared instrumental stream, so
    // the Crossfade mixes instrumental into instrumental; the
    // queue identity (key/title) stays the original song, only
    // the duration follows the version actually sounding.
    const instrumentalNext = isInstrumentalMode()
      ? getPreparedInstrumental(nextTrack) : null;
    const stream = isInstrumentalMode()
      ? (instrumentalNext?.stream?.url
        ? { ...instrumentalNext.stream, duration: instrumentalNext.track?.duration }
        : null)
      : getPrefetchedStream(nextTrack, 'audio');
    if (!stream?.url) {
      // Why the extraction is not usable yet: still running,
      // failed (code/category), unavailable, expired or absent.
      const prefetch = getPrefetchState(nextTrack, 'audio');
      return { settings, args: null, selection,
        skipReason: 'extraction-not-ready',
        extraction: {
          status: prefetch?.status || 'absent',
          errorCode: prefetch?.errorCode || null,
          errorCategory: prefetch?.errorCategory || null,
          unavailableReason: prefetch?.unavailableReason || null,
          latencyMs: prefetch?.latencyMs ?? null,
          retryAfterMs: prefetch?.retryAfterAt
            ? Math.max(0, prefetch.retryAfterAt - Date.now()) : null,
        } };
    }
    return {
      settings,
      selection,
      args: {
        settings,
        currentTrack: currentTrackRef.current || q[idx],
        nextTrack: instrumentalNext
          ? { ...nextTrack, duration: instrumentalNext.track?.duration || nextTrack.duration, durationMs: undefined, durationSeconds: undefined }
          : nextTrack,
        nextIndex: idx + 1,
        stream,
      },
    };
  }, []);

  // Audit dedupe for prepare-skipped: the status tick retries
  // every second while extraction is pending; one line per
  // distinct selection+reason+extraction state is the evidence.
  const auditSkipSignatureRef = useRef('');

  const prepareAudioTransition = useCallback(async (options = {}) => {
    const prepareReason = options.reason || 'unspecified';
    // Mid-flip the audio pair belongs to the outgoing mode: the
    // status tick re-preparing here let a fade start under the
    // clip, promoting identity over the video of the previous
    // track. The flip load cancels the planned pair; a sounding
    // fade blocks the flip instead (handleMediaTypeChange).
    if (modeSwitchingRef.current) {
      const signature = `mode-switching:${prepareReason}`;
      if (auditSkipSignatureRef.current !== signature) {
        auditSkipSignatureRef.current = signature;
        logEvent('PLAYER', 'Crossfade audit: prepare_skipped', {
          detail: { auditEvent: 'prepare_skipped',
            reason: 'mode-switching', prepareReason },
        });
      }
      return false;
    }
    const { settings, args, selection, skipReason, extraction } =
      await buildAudioTransitionArgs(options.settings);
    if (!args) {
      const signature = [skipReason, selection?.currentKey,
        selection?.nextKey, extraction?.status,
        extraction?.errorCode].join(':');
      if (auditSkipSignatureRef.current !== signature) {
        auditSkipSignatureRef.current = signature;
        logEvent('PLAYER', 'Crossfade audit: prepare_skipped', {
          level: skipReason === 'extraction-not-ready'
            && extraction?.status === 'error' ? 'warn' : 'info',
          detail: { auditEvent: 'prepare_skipped',
            reason: skipReason, prepareReason, ...selection,
            extraction: extraction || null },
        });
      }
      // A pair the engine already holds for THIS current+next
      // must not die because the prefetch state behind it
      // transiently reads not-ready (provider-blocked retry/
      // backoff overwrote or expired the ready entry): the
      // deck already has its URL, and cancelling here broke a
      // planned Crossfade for a bookkeeping state. Mode off,
      // video and a changed next track still cancel below.
      const heldPair = audioTransitionRef.current.getPrepared();
      if (skipReason === 'extraction-not-ready' && heldPair
        && ['preparing', 'planned', 'crossfading'].includes(heldPair.state)
        && heldPair.currentKey === selection?.currentKey
        && heldPair.nextKey === selection?.nextKey
        && heldPair.nextIndex === selection?.nextIndex
        && heldPair.mode === settings.audioTransitionMode
        && heldPair.crossfadeDurationMs === settings.crossfadeDurationMs) {
        return true;
      }
      if (skipReason === 'extraction-not-ready' && isInstrumentalMode()) {
        // Next instrumental missing/expired: prepare it now;
        // its completion re-prepares the pair. Backed off per
        // next track so a version that does not exist cannot
        // spin prepare->complete->prepare forever.
        const kickKey = selection?.nextKey || '';
        const lastKick = instrumentalKickRef.current.get(kickKey) || 0;
        if (Date.now() - lastKick > 60 * 1000) {
          instrumentalKickRef.current.set(kickKey, Date.now());
          prepareInstrumentalWindow();
        }
      }
      // Mode off, video, queue end/shrunk, or next URL not
      // resolved for a pair the engine does not hold: any
      // stale pair dies here so it can never suppress the
      // normal advance.
      await audioTransitionRef.current.cancel(
        settings.audioTransitionMode === 'off' ? 'mode-off' : 'next-unavailable',
      );
      return false;
    }
    auditSkipSignatureRef.current = '';
    return audioTransitionRef.current.prepare({
      ...args, force: options.force === true, reason: prepareReason,
    });
  }, [buildAudioTransitionArgs]);

  // Seek cancels the prepared overlap (timed against the old
  // position) and re-prepares it from the new one.
  const reprepareAudioTransitionAfterSeek = useCallback(async () => {
    const { args, selection, skipReason, extraction } =
      await buildAudioTransitionArgs();
    logEvent('PLAYER', 'Crossfade audit: seek_reprepare', {
      detail: { auditEvent: 'seek_reprepare',
        reason: args ? 'seek' : skipReason, ...selection,
        extraction: extraction || null,
        positionMs: positionRef.current ?? null },
    });
    if (!args) {
      await audioTransitionRef.current.cancel('seek');
      return false;
    }
    return audioTransitionRef.current.cancelAndReprepare({
      ...args, reason: 'seek-reprepare', cancelReason: 'seek',
    });
  }, [buildAudioTransitionArgs]);

  // Instrumental preparation window (Davi 2026-12-26): the
  // current track's instrumental version is searched as soon
  // as the Player opens it, so the menu click swaps instantly;
  // in instrumental mode the next track is prepared too, so
  // the advance and the Crossfade stay instrumental. Heavy
  // work goes through the gradual background scheduler (one
  // job at a time) instead of cancelling the next-track
  // prefetch on the single native bridge.
  const prepareInstrumentalWindow = useCallback(() => {
    const current = currentTrackRef.current;
    if (!current || isLoadingRef.current) return;
    // In video mode with instrumental off the search only
    // competes for the single bridge with the clip (item 92);
    // enabling instrumental from the clip prepares on demand.
    if (mediaTypeRef.current === 'video' && !isInstrumentalMode()) return;
    const jobs = [{ track: current, priority: PRIORITY.HIGH + 2 }];
    if (isInstrumentalMode()) {
      const nextTrack = (queueRef.current || [])[queueIndexRef.current + 1];
      if (nextTrack) jobs.push({ track: nextTrack, priority: PRIORITY.HIGH + 4 });
    }
    jobs.forEach(({ track, priority }) => {
      if (getPreparedInstrumental(track)) return;
      scheduleBackgroundWork({
        label: 'instrumental-prepare',
        priority,
        key: `instrumental:${instrumentalKey(track)}`,
        dedupe: true,
        // Never compete with a load that started after this
        // was scheduled, and never prepare a track the queue
        // already moved past (fast skip): the native bridge
        // runs one InnerTube request at a time and a search
        // here could cancel the playing extraction.
        isStale: () => isLoadingRef.current
          || (instrumentalKey(currentTrackRef.current) !== instrumentalKey(track)
            && instrumentalKey((queueRef.current || [])[queueIndexRef.current + 1])
              !== instrumentalKey(track)),
        run: () => (isLoadingRef.current
          ? null : prepareInstrumental(track, {
            isStale: () => isLoadingRef.current
              || (instrumentalKey(currentTrackRef.current) !== instrumentalKey(track)
                && instrumentalKey((queueRef.current || [])[queueIndexRef.current + 1])
                  !== instrumentalKey(track)),
          })),
      }).then((prepared) => {
        // A next instrumental landing late still earns its
        // Crossfade pair instead of waiting for a status tick.
        // Only a real stream re-prepares: none/failed results
        // must not loop back into prepare.
        if (prepared?.stream?.url && isInstrumentalMode()) {
          void prepareAudioTransition({ reason: 'instrumental-ready' });
        }
      }).catch(() => {});
    });
  }, [prepareAudioTransition]);
  prepareInstrumentalWindowRef.current = prepareInstrumentalWindow;

  useEffect(() => {
    let alive = true;
    // Returning mid-fade: adopt the detached controller's live
    // pair (and retire its listener) so completion promotes
    // identity in THIS Player instead of being lost with the
    // unmounted one. If it already completed outside, identity
    // was adopted into mediaService/queue session there.
    const detached = detachedTransitionSession;
    if (detached && detached.controller !== audioTransitionRef.current) {
      const snap = detached.controller.snapshot();
      // Only retire the detached session when its live pair was
      // actually adopted (or none exists): discarding it after a
      // failed adopt lost the completion that promotes identity.
      if (!snap || audioTransitionRef.current.adopt(snap)) {
        audioTransitionRef.current.notePlayback(isPlayingRef.current);
        detached.off?.();
        detachedTransitionSession = null;
      }
    }
    const refresh = (force, reason = 'settings-change') => {
      getPlayerSettings().then((settings) => {
        if (alive) void prepareAudioTransition({ settings, force, reason });
      }).catch(() => {});
    };
    refresh(false, 'player-mount');
    // No force: the prepare key already covers mode/durations, so
    // a visual-lead-only change never re-prepares the audio overlap.
    const offSettings = onPlayerSettingsChange(() => refresh(false));
    const offPrefetch = onPrefetchChange(() => { void prepareAudioTransition({ reason: 'prefetch-change' }); });
    // Native transition events are the primary state source
    // (planned/started/completed/fallback); status snapshots are
    // the complement, deduped by eventSeq in the controller.
    let offTransition = null;
    import('../../services/audioEngineService').then((engine) => {
      if (!alive || typeof engine.addTransitionListener !== 'function') return;
      offTransition = engine.addTransitionListener((event) => {
        audioTransitionRef.current.handleNativeEvent(event);
      });
    }).catch(() => {});
    return () => {
      alive = false;
      offSettings();
      offPrefetch();
      // Keep the native transition listener while detached:
      // removing it lost CrossfadeCompleted outside the Player,
      // leaving identity stuck on the previous track on return.
      // The next Player adopts/retires this session above.
      detachedTransitionSession = {
        controller: audioTransitionRef.current,
        off: offTransition,
      };
    };
  }, [prepareAudioTransition]);

  const handleDiagnosticDirection = useCallback((direction) => {
    if (direction !== 'UP' && direction !== 'DOWN') return false;

    const contentHeight = diagnosticContentHeightRef.current;
    const viewportHeight = diagnosticViewportHeightRef.current || diagnosticMaxHeight;
    const maxOffset = Math.max(0, contentHeight - viewportHeight);
    if (maxOffset <= 0) return false;

    const currentOffset = Math.min(Math.max(0, diagnosticOffsetRef.current), maxOffset);
    const step = Math.max(48, viewportHeight * 0.72);
    const nextOffset = Math.min(
      maxOffset,
      Math.max(0, currentOffset + (direction === 'DOWN' ? step : -step)),
    );
    if (nextOffset === currentOffset) return false;

    diagnosticOffsetRef.current = nextOffset;
    setDiagnosticScrollInfo((previous) => ({
      ...previous,
      offset: nextOffset,
    }));
    diagnosticScrollRef.current?.scrollTo({ y: nextOffset, animated: true });
    return true;
  }, [diagnosticMaxHeight]);

  useEffect(() => {
    // Each error starts at the top, without reusing the position of a previous
    // diagnostics view that has already unmounted.
    diagnosticOffsetRef.current = 0;
    diagnosticContentHeightRef.current = 0;
    diagnosticViewportHeightRef.current = 0;
    setDiagnosticScrollInfo({ offset: 0, contentHeight: 0, viewportHeight: 0 });
    diagnosticScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [errorDiagnostic, error]);

  const showPlaybackDiagnostic = useCallback((diagnostic) => {
    // Empty shell diagnostic (native status {}): never show the
    // generic all-"Não disponível" box. While playback is
    // actually sounding it is stale -- clear and move on; on a
    // real stopped failure synthesize real code/stage/source.
    if (!hasDiagnosticEvidence(diagnostic)) {
      if (isPlayingRef.current && desiredPlayingRef.current !== false) {
        setErrorDiagnostic(null);
        setError(null);
        return;
      }
      diagnostic = createStreamDiagnostic(diagnostic || {}, {
        stage: 'PLAYER_LOAD', mediaType: mediaTypeRef.current,
      });
    }
    setErrorDiagnostic(diagnostic);
    setError(diagnostic.message);
    showControls();
  }, [showControls]);

  // A clip failure that recovered into audio is a notice, not the
  // full red diagnostic box: the music is playing, and the box
  // (other-mode diagnostic) deliberately survived successful
  // playback, so Davi kept seeing the same 403 wall over working
  // audio. The diagnostic stays in the log with its code/attempts;
  // the full box remains for failures with no recovery.
  const showRecoveredVideoFallback = useCallback((diagnostic, clipAudioOnly, attempts) => {
    logEvent('PLAYER', 'Videoclipe indisponível; áudio tocando (diagnóstico só no log)', {
      level: 'warn',
      detail: {
        code: diagnostic?.code || null,
        category: diagnostic?.category || null,
        stage: diagnostic?.stage || null,
        httpStatus: getHttpStatus(diagnostic) || null,
        clipAudioOnly: clipAudioOnly === true,
        attempts: Array.isArray(attempts) ? attempts.length : null,
      },
    });
    setErrorDiagnostic(null);
    setError(clipAudioOnly
      ? 'Videoclipe indisponível agora; tocando o áudio do próprio videoclipe, sem versão de áudio oficial.'
      : 'Videoclipe indisponível agora; tocando a versão de áudio.');
    setTimeout(() => setError((prev) => (
      prev && prev.startsWith('Videoclipe indisponível agora') ? null : prev
    )), 6000);
  }, []);

  // Session breaker (Davi, 2026-12-29): one definitive clip
  // failure settles the rest of the queue straight into audio
  // -- no repeated clip attempts, prefetch or notices. Manual
  // "ver videoclipe", a clip that loads, login/session change
  // and app restart rearm it.
  const tripBreakerOnDefinitiveClipFailure = useCallback((diagnostic, error) => {
    if (tripClipBreaker(diagnostic, error)) {
      logEvent('PLAYER', 'Disjuntor do videoclipe aberto: próximas faixas direto no áudio', {
        level: 'warn',
        detail: {
          code: diagnostic?.code || error?.code || null,
          httpStatus: getHttpStatus(diagnostic) || error?.httpStatus || null,
        },
      });
    }
  }, []);

  // One-shot end-of-track advance. Pausing/resuming while a track is ending
  // can re-emit didJustFinish (or restart the track on play-after-end), so
  // the queue advances exactly once per load generation + track; duplicate
  // finish events and toggles during the advance are ignored. Seeking back
  // into the track clears the guard so it can finish again.
  const finishGuardRef = useRef(createFinishGuard());
  const lastPublishedPositionRef = useRef({ at: 0, ms: 0 });
  const finishAdvanceInFlightRef = useRef(false);
  const finishKey = useCallback(() => {
    const track = currentTrackRef.current;
    const identity = track?.uri || trackIdentityKey(track) || track?.title || '';
    return identity ? `${loadGenerationRef.current}:${mediaTypeRef.current}:${identity}` : null;
  }, []);
  const clearFinishGuard = useCallback(() => {
    finishGuardRef.current.clear(finishKey());
  }, [finishKey]);
  // Assigned after `next` below; toggle/status call it at event time.
  const advanceAfterFinishRef = useRef(() => false);
  // User intent: natural end autoplays the next song always. A
  // manual pause clears this, so a paused-at-end status never
  // advances; a missed didJustFinish at the real end still does.
  const desiredPlayingRef = useRef(true);
  const videoLoadedAtRef = useRef(0);
  // Load chain identity: every top-level load (flip, next, pick,
  // mount, status retry) starts a new chain; recovery recursions
  // (alternate clip, excluded clip, audio restoration) carry the
  // chain they belong to. A late completion from an older chain --
  // e.g. a 30s remote timeout landing after audio was restored --
  // must not search for another clip or reload audio over what is
  // playing now. Generation alone could not prove that: a stale
  // recursion resuming after an await bumped the generation and
  // stole "current" from the newer load.
  /**
   * Load and play a track. For audio, delegate to the global MediaService
   * instance (survives screen unmounting); for video, use the local player
   * tied to the screen.
   */
  const loadAndPlay = async (track, requestedMediaType = 'audio', opts = {}) => {
    // Chain + generation are claimed SYNCHRONOUSLY, before any await:
    // two loads racing through the cancel await below used to take
    // "current" in resume order, not call order, so an older chain
    // could steal the generation from the load that replaced it.
    const chainId = opts._chainId || ++chainCounterRef.current;
    if (!opts._chainId) activeChainRef.current = chainId;
    const isCurrentChain = () => chainId === activeChainRef.current;
    // A stale-chain recursion claims NOTHING: bumping the
    // generation here invalidated the real load's finally, so
    // its loading state was never cleared and "Preparando URL
    // do áudio…" stayed over the fallback audio already
    // playing until the Player remounted (Davi, 0.4.73Testing).
    if (!isCurrentChain()) return supersededResult(chainId);
    const generation = ++loadGenerationRef.current;
    loadLoadingTrackerRef.current.begin(generation, chainId);
    // Settle this load's ownership of the loading state exactly
    // once (early supersede return below, or the finally).
    const settleLoading = () => {
      if (loadLoadingTrackerRef.current
        .settle(generation, loadGenerationRef.current)) {
        setIsLoading(false);
        isLoadingRef.current = false;
      }
    };
    pendingVideoLoadRef.current?.reject(Object.assign(new Error('Carregamento substituído por outra faixa.'), { code: 'SUPERSEDED' }));
    pendingVideoLoadRef.current = null;
    const wasLoading = isLoadingRef.current;
    isLoadingRef.current = true;
    const isRetry = opts.retry === true;
    const retryAttempt = opts.retryAttempt || (isRetry ? 2 : 1);
    // Queue advance (automatic or manual next/previous/pick) always
    // autoplays: a stale paused flip seek must never leave the next
    // song loaded paused waiting for a manual play press.
    const desiredPlayback = opts.autoplay === true ? true : (opts.shouldPlay ?? modeSwitchSeekRef.current?.shouldPlay ?? true);
    desiredPlayingRef.current = desiredPlayback;
    if (opts.autoplay === true) modeSwitchSeekRef.current = null;
    // Explicit selection intent is remembered even when this
    // track falls back to audio (item 74).
    if (opts.explicitMediaType === true) {
      setDesiredMediaType(requestedMediaType);
    }
    // Milestone of the total time until playback starts ([TOTAL] diagnostics).
    const loadStartedAtMono = monotonicNowMs();
    // Engine identity BEFORE this load overwrites it: a failed
    // clip load may only keep the sounding position when the
    // engine still holds THIS track (a flip). On a queue
    // advance positionRef is the PREVIOUS song's timestamp and
    // the fallback dropped the next song at that same part.
    const engineTrackAtLoadStart = getCurrentTrack();
    const sameEngineTrackAtLoadStart = Boolean(track?.uri)
      && engineTrackAtLoadStart?.uri === track.uri;
    if (!isRetry) hasRetriedRef.current = 0;

    // Central identification: ONE query defines artist + title for
    // audio, video and lyrics. The local parse gives the immediate guess for
    // the UI; MusicBrainz confirms in the background and updates the cache.
    if (track && track.resultType !== 'song' && !track.verified) {
      const enrichedTrack = enrichTrack(track, parseArtistFromTrack(track));
      if (enrichedTrack?.uri) track = enrichedTrack;
    }
    // Trigger central identification (MusicBrainz) in the background.
    // The result is shared between audioSource, lyrics and prefetch.
    identifyTrackCentral(track).catch(() => {});

    // Lyrics + hi-res cover start NOW, in parallel with finding/extracting
    // the audio or clip version below — they only need title/artist, so
    // waiting for the version would waste the whole extraction time.
    // Track-change cancellation lives in requestLyrics (request id), and
    // the service dedupes identical in-flight searches.
    if (!isRetry && track) {
      currentTrackRef.current = track;
      Promise.resolve(onTrackSelected?.(track)).catch(() => {});
    }

    // Absolute priority for the current media: interrupt the background
    // preload window BEFORE starting this load. The native module
    // runs ONE InnerTube request at a time (a new one replaces/cancels the
    // previous one); if prefetch kept firing tasks, the next window
    // task would cancel this load mid-download.
    // A new load replaces the current identity: any prepared
    // overlap belongs to the old one. It is re-prepared once this
    // load settles (finally below) if audio is playing.
    const transitionCancelled = await audioTransitionRef.current
      .cancel('load').catch(() => false);
    if (!transitionCancelled && audioTransitionRef.current.isActive()) {
      // Sounding fade the engine would not cancel, superseded by
      // this explicit load: drop the pair JS-side so watchdog /
      // completed cannot advance over the new track later.
      audioTransitionRef.current.abandon('load-superseded');
    }
    cancelPrefetch();
    if (wasLoading) {
      await YtDlpBridge.cancelCurrentRequest().catch(() => {});
      // A newer load may have claimed the chain while cancelling:
      // this attempt must not proceed. settleLoading only clears
      // when no real load remains in flight, so the newer load's
      // loading state is never cleared from here.
      if (!isCurrentChain() || generation !== loadGenerationRef.current) {
        settleLoading();
        return supersededResult(chainId);
      }
    }
    let videoResolution = null;
    let videoStream = null;
    // Did this attempt actually hand a source to the (single, on
    // Windows) native engine? Until then the playing audio is
    // untouched, so a failed flip preserves it instead of reloading
    // the same track over itself.
    let videoSourceApplied = false;
    // Instrumental recovery bookkeeping: recovery to the
    // original is only owed when THIS load actually attempted
    // the instrumental source (not-found already played the
    // original -- recovering then ran a second ladder over
    // it), and its position is this load's start unless this
    // load itself sounded (positionRef still holds the
    // PREVIOUS track's position on an advance).
    let instrumentalAttempted = false;
    let audioLoadSounded = false;
    // The position this load's audio attempt actually started
    // at, captured at swap time below. On an instrumental
    // switch that is re-read from the still-sounding original
    // (seconds after the click, once the search returned), so
    // a retry/recovery that never sounded must reuse THIS
    // position -- falling back to opts.startPositionMs rewound
    // to the click, and re-reading the status after a failed
    // attempt can read the refused source's reset position.
    let audioAttemptPositionMs = null;

    try {
      // Queue advance with Crossfade off swaps directly from the
      // background preload: no "Preparando URL" screen (Davi,
      // 2026-12-29). Every other load resets the flag.
      setQueueAdvanceLoad?.(opts.queueAdvance === true
        ? { queueAdvance: true,
            transitionMode: opts.transitionMode || null }
        : null);
      setIsLoading(true);
      setError(null);
      setErrorDiagnostic(null);
      currentTrackRef.current = track;
      const preserveLyrics = requestedMediaType === 'audio'
        && lyricsVisibleRef.current && !controlsVisibleRef.current;
      if (!preserveLyrics) {
        controlsVisibleRef.current = true;
        setControlsVisible(true);
        hudOpacity.stopAnimation();
        hudOpacity.setValue(1);
      } else {
        hudOpacity.stopAnimation(); hudOpacity.setValue(0);
      }
      console.log(`[PLAYER] carregar modo=${requestedMediaType} id=${track?.id || track?.videoId || ''} retry=${retryAttempt}`);

      // Clear any previous video (video is tied to the screen). The file
      // stops playing and loses its protection against cleanup.
      if (videoFilePathRef.current) {
        cacheMaintenance.releaseInUse({ filePath: videoFilePathRef.current }).catch(() => {});
        videoFilePathRef.current = null;
      }
      if (videoRef.current) {
        // Unloading a mounted clip touches the engine: a later
        // failure can no longer claim the audio was preserved.
        videoSourceApplied = true;
        await videoRef.current.unloadAsync();
        videoRef.current = null;
        setVideoSource(null);
      }

      if (requestedMediaType === 'video') {
        // Video requires the screen; keep the audio until loading is confirmed. Local
        // InnerTube extracts only the direct progressive MP4 URL (720p–2K) and
        // ExoPlayer plays it by STREAMING — without downloading/merging a file.
        console.log(`[MODE SWITCH] Preparing video...`);
        console.log(`[MODE SWITCH] URL: ${redactUrl(track.uri)}`);
        const videoStartedMono = monotonicNowMs();
        const previousAudioPosition = getCurrentTrack()?.uri === track?.uri ? getPlaybackStatus().position || 0 : null;

        // VIDEO: only the OFFICIAL COUNTERPART YouTube Music
        // delivered with the slot -- never a searched clip version
        // (Davi's rule, 2026-12-20). The one exception is a clip
        // the user picked explicitly in the Clipes search area
        // (directVideo): that exact video plays, with the same
        // extraction below; if it fails, only same-clip extraction
        // recovery runs, never a search for another clip.
        // The next-three prefetch window already resolved and extracted
        // this track's clip while it was upcoming: clicking "ver
        // videoclipe" then starts immediately instead of searching and
        // extracting only now. Direct picks, excluded retries and
        // cache-invalidated reloads always resolve fresh.
        // A clip identity track (OMV slot, Clipes pick, history
        // clip) resolves as itself even without a counterpart
        // pair (items 4-5); only an ATV slot needs the pair.
        // A direct clip needs a valid video id of its own
        // (field or watch URI): an OMV stamp / directVideo flag
        // on a doc-id track must not resolve as itself.
        const directClipId = trackVideoId(track)
          || (String(track?.uri || '').match(
            /[?&]v=([A-Za-z0-9_-]{11})/) || [])[1] || '';
        const directClip = Boolean(directClipId)
          && (opts.directVideo === true || isDirectClipTrack(track));
        const prefetchedVideo = !opts.excludedVideoId
          && opts.cacheInvalidated !== true
          ? getPrefetchedStream(track, 'video')
          : null;
        videoResolution = prefetchedVideo?.resolvedSource?.uri
          ? prefetchedVideo.resolvedSource
          : directClip && !opts.excludedVideoId && track?.uri
            ? { uri: track.uri, videoId: directClipId, kind: 'selected', fallback: false }
            : await resolveVideoSource(track, { excludedVideoId: opts.excludedVideoId });
        if (generation !== loadGenerationRef.current) return supersededResult(chainId);
        if (!videoResolution?.uri || videoResolution.fallback) {
          // No delivered counterpart is an expected state, not a
          // player error, and never a reason to search: the audio
          // keeps playing untouched (the button is not even shown
          // in this state; this is only a defensive path).
          const noClip = videoResolution?.fallbackReason
            === 'no-counterpart';
          const error = new Error(noClip
            ? 'Esta música não tem videoclipe oficial entregue pelo YouTube Music. O áudio continua tocando.'
            : 'Não foi possível verificar o videoclipe agora. O áudio continua tocando.');
          error.code = noClip
            ? 'STREAM_VIDEO_NOT_FOUND' : 'STREAM_VIDEO_SEARCH_ERROR';
          error.diagnostic = createStreamDiagnostic({ code: error.code, message: error.message }, { stage: 'IDENTIFICATION', source: 'SEARCH', mediaType: 'video' });
          throw error;
        }
        const videoUri = videoResolution.uri;
        const targetVideoQuality = Platform.OS === 'windows' ? '1080p' : '1440p';
        const prefetchedStream = buildPrefetchedVideoStream(
          prefetchedVideo, videoUri);
        videoStream = prefetchedStream && prefetchedVideo.quality === targetVideoQuality
          ? prefetchedStream
          : await getStreamUrl(videoUri, 'video', {
            // Alternate recovery asks for a different local
            // client/format (ANDROID_VR muxed MP4 at 720p), never
            // the 30s remote server. Windows flip is progressive
            // MP4 in WebView2, so it asks 1080p (the old 720p cap
            // was Media Foundation containment); Android unchanged.
            quality: opts.alternateVideo === true ? '720p'
              : Platform.OS === 'windows' ? '1080p' : '1440p',
            trackMeta: track,
            bypassCache: opts.cacheInvalidated === true,
            alternateClient: opts.alternateVideo === true,
            preferRemote: opts.remoteVideo === true,
          });
        console.log(`[URL] type=video ms=${elapsedSince(videoStartedMono)} success=${videoStream?.success === true}`);
        logEvent('PLAYER', `URL de vídeo ${videoStream?.success ? 'recebida; aguardando player' : 'falhou'}`, {
          level: videoStream?.success ? 'info' : 'error',
          durationMs: elapsedSince(videoStartedMono),
          detail: {
            videoId: videoResolution?.videoId || null,
            fonte: videoResolution?.kind || 'original',
            fallback: videoResolution?.fallback === true,
            code: videoStream?.success ? null : videoStream?.code || null,
            ...videoQualityLogDetail(videoStream,
              opts.alternateVideo === true ? '720p' : targetVideoQuality),
          },
        });
        if ((!videoStream?.success || !videoStream.url) && prefetchedStream) {
          // Fresh extraction failed: the prefetched copy is used
          // even when its quality differs from the target. Log
          // the quality actually playing, not the requested one.
          logEvent('PLAYER', 'URL de vídeo fresca falhou; usando a pré-carregada', {
            level: 'warn',
            detail: {
              videoId: videoResolution?.videoId || null,
              code: videoStream?.code || null,
              ...videoQualityLogDetail(prefetchedStream, targetVideoQuality),
            },
          });
          videoStream = prefetchedStream;
        }
        if (!videoStream?.success || !videoStream.url) {
          console.log(`[MODE SWITCH] Video preparation failed: ${videoStream?.code || 'UNKNOWN'}`);
          console.log(`[MODE SWITCH] Error: ${videoStream?.error}`);
          const videoError = new Error(videoStream?.error || 'Falha ao preparar o vídeo.');
          videoError.code = videoStream?.code;
          videoError.diagnostic = videoStream?.diagnostic;
          throw videoError;
        }
        if (generation !== loadGenerationRef.current) return supersededResult(chainId);
        videoStreamMediaUrlRef.current = videoUri;
        // Clip identity/duration ride into the source (items
        // 84-85): trackId is the clip's, duration the clip's.
        const clipCounterpart = officialClipCounterpart(track);
        const videoPayload = createPlaybackSource(videoStream, 'video', {
          ...track,
          videoId: videoResolution.videoId || track.videoId || track.id,
          clipVideoId: videoResolution.videoId || null,
          durationMs: clipCounterpart?.durationMs
            || (isDirectClipTrack(track)
              ? parseTrackDurationMs(track) : 0),
        });
        if (videoStream.refreshOperationId) videoPayload.refreshOperationId = videoStream.refreshOperationId;
        // Staged gate (item 10): isLoaded alone never declares
        // success or stops the audio -- a presented first frame
        // is required while playing, each stage watchdogged.
        const gate = createVideoLoadGate({
          generation,
          requireFirstFrame: desiredPlayback !== false,
          // Windows: audio only stops after the native surface
          // acked visible for THIS generation -- firstFrame
          // alone stopped it over a grey surface (0.4.111).
          // Android has no surface ack; its first frame is the
          // proof, unchanged.
          requireSurfaceVisible: Platform.OS === 'windows',
        });
        pendingVideoLoadRef.current = gate;
        // Aligned position goes INTO the load, not only in a seek after
        // MediaOpened: opening at the aligned position keeps the flip
        // on this track instead of restarting the clip from zero.
        const pendingSeekAtLoad = modeSwitchSeekRef.current;
        const loadOffset = pendingSeekAtLoad?.offsets?.[sourcePairKey(pendingSeekAtLoad.audioSource, videoResolution)] || 0;
        // Official segmentMap translation wins over the manual
        // offset, but only when the clip that actually resolved IS
        // the counterpart the map belongs to (an explicit Clipes
        // pick keeps the previous alignment).
        const segmentInitial = pendingSeekAtLoad?.segmentMap
          && videoResolution.videoId === pendingSeekAtLoad.counterpartVideoId
          ? translateSegmentPositionMs(
            pendingSeekAtLoad.audioPositionMs,
            pendingSeekAtLoad.segmentMap, 'primary',
            { replayMs: 2000, targetDurationMs: pendingSeekAtLoad.counterpartDurationMs })
          : null;
        const initialPositionMillis = segmentInitial !== null
          ? segmentInitial
          : pendingSeekAtLoad
            ? alignedPlaybackPosition(pendingSeekAtLoad.audioPositionMs, 'audio', 'video', loadOffset)
            : 0;
        setMediaType('video');
        videoSourceApplied = true;
        setVideoSource({
          ...videoPayload, loadGeneration: generation, initialPositionMillis,
          // Which clip is actually playing, for the return flip and
          // the lyrics clock: the segmentMap only applies while the
          // counterpart itself is on screen.
          counterpartVideoId: videoResolution.kind === 'counterpart'
            ? videoResolution.videoId : null,
          segmentMap: videoResolution.kind === 'counterpart'
            ? (videoResolution.segmentMap
              || audioClipSegmentMap(track) || null)
            : null,
        });
        let loadedStatus = null;
        try { loadedStatus = await gate.promise; }
        finally { if (pendingVideoLoadRef.current === gate) pendingVideoLoadRef.current = null; }
        // Evidence for the flip verdict: whether a frame was
        // already presented when the load gate settled.
        logEvent('PLAYER', 'Videoclipe carregado (gate)', {
          detail: {
            videoId: videoResolution.videoId,
            isLoaded: loadedStatus?.isLoaded === true,
            firstFrameReady: loadedStatus?.firstFrameReady === true,
            // Reveal ack from the native surface (Windows): a
            // first frame without it is a clip playing under
            // grey, and the log must say so (Davi 2026-12-30).
            surfaceVisible: loadedStatus?.surfaceVisible === true,
            nativeLog: String(loadedStatus?.nativeLog || '')
              .split(' | ').filter(Boolean).slice(-12),
            isBuffering: loadedStatus?.isBuffering === true,
          },
        });
        if (generation !== loadGenerationRef.current) return supersededResult(chainId);
        const pendingSeek = modeSwitchSeekRef.current;
        const referencePosition = pendingSeek?.audioPositionMs ?? previousAudioPosition;
        const advancedMs = pendingSeek?.shouldPlay && referencePosition !== null ? Math.max(0, (getPlaybackStatus().position || 0) - referencePosition) : 0;
        const offset = pendingSeek?.offsets?.[sourcePairKey(pendingSeek.audioSource, videoResolution)] || 0;
        const segmentClip = pendingSeek?.segmentMap
          && videoResolution.videoId === pendingSeek.counterpartVideoId
          ? translateSegmentPositionMs(
            pendingSeek.audioPositionMs, pendingSeek.segmentMap,
            'primary',
            { replayMs: 2000, targetDurationMs: pendingSeek.counterpartDurationMs })
          : null;
        // Translated final position, clamped inside the clip's
        // own timeline: segmentMap/offset translation plus the
        // time the gate took can overshoot the clip end, and
        // seeking there finishes the clip and skips the queue.
        const clipDurationMs = Number(
          pendingSeek?.counterpartDurationMs
          || clipCounterpart?.durationMs || 0);
        const rawClipPosition = segmentClip !== null
          ? segmentClip + advancedMs
          : pendingSeek ? alignedPlaybackPosition(pendingSeek.audioPositionMs, 'audio', 'video', offset) + advancedMs : 0;
        const clipPosition = Math.max(0, clipDurationMs > 0
          ? Math.min(rawClipPosition,
            Math.max(0, clipDurationMs - 500))
          : rawClipPosition);
        const audioWasPlaying = getPlaybackStatus().isPlaying;
        await pauseAudio();
        let applied = null;
        // Identity of the handle the gate just proved loaded, so
        // the applied snapshot can be checked against it below.
        const videoHandle = videoRef.current;
        try {
          applied = await videoHandle.setStatusAsync({ shouldPlay: pendingSeek ? pendingSeek.shouldPlay : true, positionMillis: clipPosition });
          // isLoaded:false alone is not a rejection: the seek
          // just applied drops readyState while Chromium fetches
          // the position, and a status snapshot in that dip says
          // not-loaded with no error (Davi 0.4.29: throwing here
          // ran the 720p ladder and fell back to audio on every
          // flip). Only an actual error rejects the clip; the
          // native/adapter latches keep isLoaded honest, and a
          // real failure still arrives as an error status.
          //
          // But a not-loaded snapshot with no error is only that
          // dip when it still belongs to this clip's handle and
          // generation. A dead/stale handle answers the same
          // shape (Windows staleStatus: isLoaded:false, no error,
          // the superseded generation; idle residue: generation
          // 0) and accepting it would stop the audio for a clip
          // that is not on the engine. Every identity field is
          // checked only when present, so Android (expo-av
          // statuses carry no generation/mediaType and the ref
          // no generation/loaded) keeps the plain dip rule.
          const appliedGeneration = applied?.generation;
          const gateGeneration = loadedStatus?.generation;
          const handleGeneration = videoHandle?.generation;
          const deadOrStaleHandle = !applied
            || videoRef.current !== videoHandle
            || applied?.stale === true
            || (appliedGeneration != null && !appliedGeneration)
            || (appliedGeneration != null && gateGeneration != null
              && appliedGeneration !== gateGeneration)
            || (appliedGeneration != null && handleGeneration != null
              && appliedGeneration !== handleGeneration)
            || (applied?.mediaType != null
              && applied.mediaType !== 'video');
          if ((!applied || applied.isLoaded === false)
            && (applied?.error || applied?.errorCode
              || deadOrStaleHandle)) {
            throw Object.assign(new Error(applied?.error
              || (deadOrStaleHandle && !applied?.errorCode
                ? 'O player do videoclipe não está mais carregado.'
                : 'O player rejeitou a reprodução do clipe.')), {
              code: applied?.errorCode || applied?.code || 'PLAYER_LOAD_ERROR',
              errorCode: applied?.errorCode || applied?.code || 'PLAYER_LOAD_ERROR',
              diagnostic: applied?.diagnostic || null,
              nativeLog: applied?.nativeLog || '',
              httpStatus: applied?.httpStatus || 0,
              ...(applied?.nativeError != null ? { nativeError: applied.nativeError } : {}),
              ...(applied?.nativeHr != null ? { nativeHr: applied.nativeHr } : {}),
              ...(applied?.adaptiveStatus != null ? { adaptiveStatus: applied.adaptiveStatus } : {}),
            });
          }
        } catch (error) {
          if (audioWasPlaying) await resumeAudio();
          // Rewrapping must not drop the native evidence -- or
          // overwrite the real code (WEBVIDEO_*/FFMPEG_*/...)
          // with a generic one the recovery ladder cannot match.
          throw Object.assign(error, {
            code: error.code || error.errorCode || 'PLAYER_LOAD_ERROR',
            nativeLog: error.nativeLog || '',
            httpStatus: error.httpStatus || 0,
          });
        }
        if (generation !== loadGenerationRef.current) return supersededResult(chainId);
        // Final-position frame (Windows): the application seek
        // above moved the clip from the gate-proved initial
        // position to the translated final position. Audio
        // stops and the HUD may hide only after a presented
        // frame AT that final position with the surface still
        // acked -- otherwise the flip can land on grey/frozen
        // at exactly the moment the studio audio disappears.
        // Bounded: a clip that cannot present the final frame
        // fails here and the caller restores studio audio.
        if (Platform.OS === 'windows' && desiredPlayback !== false) {
          const finalDeadline = monotonicNowMs() + 8000;
          let finalStatus = applied;
          const atFinal = (s) => s
            && s.firstFrameReady === true
            && s.surfaceVisible === true
            && !s.seekPending
            && Math.abs((Number(s.positionMillis) || 0)
              - clipPosition) <= 1500;
          while (!atFinal(finalStatus)
              && monotonicNowMs() < finalDeadline) {
            if (generation !== loadGenerationRef.current) {
              return supersededResult(chainId);
            }
            if (finalStatus?.error || finalStatus?.errorCode) break;
            await new Promise(resolve => setTimeout(resolve, 120));
            finalStatus = await videoHandle.getStatusAsync()
              .catch(() => null);
          }
          if (!atFinal(finalStatus)) {
            if (audioWasPlaying) await resumeAudio();
            throw Object.assign(new Error(
              'O videoclipe não apresentou frame na posição final do flip.'),
              {code: 'PLAYER_FINAL_FRAME_TIMEOUT',
                nativeLog: finalStatus?.nativeLog || ''});
          }
          applied = finalStatus;
        }
        mediaTypeRef.current = 'video';
        videoLoadedAtRef.current = monotonicNowMs();
        await stopAudio();
        logEvent('PLAYER', 'Videoclipe carregado e aplicado ao player', { level: 'success', durationMs: elapsedSince(videoStartedMono), detail: { stage: 'used', videoId: videoResolution.videoId, sourceType: videoPayload.overrideFileExtensionAndroid, isLoaded: applied?.isLoaded === true, firstFrameReady: applied?.firstFrameReady === true, isBuffering: applied?.isBuffering === true, ...videoQualityLogDetail(videoStream, opts.alternateVideo === true ? '720p' : targetVideoQuality) } });
      } else {
        // Audio uses the global instance and continues when leaving the Player.
        console.log(`[MODE SWITCH] Preparing audio...`);
        console.log(`[MODE SWITCH] URL: ${redactUrl(track.uri)}`);
        // Instrumental mode: the sounding source is the prepared
        // instrumental version; identity (title/cover/lyrics/
        // queue) stays the original track. The counterpart and
        // catalog stamps are stripped from the source copy so
        // resolveAudioSource cannot reroute it back to the
        // studio audio. No version found: the original plays
        // and the notice says so -- never a silent fake.
        let audioTrack = track;
        let preparedStream = null;
        if (isInstrumentalMode() && opts.instrumentalBypass !== true) {
          const prepared = getPreparedInstrumental(track)
            || await prepareInstrumental(track, { force: opts.instrumentalSwitch === true });
          if (generation !== loadGenerationRef.current) return supersededResult(chainId);
          if (prepared?.track?.uri) {
            instrumentalAttempted = true;
            audioTrack = {
              ...track,
              id: prepared.track.videoId || prepared.track.id,
              videoId: prepared.track.videoId || prepared.track.id,
              uri: prepared.track.uri,
              duration: prepared.track.duration || track.duration,
              counterpart: null,
              counterpartAbsentAuthoritative: false,
              resultType: 'video',
              musicVideoType: null,
              videoType: null,
              offlineFilePath: null,
              instrumental: true,
              instrumentalOf: track.videoId || track.id || null,
            };
            preparedStream = prepared.stream?.url && !opts.cacheInvalidated && !opts.alternateClient ? prepared.stream : null;
          } else if (opts.instrumentalSwitch === true
            && getCurrentTrack()?.uri === track?.uri
            && getPlaybackStatus().isLoaded) {
            // No version: the original keeps playing untouched
            // instead of reloading at the click position.
            setError('Versão instrumental não encontrada; tocando a original.');
            setTimeout(() => setError((prev) => (prev && prev.includes('instrumental') || prev && prev.includes('Instrumental') ? null : prev)), 6000);
            return { success: false, mediaType: 'audio', reason: 'instrumental-not-found-preserved', chainId };
          } else {
            setError('Versão instrumental não encontrada; tocando a original.');
            setTimeout(() => setError((prev) => (prev && prev.includes('instrumental') || prev && prev.includes('Instrumental') ? null : prev)), 6000);
          }
        }
        // Same-position swap: position and play state go into
        // the load itself, no stop/transition/seek burst. The
        // position is re-read at swap time, so a search that
        // took seconds does not rewind to the click -- unless
        // a previous attempt already captured it (the retry
        // ladder below), in which case the captured position
        // stands: the status may by then be the refused
        // source's reset position, not the original's.
        const attemptPositionMs = Number.isFinite(opts.startPositionMs)
          ? (opts.instrumentalSwitch === true
            && opts.attemptPositionCaptured !== true
            && getPlaybackStatus().isLoaded
            ? Math.max(getPlaybackStatus().position || 0, opts.startPositionMs)
            : opts.startPositionMs)
          : null;
        audioAttemptPositionMs = attemptPositionMs;
        const result = await playAudio(audioTrack, null, isRetry ? 'initial-retry' : 'initial', {
          retryAttempt,
          attempts: opts.attempts,
          cacheInvalidated: opts.cacheInvalidated,
          alternateClient: opts.alternateClient === true,
          preparedStream,
          identityTrack: track,
          ...(attemptPositionMs != null
            ? { initialPositionMillis: attemptPositionMs } : null),
          ...(opts.shouldPlay != null ? { shouldPlay: opts.shouldPlay } : null),
        });
        console.log(`[MODE SWITCH] Audio result: success=${result?.success}, source=${result?.source}`);
        if (!result.success) {
          console.log(`[MODE SWITCH] Audio preparation failed: ${result.code || 'UNKNOWN'}`);
          console.log(`[MODE SWITCH] Error: ${result.error}`);
          const playbackError = new Error(result.error || 'Falha ao reproduzir áudio.');
          playbackError.code = result.code;
          playbackError.diagnostic = result.diagnostic;
          playbackError.nativeLog = result.nativeLog || '';
          throw playbackError;
        }
        // This load's source is loaded/sounding: from here a
        // failure's recovery position is THIS track's, not the
        // start position (and never the previous track's).
        audioLoadSounded = true;
        if (generation !== loadGenerationRef.current) return supersededResult(chainId);
        setVideoSource(null);

        // Position synchronization: apply the seek immediately after the audio
        // is ready (audio is synchronous here — createAsync returns when
        // the sound is loaded).
        const pendingSeek = modeSwitchSeekRef.current;
        if (pendingSeek) {
          modeSwitchSeekRef.current = null;
          const seekMs = pendingSeek.positionMs;
          console.log(`[MODE SWITCH] Audio ready`);
          console.log(`[MODE SWITCH] Seeking audio to ${(seekMs / 1000).toFixed(1)}s`);
          await seekTo(seekMs).catch(() => {});
          if (!pendingSeek.shouldPlay) {
            await pauseAudio().catch(() => {});
            console.log(`[MODE SWITCH] Audio paused at ${(seekMs / 1000).toFixed(1)}s (was paused before switch)`);
          } else {
            console.log(`[MODE SWITCH] Playback resumed`);
          }
        }
      }

      if (generation !== loadGenerationRef.current || !isCurrentChain()) {
        return supersededResult(chainId);
      }
      setCurrentTrack(track);
      rememberPlaybackTrack(track);
      // NOTE: setMediaType is called by handleMediaTypeChange after
      // loadAndPlay succeeds. Here we only update the ref for internal use.
      mediaTypeRef.current = requestedMediaType;
      setMediaType(requestedMediaType);
      const shouldPlay = desiredPlayback;
      modeSwitchSeekRef.current = null;
      setIsPlaying(shouldPlay);
      isPlayingRef.current = shouldPlay;
      if (requestedMediaType === 'video') {
        clearControlsTimer();
        hudOpacity.stopAnimation();
        hudOpacity.setValue(0);
        controlsVisibleRef.current = false;
        setControlsVisible(false);
        lyricsVisibleRef.current = false;
        setLyricsVisible(false);
      } else {
        restartControlsTimer();
      }
      // New track: reset the progress bar preview.
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);
      // Record the track as already played in this session (anti-repeat rule).
      markTrackPlayed(track);

      // New background artist-confirmation query — playback
      // has already started and does not wait for it.
      beginIdentification(track);
      // Search this track's instrumental version now (and the
      // next one's in instrumental mode): the menu click then
      // swaps instantly at the same position.
      // (window preparation runs in finally, once loading
      // actually settled -- here isLoadingRef is still true)
      console.log(`[PLAYER] pronto modo=${requestedMediaType} id=${track?.id || track?.videoId || ''}`);
      console.log(`[TOTAL] type=${requestedMediaType} ms=${elapsedSince(loadStartedAtMono)}`);
      logEvent('PLAYER', `Pronto para tocar: ${track?.title || ''}`, {
        level: 'success',
        durationMs: elapsedSince(loadStartedAtMono),
        detail: { mediaType: requestedMediaType, retryAttempt },
      });

      // Explicit selections/flips set the sticky intent; queue
      // advances and internal fallbacks never demote it.
      if (opts.explicitMediaType === true) {
        setDesiredMediaType(requestedMediaType);
      }
      if (requestedMediaType === 'video') {
        // One recovery attempt per track slot: a successful
        // ALTERNATE (recovery) load must not clear the key, or
        // its next post-load failure earns another recovery and
        // the clip loops alternate -> error -> alternate. Only
        // a fresh non-recovery clip load re-arms it.
        videoRecoveryKeyRef.current = (opts.alternateVideo === true
          || opts.remoteVideo === true)
          ? `${queueIndexRef.current}:${track.videoId || track.id || track.uri}`
          : '';
        videoFallbackKeyRef.current = '';
        // The clip route works again: close the session breaker
        // so following tracks may present their clips.
        if (rearmClipBreaker()) {
          logEvent('PLAYER', 'Disjuntor do videoclipe fechado: clipe carregou');
        }
      }
      // A manual return/selection counts as a new play only
      // once it actually loads (bumping earlier would recount
      // a flip of the previous track after a failed selection).
      if (opts.newPlayInstance === true) playEpochRef.current += 1;
      reportPlayOnce(track, requestedMediaType,
        requestedMediaType === 'video'
          ? (videoResolution?.videoId || null) : null);
      const songKey = recommendationSongKey(track);
      if (!isRetry && songKey !== lastSignalledSongKey) {
        recordRecommendationSignal({ type: 'play', track });
        lastSignalledSongKey = songKey;
        finishedSongKey = null;
      } else if (!isRetry && songKey && songKey === finishedSongKey) {
        recordRecommendationSignal({ type: 'repeat', track });
        finishedSongKey = null;
      }
      return { success: true, mediaType: requestedMediaType, chainId };
    } catch (err) {
      if (generation !== loadGenerationRef.current || !isCurrentChain()) {
        // Stale chain/generation: log the evidence only. Searching
        // for another clip, restoring audio or touching the current
        // playback from here is exactly the late-timeout failure
        // that interrupted already-restored audio.
        // Log BEFORE returning superseded: a real native clip failure
        // landing after a newer load took over used to vanish silently,
        // taking its nativeLog (the only evidence) with it.
        if (requestedMediaType === 'video') {
          logEvent('PLAYER', 'Videoclipe falhou no player', {
            level: 'error',
            durationMs: elapsedSince(loadStartedAtMono),
            detail: {
              code: err.diagnostic?.code || err.code || 'UNKNOWN',
              httpStatus: err.httpStatus || null,
              stage: err.stage || 'native',
              superseded: true,
              // Array of the last 12 lines: diagnostics sanitize cuts a
              // string at 400 chars but keeps up to 12 array items.
              nativeLog: String(err.nativeLog || err.diagnostic?.nativeLog || '').split(' | ').filter(Boolean).slice(-12),
            },
          });
        }
        return supersededResult(chainId);
      }
      // An empty-shell err.diagnostic must not shadow the real
      // code/native evidence riding on err itself.
      const diagnostic = hasDiagnosticEvidence(err.diagnostic)
        ? err.diagnostic
        : createStreamDiagnostic(err, {
          stage: 'PLAYER_LOAD',
          source: requestedMediaType === 'video' ? 'EXOPLAYER_OKHTTP' : 'MEDIA_SERVICE',
          mediaType: requestedMediaType,
          retryAttempt,
          retryPerformed: isRetry,
          cacheInvalidated: opts.cacheInvalidated,
        });
      const attempts = [...(opts.attempts || []), diagnostic];
      if (requestedMediaType === 'video') {
        logEvent('PLAYER', diagnostic.code === 'STREAM_VIDEO_NOT_FOUND'
          ? 'Música sem videoclipe oficial; áudio continua'
          : 'Videoclipe falhou no player', {
          level: diagnostic.code === 'STREAM_VIDEO_NOT_FOUND'
            ? 'warn' : 'error',
          durationMs: elapsedSince(loadStartedAtMono),
          detail: {
            code: diagnostic.code || err.code || 'UNKNOWN',
            category: diagnostic.category || null,
            extractionAttempts: diagnostic.extractionAttempts || [],
            httpStatus: getHttpStatus(diagnostic) || err.httpStatus || null,
            stage: err.stage || 'native',
            // Native stages (video-surface/adaptive/mediaFailed),
            // sanitized natively: no URLs/headers/cookies/tokens.
            // Array of the last 12 lines: diagnostics sanitize cuts a
            // string at 400 chars but keeps up to 12 array items.
            nativeLog: String(err.nativeLog || err.diagnostic?.nativeLog || '').split(' | ').filter(Boolean).slice(-12),
          },
        });
      }
      if (requestedMediaType === 'video' && videoResolution?.videoId && diagnostic.code !== 'CANCELLED') {
        const rejectedByPlayer = ['PLAYER_LOAD_ERROR', 'PLAYER_LOAD_TIMEOUT'].includes(err.code) || isForbiddenPlayerError(diagnostic);
        const localAvailable = YtDlpBridge.isAvailable();
        // Fast local alternative first: same clip, alternate
        // extraction client/format (ANDROID_VR muxed MP4 instead of
        // the rejected VISIONOS HLS; a fresh client rotation after a
        // PYTHON_ERROR/antibot extraction failure). The old ladder
        // went straight to the remote Lavalink server and waited its
        // full 30s timeout mid-flip; remote is now only for builds
        // without local extraction.
        const extractionFailed = !videoStream?.success;
        // Windows MP4: exactly one recovery for the failures a
        // different height/client can plausibly fix -- an expired
        // signed URL (403/410 from the native Range proxy), a
        // decode rejection of the delivered MP4 (element code3/4),
        // a remux/FFmpeg or Windows format/stream failure, a
        // network failure during extraction, or the codec guard
        // rejecting the delivered format (see
        // isWindowsVideoRecoveryError; FFMPEG_*/WINDOWS_*/NETWORK
        // included). Extraction-stage failures count too: they
        // used to return straight to audio because videoStream
        // had not succeeded yet. Fresh extraction of the SAME
        // clip (counterpart identity and excludedVideoId
        // preserved, never a new search) at 720p,
        // muxed-preferred, with every cached copy invalidated;
        // alternateVideo bars a second recovery, and any other
        // failure keeps the one-attempt containment and returns
        // to audio.
        if (Platform.OS === 'windows' && localAvailable
            && isWindowsVideoRecoveryError(diagnostic, err)
            && !opts.alternateVideo) {
          invalidateStreamCache(videoResolution.uri, 'video');
          clearPrefetchState(track, 'video');
          logEvent('PLAYER', 'Videoclipe recusado; tentando o mesmo clipe em 720p', {
            level: 'warn',
            detail: { code: diagnostic.code, httpStatus: getHttpStatus(diagnostic) || err.httpStatus || null },
          });
          return await loadAndPlay(track, 'video', {
            retry: true, alternateVideo: true,
            excludedVideoId: opts.excludedVideoId,
            autoplay: opts.autoplay === true,
            directVideo: opts.directVideo,
            newPlayInstance: opts.newPlayInstance === true,
            attempts, cacheInvalidated: true, _chainId: chainId,
          });
        }
        if (Platform.OS !== 'windows' && localAvailable && !opts.alternateVideo && !opts.remoteVideo
            && ((videoStream?.success && rejectedByPlayer)
              || (extractionFailed && ALTERNATE_VIDEO_CODES.has(diagnostic.code)))) {
          invalidateStreamCache(videoResolution.uri, 'video');
          // The prefetched copy of this clip is the rejected source:
          // drop it so the next flip does not replay the same failure.
          clearPrefetchState(track, 'video');
          logEvent('PLAYER', 'Tentando videoclipe com cliente/formato local alternativo', {
            level: 'warn',
            detail: { code: diagnostic.code, category: diagnostic.category || null, rejectedByPlayer },
          });
          return await loadAndPlay(track, 'video', {
            retry: true, alternateVideo: true,
            excludedVideoId: opts.excludedVideoId,
            autoplay: opts.autoplay === true,
            directVideo: opts.directVideo,
            newPlayInstance: opts.newPlayInstance === true,
            attempts, cacheInvalidated: true, _chainId: chainId,
          });
        }
        if (!localAvailable && videoStream?.success && rejectedByPlayer
            && Platform.OS !== 'windows' && !opts.remoteVideo && videoStream.source !== 'remote-server') {
          invalidateStreamCache(videoResolution.uri, 'video');
          return await loadAndPlay(track, 'video', {
            retry: true, remoteVideo: true,
            excludedVideoId: opts.excludedVideoId,
            autoplay: opts.autoplay === true,
            directVideo: opts.directVideo,
            newPlayInstance: opts.newPlayInstance === true,
            attempts, cacheInvalidated: true, _chainId: chainId,
          });
        }
      }

      if (requestedMediaType === 'audio' && isRetryablePlayerLoadError(diagnostic)
          && retryAttempt < MAX_LOAD_ATTEMPTS && track?.uri) {
        // The player refused the signed URL (often with no HTTP status at
        // all on Windows). Recover silently: invalidate every cached copy,
        // re-extract a fresh URL, and on the last attempt force the
        // alternate extraction client, whose format/CDN host differ.
        hasRetriedRef.current = retryAttempt;
        invalidateStreamCache(track.uri, requestedMediaType);
        invalidateActiveStream('audio');
        logEvent('PLAYER', `Recuperando reprodução: tentativa ${retryAttempt + 1}/${MAX_LOAD_ATTEMPTS}`, {
          level: 'warn',
          detail: { code: diagnostic.code, httpStatus: getHttpStatus(diagnostic) || null, alternateClient: retryAttempt + 1 >= MAX_LOAD_ATTEMPTS },
        });
        await new Promise((resolve) => setTimeout(resolve, 350 * retryAttempt));
        if (generation !== loadGenerationRef.current || !isCurrentChain()) return supersededResult(chainId);
        return await loadAndPlay(track, requestedMediaType, {
          retry: true,
          retryAttempt: retryAttempt + 1,
          attempts,
          cacheInvalidated: true,
          alternateClient: retryAttempt + 1 >= MAX_LOAD_ATTEMPTS,
          // Never sounded: retry at the position captured at
          // swap time, not the click position in
          // opts.startPositionMs, and mark it captured so the
          // retry does not re-read a possibly reset status.
          startPositionMs: !audioLoadSounded && audioAttemptPositionMs != null
            ? audioAttemptPositionMs : opts.startPositionMs,
          attemptPositionCaptured: !audioLoadSounded
            && audioAttemptPositionMs != null,
          shouldPlay: opts.shouldPlay,
          instrumentalSwitch: opts.instrumentalSwitch,
          newPlayInstance: opts.newPlayInstance === true,
          _chainId: chainId,
        });
      }

      // Instrumental source failed every attempt: the original
      // version returns instead of the music ending on a fan
      // upload's refusal. Only when this load actually
      // attempted the instrumental source: not-found already
      // played the original through its own ladder above, and
      // recovering here ran that ladder a second time. The
      // position is the attempt position captured at swap
      // time (the sounding original's position when the
      // instrumental load began, 0 on an advance) -- never
      // the click position the search had already played
      // past, and never positionRef, which still holds the
      // PREVIOUS track's position on an advance and used to
      // drop the original mid-song. Only a load that itself
      // sounded recovers at its own current position.
      if (requestedMediaType === 'audio' && instrumentalAttempted
          && opts.instrumentalBypass !== true && isCurrentChain()) {
        const recoveryPositionMs = audioLoadSounded
          ? (getPlaybackStatus().isLoaded
            ? getPlaybackStatus().position || 0
            : positionRef.current ?? audioAttemptPositionMs
              ?? opts.startPositionMs ?? 0)
          : audioAttemptPositionMs ?? opts.startPositionMs ?? 0;
        const recovered = await loadAndPlay(track, 'audio', {
          retry: true, instrumentalBypass: true, _chainId: chainId,
          newPlayInstance: opts.newPlayInstance === true,
          startPositionMs: recoveryPositionMs,
          shouldPlay: desiredPlayingRef.current,
        });
        if (!isCurrentChain()) return supersededResult(chainId);
        if (recovered?.success) {
          setError('Instrumental indisponível agora; tocando a original.');
          setTimeout(() => setError((prev) => (prev && prev.includes('instrumental') || prev && prev.includes('Instrumental') ? null : prev)), 6000);
          return { success: false, mediaType: 'audio', reason: 'instrumental-failed-original-restored', diagnostic, chainId };
        }
        return recovered || { success: false, mediaType: 'audio', reason: 'instrumental-and-original-failed', diagnostic, chainId };
      }

      // FALLBACK: If switching to VIDEO failed, try going back to AUDIO.
      // This avoids leaving the Player without media when the video is not found.
      const preservedEngineTrack = getCurrentTrack();
      const audioVersionId = audioIdentityVideoId(track);
      // The preserved source only counts as "the audio version"
      // when it IS that version. A direct clip track whose
      // engine source is the clip itself was preserved and
      // labelled audio while the videoclip's own audio kept
      // sounding (Davi 2026-12-28); with an official audio
      // counterpart known, fall through to the reload below,
      // which loads the studio audio. Without one, the clip's
      // audio is the only audio there is -- preserved, but the
      // diagnostic says so honestly.
      const soundingAudioId = getActiveAudioSource(track)?.videoId
        || null;
      const preservedIsClipAudio = Boolean(audioVersionId)
        && trackVideoId(track) !== audioVersionId
        && soundingAudioId !== audioVersionId;
      // Davi's narrow exception (2026-12-29): only when the clip
      // really failed and no official ATV counterpart is known,
      // search the studio version. The clip that failed is the
      // track itself (direct clip / OMV queue slot without type
      // stamps -- the BTS 2.0 escape, where clipAudioOnly read
      // false and the OMV's own audio was labelled "versão de
      // áudio"). With a counterpart, or an ATV slot whose clip
      // is the counterpart, the audio identity is already studio
      // and nothing is searched.
      const failedClipId = videoResolution?.videoId || trackVideoId(track);
      const needsStudioSearch = requestedMediaType === 'video'
        && diagnostic.code !== 'STREAM_VIDEO_NOT_FOUND'
        && !officialAudioCounterpart(track)
        && Boolean(failedClipId)
        && failedClipId === trackVideoId(track);
      const studio = needsStudioSearch && isCurrentChain()
        ? await findStudioAudioForFailedClip(track).catch(() => null)
        : null;
      if (!isCurrentChain()) return supersededResult(chainId);
      const fallbackTrack = studio ? {
        ...track,
        musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
        counterpart: {
          videoId: studio.videoId,
          musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
          durationMs: studio.durationSeconds > 0
            ? studio.durationSeconds * 1000 : 0,
          artworkUrl: studio.artworkUrl || null,
        },
      } : track;
      const clipAudioOnly = needsStudioSearch
        ? !studio
        : isDirectClipTrack(track) && !officialAudioCounterpart(track);
      if (requestedMediaType === 'video' && isCurrentChain() && !studio
          && (Platform.OS !== 'windows' || !videoSourceApplied)
          && preservedEngineTrack?.uri === track?.uri
          && getPlaybackStatus().isLoaded
          && !preservedIsClipAudio) {
        // Android has separate audio/video players: audio really is
        // still loaded. Windows has ONE native engine, but when the
        // flip failed during clip search/extraction no video source
        // was ever handed to it, so the audio is equally untouched:
        // preserve it (same track, position and queue) instead of
        // reloading the same song over itself. Only a source that
        // was actually applied needs the reload restoration below.
        modeSwitchSeekRef.current = null;
        setVideoSource(null); setMediaType('audio'); mediaTypeRef.current = 'audio';
        setIsPlaying(getPlaybackStatus().isPlaying === true);
        isPlayingRef.current = getPlaybackStatus().isPlaying === true;
        logEvent('PLAYER', 'Videoclipe falhou; áudio atual preservado sem recarregar', {
          level: 'warn',
          detail: { code: diagnostic.code, category: diagnostic.category || null, videoSourceApplied },
        });
        if (diagnostic.code === 'STREAM_VIDEO_NOT_FOUND') {
          setErrorDiagnostic(null);
          setError(diagnostic.message);
        } else {
          showRecoveredVideoFallback(diagnostic, clipAudioOnly, attempts);
        }
        tripBreakerOnDefinitiveClipFailure(diagnostic, err);
        return { success: false, mediaType: 'audio', reason: 'video-failed-audio-preserved', diagnostic, preservedAudio: true, chainId };
      }
      if (requestedMediaType === 'video' && isCurrentChain()) {
        console.log(`[MODE SWITCH] Video failed — attempting audio fallback`);
        console.log(`[MODE SWITCH] Step: ${diagnostic?.code || 'UNKNOWN'}`);
        console.log(`[MODE SWITCH] Error: ${diagnostic?.message || err?.message}`);
        try {
          // Failed flip never advances/loses queue or position:
          // reload THIS track's audio at the aligned position.
          // retry:true keeps this inside the same chain/track: no
          // lyrics/cover re-search, no duplicate play signal.
          const pendingSeek = modeSwitchSeekRef.current;
          modeSwitchSeekRef.current = {
            positionMs: videoFallbackPositionMs({
              pendingSeekPositionMs: pendingSeek?.audioPositionMs
                ?? pendingSeek?.positionMs ?? null,
              autoplay: opts.autoplay === true,
              sameEngineTrack: sameEngineTrackAtLoadStart,
              currentPositionMs: positionRef.current ?? 0,
            }),
            shouldPlay: pendingSeek?.shouldPlay ?? desiredPlayingRef.current,
          };
          if (studio?.durationSeconds > 0
              && modeSwitchSeekRef.current.positionMs > 0) {
            // No segmentMap for a searched pair: same position,
            // clamped inside the studio duration.
            modeSwitchSeekRef.current.positionMs = Math.min(
              modeSwitchSeekRef.current.positionMs,
              Math.max(0, studio.durationSeconds * 1000 - 1000));
          }
          setVideoSource(null);
          const recovered = await loadAndPlay(fallbackTrack, 'audio', {
            retry: true, _chainId: chainId,
            newPlayInstance: opts.newPlayInstance === true,
          });
          if (!isCurrentChain()) return supersededResult(chainId);
          if (recovered?.success) {
            setMediaType('audio');
            mediaTypeRef.current = 'audio';
            if (diagnostic.code === 'STREAM_VIDEO_NOT_FOUND') {
              setErrorDiagnostic(null);
              setError(diagnostic.message);
            } else {
              showRecoveredVideoFallback(diagnostic, clipAudioOnly, attempts);
            }
            tripBreakerOnDefinitiveClipFailure(diagnostic, err);
            return { success: false, mediaType: 'audio', reason: 'video-failed-audio-restored', diagnostic, chainId };
          }
          return recovered || { success: false, mediaType: 'audio', reason: 'video-and-audio-failed', diagnostic, chainId };
        } catch (audioErr) {
          console.error(`[MODE SWITCH] Audio fallback also failed: ${audioErr?.message}`);
        }
      }

      const finalDiagnostic = withRetryContext(diagnostic, {
        attempts,
        retryAttempt,
        retryPerformed: isRetry,
        cacheInvalidated: opts.cacheInvalidated,
      });
      console.error(`[PLAYER] erro modo=${requestedMediaType} id=${track?.id || track?.videoId || ''} code=${finalDiagnostic.code}`);
      console.error(`[MODE SWITCH] FAILED: ${requestedMediaType.toUpperCase()}`);
      console.error(`[MODE SWITCH] Error: ${finalDiagnostic.message}`);
      logEvent('PLAYER', `Falha ao carregar (${requestedMediaType}): ${finalDiagnostic.code || 'UNKNOWN'}`, {
        level: 'error',
        durationMs: elapsedSince(loadStartedAtMono),
        detail: {
          retryAttempt,
          httpStatus: getHttpStatus(finalDiagnostic) || null,
          cacheInvalidated: opts.cacheInvalidated === true,
          // Native engine evidence, never an empty shell: code,
          // stage and exit/HRESULT from the diagnostic itself.
          code: finalDiagnostic.code || err.code || 'UNKNOWN',
          category: finalDiagnostic.category || null,
          stage: finalDiagnostic.stage || err.stage || null,
          source: finalDiagnostic.source || null,
          exceptionClass: finalDiagnostic.exceptionClass || null,
          extractionAttempts: finalDiagnostic.extractionAttempts || [],
          engine: finalDiagnostic.engine || err.diagnostic?.engine || null,
          engineStage: finalDiagnostic.engineStage || err.diagnostic?.stage || null,
          nativeCode: finalDiagnostic.nativeCode ?? err.diagnostic?.nativeCode ?? null,
          nativeHr: finalDiagnostic.nativeHr ?? err.diagnostic?.nativeHr ?? null,
          // Same last-12-lines array as the videoclip failure log, so
          // the native evidence survives the 400-char sanitize.
          nativeLog: String(err.nativeLog || finalDiagnostic.nativeLog
            || err.diagnostic?.nativeLog || '')
            .split(' | ').filter(Boolean).slice(-12),
        },
      });
      if (requestedMediaType === 'video') {
        tripBreakerOnDefinitiveClipFailure(finalDiagnostic, err);
      }
      showPlaybackDiagnostic(finalDiagnostic);
      // If loading failed, clear the pending mode-switch seek
      // so it is not applied to a future unrelated load.
      if (modeSwitchSeekRef.current && generation === loadGenerationRef.current) {
        console.log('[MODE SWITCH] Load failed — clearing pending seek');
        modeSwitchSeekRef.current = null;
      }
      return { success: false, mediaType: mediaTypeRef.current, reason: 'load-failed', diagnostic: finalDiagnostic, chainId };
    } finally {
      // Loading clears when this load is the current generation
      // or when the whole chain unwound (clip -> alternate ->
      // studio fallback): a generation bump without a load
      // behind it must not strand "Preparando URL do áudio…"
      // over audio already playing (Davi, 0.4.73Testing).
      settleLoading();
      // Only the current generation prepares the next overlap;
      // a superseded load must not prepare over the new load's
      // cancel. prepareAudioTransition itself cancels stale
      // pairs when the next track/URL is unavailable.
      if (generation === loadGenerationRef.current
        && mediaTypeRef.current === 'audio') {
        void prepareAudioTransition({ reason: 'load-finished' });
        // Detached advances have no Player effect: prepare the
        // current/next instrumental here too. Never after a
        // video load: instrumental turns off on flip success
        // (handleMediaTypeChange), and preparing here would
        // compete with the clip on the single bridge.
        if (requestedMediaType !== 'video') {
          prepareInstrumentalWindow();
        }
      }
    }
  };

  // Controls called by RemoteControlProvider. Visibility is exposed
  // by ref so OK reveals the HUD without depending on an intermediate render.
  const togglePlayPause = useCallback(async () => {
    touchVisibleControls();
    // During loading/preparation the media is not ready to
    // toggle play/pause; the button stays FOCUSABLE, but the action is safe.
    if (isLoadingRef.current) return;
    // Decide from the user's intent, not the last status sample:
    // a stale isPlaying=false sample while audio sounds made every
    // press "resume" instead of pausing (TiVo, 2027-01-01).
    const playingNow = desiredPlayingRef.current !== false;
    desiredPlayingRef.current = !playingNow;
    audioTransitionRef.current.notePlayback(desiredPlayingRef.current);
    if (!playingNow && !audioTransitionRef.current.isActive()) {
      // Resuming at the very end must advance once, never restart the
      // finished track (native play-after-end replays from 0 on both
      // ExoPlayer and MediaPlayer). While that advance is in flight,
      // extra toggles are ignored instead of reviving the old track.
      if (finishAdvanceInFlightRef.current) return;
      if (isAtTrackEnd(positionRef.current, duration || lastKnownDurationMs)) {
        if (advanceAfterFinishRef.current()) return;
        // Advance already settled on this same track (playlist end or no
        // next found): an explicit press now replays it from the start.
        clearFinishGuard();
        // A manual replay is a new physical play: count it
        // (the flip/retry session key would otherwise dedupe
        // it against the play that just finished).
        playEpochRef.current += 1;
        if (currentTrackRef.current) {
          reportPlayOnce(currentTrackRef.current,
            mediaTypeRef.current,
            mediaTypeRef.current === 'video'
              ? (videoSource?.counterpartVideoId
                || currentTrackRef.current.clipVideoId || null)
              : null);
        }
        if (mediaTypeRef.current === 'video') {
          await videoRef.current?.setPositionAsync(0).catch(() => {});
        } else {
          await seekTo(0).catch(() => {});
          await reprepareAudioTransitionAfterSeek().catch(() => {});
        }
        positionRef.current = 0;
        setPosition(0);
      }
    }
    if (mediaTypeRef.current === 'video') {
      const currentVideo = videoRef.current;
      try {
        if (playingNow) {
          if (currentVideo) await currentVideo.pauseAsync();
        } else if (currentVideo) {
          await currentVideo.playAsync();
        }
      } catch (error) {
        showPlaybackDiagnostic(createStreamDiagnostic(error, {
          stage: 'PLAYER_PLAY',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: 'video',
          streamDiagnostics: getCurrentStreamDiagnostics(),
          range: null,
        }));
      }
    } else if (playingNow) {
      const pauseResult = await pauseAudio();
      if (!pauseResult?.success) {
        showPlaybackDiagnostic(pauseResult.diagnostic
          || createStreamDiagnostic(pauseResult, {
            stage: 'PLAYER_PAUSE', mediaType: 'audio',
          }));
      }
    } else {
      const result = await resumeAudio();
      if (!result?.success) {
        const diagnostic = result?.diagnostic || createStreamDiagnostic(result || { code: 'PLAYER_RESUME_ERROR' }, {
          stage: 'PLAYER_RESUME',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: 'audio',
        });
        if (isRetryablePlayerLoadError(diagnostic) && !(hasRetriedRef.current >= MAX_LOAD_ATTEMPTS - 1) && currentTrackRef.current?.uri) {
          // playAsync() can fail after a long pause (URL expired while
          // paused): re-extract through the same recovery ladder.
          hasRetriedRef.current = (Number(hasRetriedRef.current) || 0) + 1;
          invalidateStreamCache(currentTrackRef.current.uri, 'audio');
          invalidateActiveStream('audio');
          await loadAndPlay(currentTrackRef.current, 'audio', {
            retry: true,
            retryAttempt: hasRetriedRef.current + 1,
            attempts: [diagnostic],
            cacheInvalidated: true,
            alternateClient: hasRetriedRef.current + 1 >= MAX_LOAD_ATTEMPTS,
          });
        } else {
          showPlaybackDiagnostic(withRetryContext(diagnostic, { attempts: [diagnostic] }));
        }
      }
    }
  }, [touchVisibleControls, showPlaybackDiagnostic, duration, clearFinishGuard, reprepareAudioTransitionAfterSeek, videoSource]);

  /**
   * Load a queue slot in the sticky session mode (items 6,
   * 73-78): video intent presents the clip when the slot has
   * one (counterpart or own OMV identity), otherwise that
   * track falls back to audio WITHOUT demoting the intent.
   * A load that fails outright reverts queue index/identity
   * to the previous slot instead of persisting a wrong index.
   */
  const loadQueueTrack = async (track, index, opts = {}) => {
    const previousIndex = queueIndexRef.current;
    const previousTrack = currentTrackRef.current;
    const mode = preferredQueueMediaType(
      track, desiredMediaTypeRef.current,
      { instrumental: isInstrumentalMode() });
    // Session breaker (Davi, 2026-12-29): after one definitive
    // clip failure the following tracks settle straight into
    // audio -- no clip extraction, no repeated notice. The
    // sticky video intent is NOT demoted; a manual click, a
    // loaded clip, login change or restart rearms the route.
    const breakerOpen = mode === 'video' && clipBreakerOpen();
    // A known official counterpart extracts on advance even
    // without a cached stream: requiring the cache settled
    // the next track in audio (flash + lost clip intent)
    // although the pair was already delivered.
    const canVideo = mode === 'video' && !breakerOpen
      && (isDirectClipTrack(track) || getCachedVideoSource(track)
        || officialClipCounterpart(track));
    if (mode === 'video' && !canVideo) {
      logEvent('PLAYER', breakerOpen
        ? 'Disjuntor do videoclipe aberto; faixa assenta direto no áudio'
        : 'Modo vídeo mantido; faixa sem clipe toca em áudio', {
        detail: { index, title: track?.title || '' },
      });
    }
    let loadTrack = track;
    if (breakerOpen && isDirectClipTrack(track)
        && !officialAudioCounterpart(track)) {
      // Converted by the breaker without trying the clip: the
      // authorized studio search (Davi's exception) applies as
      // the track settles in audio, so it plays the studio
      // version, never the clip's own audio labelled as audio.
      const studio = await findStudioAudioForFailedClip(track)
        .catch(() => null);
      if (studio) {
        loadTrack = {
          ...track,
          musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
          counterpart: {
            videoId: studio.videoId,
            musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
            durationMs: studio.durationSeconds > 0
              ? studio.durationSeconds * 1000 : 0,
            artworkUrl: studio.artworkUrl || null,
          },
        };
      }
    }
    queueIndexRef.current = index;
    setQueueIndex(index);
    // Crossfade off: the next track was preloaded by the queue
    // prefetch window; advance directly without the preparing
    // screen. Crossfade on keeps its frozen promotion path.
    const transitionSettings = await getPlayerSettings().catch(() => null);
    const result = await loadAndPlay(loadTrack, canVideo ? 'video' : 'audio', {
      autoplay: true,
      directVideo: canVideo && isDirectClipTrack(track),
      queueAdvance: true,
      transitionMode: transitionSettings?.audioTransitionMode || null,
      ...opts,
    });
    const failedOutright = result?.success === false
      && ['load-failed', 'video-and-audio-failed',
        'instrumental-and-original-failed'].includes(result.reason);
    if (failedOutright && previousTrack
        && queueIndexRef.current === index) {
      queueIndexRef.current = previousIndex;
      setQueueIndex(previousIndex);
      currentTrackRef.current = previousTrack;
      setCurrentTrack(previousTrack);
      rememberPlaybackTrack(previousTrack);
      // Lyrics/cover were already re-requested for the failed
      // track (onTrackSelected fires at load start): point them
      // back at the identity now shown.
      Promise.resolve(onTrackSelected?.(previousTrack)).catch(() => {});
      // Coherent error state: identity reverts, but the failed
      // load already replaced/stopped the engine source (or the
      // previous track had ended), so showing the previous
      // track as still playing -- pause icon, advancing clock,
      // its old position -- over the error panel was a lie.
      // Reflect the engine truth: only a previous track the
      // engine still holds loaded (extraction failed before
      // any swap) keeps its playing state/position; otherwise
      // stopped at 0 with the diagnostic already shown by
      // loadAndPlay left standing. Sticky mode intent is NOT
      // demoted; presentation returns to audio (no clip
      // surface survived the failed load).
      const engineTrack = getCurrentTrack();
      const engineStatus = getPlaybackStatus();
      const previousStillLoaded = engineStatus?.isLoaded === true
        && engineTrack?.uri
        && engineTrack.uri === previousTrack.uri;
      setVideoSource(null);
      mediaTypeRef.current = 'audio';
      setMediaType('audio');
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);
      if (previousStillLoaded) {
        const playing = engineStatus.isPlaying === true;
        desiredPlayingRef.current = playing;
        isPlayingRef.current = playing;
        setIsPlaying(playing);
        positionRef.current = engineStatus.position || 0;
        setPosition(engineStatus.position || 0);
        if (engineStatus.duration > 0) {
          lastKnownDurationMs = engineStatus.duration;
          setDuration(engineStatus.duration);
        }
      } else {
        desiredPlayingRef.current = false;
        isPlayingRef.current = false;
        setIsPlaying(false);
        positionRef.current = 0;
        setPosition(0);
        const previousDuration = parseTrackDurationMs(previousTrack);
        if (previousDuration > 0) {
          lastKnownDurationMs = previousDuration;
          setDuration(previousDuration);
        }
        if (playbackClockRef) {
          playbackClockRef.current = {
            pos: 0, at: monotonicNowMs(), playing: false,
            durationMs: previousDuration > 0
              ? previousDuration : lastKnownDurationMs,
          };
        }
      }
      logEvent('PLAYER', 'Carga da fila falhou; índice revertido', {
        level: 'warn',
        detail: {
          from: index, to: previousIndex, reason: result.reason,
          previousStillLoaded,
        },
      });
    }
    return result;
  };

  const next = useCallback(async (options = {}) => {
    const origem = options?.source || 'manual';
    // The queue never moves mid-flip: a next landing while the clip is
    // still loading superseded the flip load and skipped the track.
    if (modeSwitchingRef.current) {
      logEvent('PLAYER', 'Próxima ignorada durante troca de modo', {
        level: 'warn', detail: { origem },
      });
      return;
    }
    // Skip during a running crossfade completes the
    // transition: the user lands on the incoming track instead of
    // skipping past it. Before it starts, the normal next below
    // runs and loadAndPlay cancels the prepared overlap.
    if (audioTransitionRef.current.isActive()) {
      if (!(lyricsVisibleRef.current && !controlsVisibleRef.current)) touchVisibleControls();
      await audioTransitionRef.current.skip();
      return;
    }
    logEvent('PLAYER', 'Próxima faixa solicitada', {
      detail: { origem, automatic: options?.automatic === true },
    });
    // A manual next during the automatic end-of-track advance would skip
    // two tracks; the advance itself passes { automatic: true }.
    if (finishAdvanceInFlightRef.current && options?.automatic !== true) return;
    if (!(lyricsVisibleRef.current && !controlsVisibleRef.current)) touchVisibleControls();
    const current = currentTrackRef.current;
    const position = positionRef.current || 0;
    if (current && recommendationSongKey(current) !== finishedSongKey &&
        position < 30000 && (!lastKnownDurationMs || position < lastKnownDurationMs * 0.5)) {
      recordRecommendationSignal({ type: 'skip', track: current });
    }
    let idx = queueIndexRef.current;
    let q = queueRef.current;
    if (idx >= q.length - 1) {
      // A playlist ends exactly at the last track, without adding
      // external recommendations or showing an empty-queue error.
      if (playlistQueueRef.current) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        clearControlsTimer();
        return;
      }
      // Queue at the end: generate new recommendations BEFORE stopping — the
      // Player never freezes just because the queue ended.
      const added = await maybeExtendQueue({ force: true });
      q = queueRef.current;
      if (added <= 0 && queueIndexRef.current >= q.length - 1) {
        // A second attempt covers sources that had not been used yet.
        const second = await maybeExtendQueue({ force: true });
        q = queueRef.current;
        if (second <= 0 && queueIndexRef.current >= q.length - 1) {
          setError('Não foi possível encontrar mais músicas para continuar a fila.');
          return;
        }
      }
      idx = queueIndexRef.current;
      q = queueRef.current;
      if (idx >= q.length - 1) return;
    }
    const nextIndex = idx + 1;
    await loadQueueTrack(q[nextIndex], nextIndex,
      { newPlayInstance: true });
    scheduleQueuePrefetch();
  }, [touchVisibleControls, maybeExtendQueue]);

  // Claim the finish exactly once, then advance. Returns false when this
  // load already advanced (duplicate didJustFinish / pause-resume at end).
  advanceAfterFinishRef.current = () => {
    // Only a natively confirmed crossfading transition owns the
    // end of the outgoing track. Preparing/planned/fallback
    // never suppress: the normal advance below runs instead.
    if (audioTransitionRef.current.shouldSuppressFinish()) return false;
    if (modeSwitchingRef.current) return false;
    if (!finishGuardRef.current.claim(finishKey())) return false;
    playEpochRef.current += 1;
    finishAdvanceInFlightRef.current = true;
    next({ automatic: true, source: 'auto-finish' })
      .catch(() => {})
      .finally(() => { finishAdvanceInFlightRef.current = false; });
    return true;
  };

  const previous = useCallback(async () => {
    if (modeSwitchingRef.current) {
      logEvent('PLAYER', 'Anterior ignorada durante troca de modo', { level: 'warn' });
      return;
    }
    // A sounding fade cannot be cancelled in the engine: seeking
    // to 0 / loading the previous track here was overridden by
    // promotion seconds later. It lasts only the fade duration.
    if (audioTransitionRef.current.isActive()) {
      logEvent('PLAYER', 'Anterior ignorada durante transição de áudio', { level: 'warn' });
      return;
    }
    touchVisibleControls();
    const pos = positionRef.current;
    const idx = queueIndexRef.current;
    const q = queueRef.current;
    if (pos > 3000) {
      clearFinishGuard();
      if (currentTrackRef.current) recordRecommendationSignal({ type: 'repeat', track: currentTrackRef.current });
      // Restarting the same slot by hand is a new play.
      playEpochRef.current += 1;
      if (currentTrackRef.current) {
        reportPlayOnce(currentTrackRef.current,
          mediaTypeRef.current,
          mediaTypeRef.current === 'video'
            ? (videoSource?.counterpartVideoId
              || currentTrackRef.current.clipVideoId || null)
            : null);
      }
      if (mediaTypeRef.current === 'video') {
        if (videoRef.current) await videoRef.current.setPositionAsync(0);
      } else {
        const result = await seekTo(0);
        if (!result?.success) showPlaybackDiagnostic(result.diagnostic || createStreamDiagnostic(result, {
          stage: 'PLAYER_SEEK',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: 'audio',
        }));
        else await reprepareAudioTransitionAfterSeek().catch(() => {});
      }
    } else if (idx > 0) {
      const previousIndex = idx - 1;
      await loadQueueTrack(q[previousIndex], previousIndex,
        { newPlayInstance: true });
      scheduleQueuePrefetch();
    }
  }, [touchVisibleControls, clearFinishGuard, reprepareAudioTransitionAfterSeek, videoSource]);

  statusHandlerRef.current = (status) => {
    // Transition events advance identity on completion (no
    // reload: the incoming deck is already playing). The sample
    // itself is still published below so position/duration are
    // the incoming track's real ones, never zeroed.
    const transitionCompletedNow =
      audioTransitionRef.current.handleStatus(status);
    // The sample carrying completion still describes the outgoing
    // track (end position/duration): publishing it flashed the
    // old end / 0:00 over the promoted track. The next sample is
    // the incoming track's real one.
    if (transitionCompletedNow) return;
    audioTransitionRef.current.notePlayback(status.isPlaying === true);
    // Successful playback clears a stale playback error box: a
    // transient failure that recovered (retry, next track,
    // crossfade promotion) must not keep showing while the
    // music plays normally. Notices without a diagnostic
    // (clip not found, queue end) and other-mode diagnostics
    // (failed flip over preserved audio) stay.
    if (status.isLoaded && status.isPlaying && errorDiagnostic
      && desiredPlayingRef.current !== false
      && (!errorDiagnostic.mediaType
        || errorDiagnostic.mediaType === mediaTypeRef.current)) {
      setErrorDiagnostic(null);
      setError(null);
    }
    // isLoaded+error is a failure, not a sample (item 86); a
    // status without mediaType is attributed by generation
    // (item 87) instead of defaulting to audio.
    const statusClass = classifyPlaybackStatus(status, {
      currentMediaType: mediaTypeRef.current,
      modeSwitching: modeSwitchingRef.current,
      pendingVideoLoad: Boolean(pendingVideoLoadRef.current),
      videoLoadGeneration: videoSource?.loadGeneration ?? null,
    });
    if (status.isLoaded && statusClass !== 'error') {
      // Loading derives from the real state: the current
      // track/mode proven loaded (playing or paused) with no
      // load in flight clears a stuck loading flag without
      // leaving the Player. A legitimate track change keeps
      // its loading: that load is still in flight.
      if (shouldClearLoadingForStatus({
        isLoading: isLoadingRef.current,
        inFlightCount: loadLoadingTrackerRef.current.inFlightCount(),
        status,
        currentMediaType: mediaTypeRef.current,
        engineTrackUri: getCurrentTrack()?.uri || null,
        currentTrackUri: currentTrackRef.current?.uri || null,
      })) {
        isLoadingRef.current = false;
        setIsLoading(false);
      }
      // Clamp the sample inside its own timeline: a native
      // position past the duration (end overshoot, seek race)
      // must not publish progress over 100% or anchor karaoke
      // beyond the track. Crossfade notePosition keeps the
      // status duration exactly as reported (0 = unknown).
      const statusDurationMs = Math.max(0, status.durationMillis || 0);
      const sampleMs = clampTimelinePositionMs(
        status.positionMillis || 0, statusDurationMs);
      audioTransitionRef.current.notePosition({
        positionMs: sampleMs,
        durationMs: statusDurationMs,
      });
      if (!audioTransitionRef.current.isPrepared()
        && playerSettingsRef.current?.audioTransitionMode
        && playerSettingsRef.current.audioTransitionMode !== 'off'
        && monotonicNowMs() - audioTransitionPrepareAtRef.current >= 1000) {
        audioTransitionPrepareAtRef.current = monotonicNowMs();
        void prepareAudioTransition({ reason: 'status-tick' });
      }
      if (videoSource?.refreshOperationId && videoRefreshLoggedRef.current !== videoSource.refreshOperationId) {
        logEvent('REFRESH', 'URL renovada carregada pelo player de vídeo', { level: 'success', detail: { operationId: videoSource.refreshOperationId, type: 'video', stage: 'used' } });
        videoRefreshLoggedRef.current = videoSource.refreshOperationId;
      }
      positionRef.current = sampleMs;
      // Fresh anchor for karaoke/progress on EVERY native sample
      // (every 50ms), not only the 1s React position publish below:
      // interpolating from a stale anchor made the fill jump in
      // steps instead of flowing like the reference --p.
      if (playbackClockRef) {
        playbackClockRef.current = reanchorPosition(
          playbackClockRef.current, sampleMs, monotonicNowMs(),
          status.isPlaying === true, statusDurationMs,
        );
      }
      const publishNow = monotonicNowMs();
      const lastPublished = lastPublishedPositionRef.current;
      if (!status.isPlaying || status.didJustFinish
        || publishNow - lastPublished.at >= 1000
        || Math.abs(sampleMs - lastPublished.ms) > 1000) {
        lastPublishedPositionRef.current = { at: publishNow, ms: sampleMs };
        setPosition(sampleMs);
      }
      // Samples arrive every 50ms: only publish state that changed, so
      // the anchor stays fresh without 20 React renders/s. A 0
      // duration sample (metadata not probed yet) never collapses
      // a known timeline to 0:00; the positive sample replaces it.
      if (statusDurationMs > 0 && statusDurationMs !== duration) {
        setDuration(statusDurationMs);
      }
      lastKnownDurationMs = statusDurationMs || lastKnownDurationMs;
      if (status.isPlaying !== isPlayingRef.current) setIsPlaying(status.isPlaying);
      isPlayingRef.current = status.isPlaying;
      reportYouTubeHistory(currentTrackRef.current, status);
      // Missed didJustFinish: position reached the real end and
      // stopped while the user intent is playing -> same advance.
      // Manual pause clears desiredPlayingRef, so it never fires
      // for a deliberate pause at the end.
      const missedFinish = !status.didJustFinish && !status.isPlaying &&
        desiredPlayingRef.current && !isLoadingRef.current &&
        !modeSwitchingRef.current && !pendingVideoLoadRef.current &&
        statusDurationMs > 0 &&
        sampleMs >= statusDurationMs - 500 &&
        positionRef.current > 1000;
      if ((status.didJustFinish || missedFinish) && !transitionCompletedNow) {
        if (audioTransitionRef.current.shouldSuppressFinish()) {
          // Outgoing deck finished inside a prepared/running
          // transition: the completed event advances identity.
          logEvent('PLAYER', 'Fim da faixa absorvido pela transição de áudio', {
            detail: {
              mode: playerSettingsRef.current?.audioTransitionMode || null,
              state: audioTransitionRef.current.getState(),
            },
          });
          return;
        }
        // Spurious finish: HLS/DVR clips can report MediaEnded at open
        // (live edge) or on a seek past a not-yet-known duration, and a
        // finish arriving mid-load/mode-switch belongs to the previous
        // source. Advancing then skips to the next song's audio -- the
        // exact flip failure Davi reported. Only a finish at the real
        // end, outside any load/switch, advances the queue.
        const finishDuration = statusDurationMs || lastKnownDurationMs || 0;
        const finishPosition = sampleMs;
        const justFlippedToVideo = mediaTypeRef.current === 'video' &&
          monotonicNowMs() - videoLoadedAtRef.current < 5000;
        // A short clip reaching its real end inside the
        // post-flip window is a real finish (item 88).
        const spuriousFinish = isSpuriousFinish({
          positionMs: finishPosition,
          durationMs: finishDuration,
          isLoading: isLoadingRef.current,
          modeSwitching: modeSwitchingRef.current,
          pendingVideoLoad: Boolean(pendingVideoLoadRef.current),
          justFlippedToVideo,
        });
        if (spuriousFinish) {
          logEvent('PLAYER', 'Fim espúrio ignorado (não avança a fila)', {
            level: 'warn',
            detail: { mediaType: mediaTypeRef.current, positionMs: Math.round(finishPosition), durationMs: Math.round(finishDuration) },
          });
          if (!isLoadingRef.current && !modeSwitchingRef.current && isPlayingRef.current) {
            // Keep the current media going from where it was.
            if (mediaTypeRef.current === 'video') videoRef.current?.playAsync?.().catch(() => {});
            else resumeAudio().catch(() => {});
          }
          return;
        }
        const current = currentTrackRef.current;
        if (current && recommendationSongKey(current) !== finishedSongKey) {
          recordRecommendationSignal({ type: 'complete', track: current });
          finishedSongKey = recommendationSongKey(current);
        }
        // Exactly one advance per finished load, even if pause/resume at
        // the end makes the native player report the finish again.
        setIsPlaying(false);
        isPlayingRef.current = false;
        if (status.durationMillis > 0) {
          positionRef.current = status.durationMillis;
          setPosition(status.durationMillis);
        }
        advanceAfterFinishRef.current();
      }
    } else if (statusClass === 'error') {
      // Only a classified real error drives recovery. An error
      // from the other mode (or mid-flip / while the clip gate
      // is pending) classifies 'ignore' and must not drive this
      // mode's retry ladder; an empty-code diagnostic shell on
      // a healthy sample is not an error at all (0.4.41 loop:
      // it reloaded the audio every ~0.4s with code:"").
      // An empty-shell diagnostic ({}) is truthy but carries no
      // code, so it used to bypass the recovery ladder entirely
      // and surface as a generic PLAYER_LOAD_ERROR with empty
      // native evidence. Rebuild it from the status fields the
      // native layer DID send (errorCode/httpStatus/nativeLog)
      // so a refused URL still renews/alternates as designed.
      // Evidence without a code (empty-code shell carrying
      // only stage/nativeCode:0) is rebuilt too: keeping it
      // logged code:"" and matched no recovery category.
      const diagnostic = hasDiagnosticEvidence(status.diagnostic)
          && status.diagnostic.code
        ? status.diagnostic
        : createStreamDiagnostic({
          code: status.errorCode || status.diagnostic?.code
            || 'PLAYER_LOAD_ERROR',
          message: status.error || status.diagnostic?.message || '',
          error: status.error || '',
          httpStatus: status.httpStatus || 0,
          nativeLog: status.nativeLog || '',
          diagnostic: status.diagnostic || null,
        }, {
          stage: 'PLAYER_LOAD',
          source: 'EXOPLAYER_OKHTTP',
          mediaType: mediaTypeRef.current,
          streamDiagnostics: getCurrentStreamDiagnostics(),
          range: null,
        });
      if (mediaTypeRef.current === 'video' && currentTrackRef.current?.uri) {
        // Error AFTER the clip loaded (item 11): the surface is
        // dead, so recover -- one alternate extraction of the
        // same clip, then aligned audio fallback. The sticky
        // video intent survives either way; manual flip-back is
        // no longer the only escape.
        const track = currentTrackRef.current;
        const recoveryKey = `${queueIndexRef.current}:${track.videoId || track.id || track.uri}`;
        const positionMs = positionRef.current || 0;
        if (videoRecoveryKeyRef.current !== recoveryKey
            && (isWindowsVideoRecoveryError(diagnostic, status)
              || isRetryablePlayerLoadError(diagnostic))) {
          videoRecoveryKeyRef.current = recoveryKey;
          if (videoStreamMediaUrlRef.current) {
            invalidateStreamCache(videoStreamMediaUrlRef.current, 'video');
          }
          clearPrefetchState(track, 'video');
          logEvent('PLAYER', 'Clipe falhou após carregar; tentando recuperação', {
            level: 'warn', detail: { code: diagnostic.code },
          });
          // Resume the recovered clip where it died, not at 0.
          modeSwitchSeekRef.current = {
            audioPositionMs: positionMs,
            shouldPlay: desiredPlayingRef.current,
            offsets: {},
          };
          loadAndPlay(track, 'video', {
            retry: true, alternateVideo: true, cacheInvalidated: true,
            directVideo: isDirectClipTrack(track),
            attempts: [diagnostic],
          });
        } else if (videoFallbackKeyRef.current === recoveryKey) {
          // Same dead clip reporting again after the fallback
          // already landed: reloading the audio here restarted
          // the song on every repeat (0.4.41 loop).
          logEvent('PLAYER', 'Falha repetida do clipe ignorada (áudio já restaurado)', {
            level: 'warn', detail: { code: diagnostic.code },
          });
        } else {
          videoFallbackKeyRef.current = recoveryKey;
          logEvent('PLAYER', 'Clipe falhou após carregar; voltando ao áudio', {
            level: 'warn', detail: { code: diagnostic.code },
          });
          tripBreakerOnDefinitiveClipFailure(diagnostic, status);
          const alignedMs = videoSource?.segmentMap
            ? translateSegmentPositionMs(
              positionMs, videoSource.segmentMap, 'counterpart',
              { replayMs: 2000 })
            : null;
          modeSwitchSeekRef.current = {
            positionMs: alignedMs ?? positionMs,
            shouldPlay: desiredPlayingRef.current,
          };
          setVideoSource(null);
          // Same authorized studio search as the load-failure
          // path: clip died after loading, no ATV counterpart
          // known, and the clip is the track itself.
          const needsStudio = !officialAudioCounterpart(track)
            && Boolean(trackVideoId(track))
            && (videoSource?.clipVideoId === trackVideoId(track)
              || isDirectClipTrack(track));
          (needsStudio
            ? findStudioAudioForFailedClip(track).catch(() => null)
            : Promise.resolve(null)
          ).then((studio) => {
            const fallbackTrack = studio ? {
              ...track,
              musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
              counterpart: {
                videoId: studio.videoId,
                musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
                durationMs: studio.durationSeconds > 0
                  ? studio.durationSeconds * 1000 : 0,
                artworkUrl: studio.artworkUrl || null,
              },
            } : track;
            if (studio?.durationSeconds > 0
                && modeSwitchSeekRef.current?.positionMs > 0) {
              modeSwitchSeekRef.current.positionMs = Math.min(
                modeSwitchSeekRef.current.positionMs,
                Math.max(0, studio.durationSeconds * 1000 - 1000));
            }
            return loadAndPlay(fallbackTrack, 'audio', { retry: true })
              .then((result) => ({ result, studio }));
          }).then(({ result, studio }) => {
            if (result?.success) {
              showRecoveredVideoFallback(
                diagnostic,
                needsStudio && !studio,
                [diagnostic]);
            } else if (videoFallbackKeyRef.current === recoveryKey) {
              // Fallback never landed: re-arm so a later clip
              // error is not swallowed claiming audio restored.
              videoFallbackKeyRef.current = '';
            }
          }).catch(() => {
            if (videoFallbackKeyRef.current === recoveryKey) {
              videoFallbackKeyRef.current = '';
            }
          });
        }
      } else if (mediaTypeRef.current === 'audio' && isRetryablePlayerLoadError(diagnostic) && !(hasRetriedRef.current >= MAX_LOAD_ATTEMPTS - 1)) {
        hasRetriedRef.current = (Number(hasRetriedRef.current) || 0) + 1;
        const track = currentTrackRef.current;
        const type = mediaTypeRef.current;
        if (track?.uri) {
          invalidateStreamCache(track.uri, type);
          if (type === 'audio') invalidateActiveStream('audio');
          else if (videoStreamMediaUrlRef.current) invalidateStreamCache(videoStreamMediaUrlRef.current, 'video');
          loadAndPlay(track, type, {
            retry: true,
            retryAttempt: hasRetriedRef.current + 1,
            attempts: [diagnostic],
            cacheInvalidated: true,
            alternateClient: hasRetriedRef.current + 1 >= MAX_LOAD_ATTEMPTS,
          });
        }
      } else {
        showPlaybackDiagnostic(withRetryContext(diagnostic, { attempts: [diagnostic] }));
      }
    }
  };


  loadAndPlayRef.current = loadAndPlay;

  // Returns the load result ({success, mediaType, reason,
  // preservedAudio}) so callers that changed mode state around
  // the flip (instrumental) can stay coherent with what
  // actually landed instead of assuming success.
  const handleMediaTypeChange = async (nextType, switchOpts = {}) => {
    if (nextType === mediaTypeRef.current || !currentTrackRef.current) {
      return { success: false, mediaType: mediaTypeRef.current,
        reason: 'same-mode' };
    }

    // Flip during a sounding fade: the clip would load for the
    // outgoing track while promotion moves identity/lyrics to
    // the incoming one (or the flip is superseded and ignored).
    // Block for the fade duration; press again on the new track.
    if (audioTransitionRef.current.isActive()) {
      logEvent('PLAYER', 'Troca de modo ignorada durante transição de áudio', {
        level: 'warn', detail: { requested: nextType },
      });
      return { success: false, mediaType: mediaTypeRef.current,
        reason: 'transition-active' };
    }
    // Protection against concurrent switches: if a switch is already in
    // progress, ignore the new request.
    if (modeSwitchingRef.current) {
      console.log(`[MODE SWITCH] already switching — ignoring duplicate request`);
      return { success: false, mediaType: mediaTypeRef.current,
        reason: 'already-switching' };
    }

    // Mark that a switch is in progress, owned by this token:
    // a cancelled flip's finally must not release a newer
    // flip's guard.
    const switchToken = ++modeSwitchTokenRef.current;
    modeSwitchingRef.current = true;
    modeSwitchTargetRef.current = nextType;
    // Manual "ver videoclipe" rearms the session breaker for
    // one attempt; a new definitive failure trips it again.
    if (nextType === 'video' && rearmClipBreaker()) {
      logEvent('PLAYER', 'Disjuntor do videoclipe rearmado (clique manual)');
    }
    // The flip is the user's mode intent for the queue session,
    // remembered even if this track's clip fails (item 74).
    // Instrumental presentation flips preserve the intent
    // underneath (items 90-91).
    if (switchOpts.preserveIntent !== true) {
      setDesiredMediaType(nextType);
    }
    // Flipping to the clip while instrumental is on: the clip
    // has vocals, so instrumental turns off -- but only once
    // the clip actually lands (below). Turning it off up front
    // left the mode off over the still-sounding instrumental
    // audio when the flip failed and preserved it.

    // Capture the REAL position immediately before the mode switch.
    // Use positionRef (updated on every status update) instead of the position
    // state, which may lag by a few milliseconds.
    const currentPositionMs = Math.max(0, positionRef.current || 0);
    const SEEK_OFFSET_MS = 2000; // 2-second margin backwards
    let targetPositionMs = Math.max(0, currentPositionMs - SEEK_OFFSET_MS);
    const wasPlaying = isPlayingRef.current;
    const previousType = mediaTypeRef.current;

    console.log(`[MODE SWITCH] ${previousType.toUpperCase()} → ${nextType.toUpperCase()}`);
    console.log(`[MODE SWITCH] Current position: ${(currentPositionMs / 1000).toFixed(1)}s`);
    console.log(`[MODE SWITCH] Seek offset: -${(SEEK_OFFSET_MS / 1000).toFixed(1)}s`);
    console.log(`[MODE SWITCH] Target position: ${(targetPositionMs / 1000).toFixed(1)}s`);
    console.log(`[MODE SWITCH] Was playing: ${wasPlaying}`);
    logEvent('PLAYER', `Trocando modo: ${previousType} → ${nextType}`, {
      detail: { posicaoMs: Math.round(currentPositionMs) },
    });

    try {
      let track = currentTrackRef.current;
      // The seed track clicked from search/Home may not carry the
      // counterpart yet; its queue slot (built from the next
      // response) does. Merge it so this flip and the lyrics clock
      // see the official pair.
      if (track && !track.counterpart) {
        const slot = (queueRef.current || []).find(
          (item) => item?.counterpart && sameTrack(item, track));
        if (slot) {
          track = { ...track, counterpart: slot.counterpart };
          currentTrackRef.current = track;
          setCurrentTrack(track);
        }
      }
      const generation = loadGenerationRef.current;
      const preferences = await getSongPreferences(track);
      const audioSource = getActiveAudioSource(track) || getSelectedAudioSource(track);
      const offsets = preferences.offsets || {};
      const offsetMs = nextType === 'audio' ? offsets[sourcePairKey(audioSource, getCachedVideoSource(track))] || 0 : 0;
      if (generation !== loadGenerationRef.current || !sameTrack(track, currentTrackRef.current)) {
        logEvent('PLAYER', 'Troca de modo substituída antes de carregar', {
          level: 'warn', detail: { requested: nextType, reason: 'superseded' },
        });
        return { success: false, mediaType: mediaTypeRef.current,
          reason: 'superseded' };
      }
      const counterpart = officialClipCounterpart(track);
      const audioCounterpart = officialAudioCounterpart(track);
      // Normalized audio-primary segmentMap of the delivered pair,
      // whichever side the slot carried (ATV+OMV or OMV+ATV).
      const pairSegmentMap = audioClipSegmentMap(track);
      const pairClipVideoId = counterpart?.videoId
        || (audioCounterpart ? (track.videoId || track.id || null) : null);
      const pairClipDurationMs = counterpart?.durationMs
        || (Number(track?.duration) || 0) * 1000;
      // SegmentMap of the clip actually on screen (return flip) --
      // an explicit Clipes pick has none and keeps manual alignment.
      const playingSegmentMap = previousType === 'video'
        ? (videoSource?.segmentMap || null) : null;
      const segmentTarget = nextType === 'video' && pairSegmentMap
        ? translateSegmentPositionMs(
          positionRef.current, pairSegmentMap, 'primary',
          { replayMs: SEEK_OFFSET_MS, targetDurationMs: pairClipDurationMs })
        : nextType === 'audio' && playingSegmentMap
          ? translateSegmentPositionMs(
            positionRef.current, playingSegmentMap, 'counterpart',
            { replayMs: SEEK_OFFSET_MS,
              targetDurationMs: audioCounterpart?.durationMs
                || (Number(track?.duration) || 0) * 1000 })
          : null;
      targetPositionMs = segmentTarget !== null
        ? segmentTarget
        : alignedPlaybackPosition(positionRef.current, previousType, nextType, offsetMs);
      modeSwitchSeekRef.current = {
        positionMs: targetPositionMs,
        audioPositionMs: nextType === 'video' ? positionRef.current : null,
        audioSource,
        offsets,
        shouldPlay: wasPlaying,
        counterpartVideoId: pairClipVideoId,
        counterpartDurationMs: pairClipDurationMs,
        segmentMap: nextType === 'video'
          ? pairSegmentMap : playingSegmentMap,
      };
      if (segmentTarget !== null) {
        logEvent('PLAYER', 'Flip alinhado pelo segmentMap oficial', {
          detail: { from: previousType, to: nextType,
            posicaoMs: Math.round(positionRef.current),
            destinoMs: Math.round(targetPositionMs) },
        });
      }

      showControls();
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);

      // Load the new media. Do NOT update the mediaType state before
      // loading completes — if it fails, the Player stays in the current mode.
      const loaded = await loadAndPlay(currentTrackRef.current, nextType);
      if (loaded?.reason === 'superseded' || loaded?.diagnostic?.code === 'SUPERSEDED'
          || (loaded?.chainId && loaded.chainId !== activeChainRef.current)) {
        // A newer load owns mediaType/videoSource now: restoring the
        // previous mode here would stomp it (setVideoSource(null) on
        // the new clip). Just log and leave everything as it is.
        logEvent('PLAYER', 'Troca de modo substituída por carregamento mais novo', {
          level: 'warn', detail: { requested: nextType, reason: 'superseded' },
        });
        return loaded;
      }
      if (!loaded?.success || loaded.mediaType !== nextType) {
        // Stay on the previous mode/track/queue: a failed flip
        // never advances, and the flip stays retryable.
        setMediaType(previousType);
        mediaTypeRef.current = previousType;
        if (previousType === 'audio') setVideoSource(null);
        logEvent('PLAYER', 'Modo solicitado não foi carregado', {
          level: 'warn',
          detail: {
            requested: nextType,
            actual: loaded?.mediaType || previousType,
            reason: loaded?.reason || 'unknown',
            code: loaded?.diagnostic?.code || null,
          },
        });
        return loaded || { success: false, mediaType: previousType,
          reason: 'load-failed' };
      }

      // If loadAndPlay did not throw, the switch succeeded.
      // Update the mediaType state now. The flip changes ONLY the
      // presentation of the current track: queue, queue index and the
      // recommendations in it stay exactly as they were -- no queue
      // rebuild, no re-seeding, no index move on a mode switch.
      setMediaType(nextType);
      mediaTypeRef.current = nextType;
      // The clip landed: instrumental (vocals in the clip)
      // turns off honestly now, not before the attempt.
      if (nextType === 'video' && isInstrumentalMode()) {
        setInstrumentalMode(false);
        logEvent('PLAYER', 'Instrumental desligado ao abrir o videoclipe', {});
      }
      console.log(`[MODE SWITCH] ${previousType.toUpperCase()} → ${nextType.toUpperCase()} SUCCESS`);
      logEvent('PLAYER', `Modo alterado para ${nextType}`, {
        level: 'success',
        detail: { posicaoMs: Math.round(targetPositionMs) },
      });
      scheduleQueuePrefetch();
      return loaded;
    } catch (error) {
      logEvent('PLAYER', `Falha na troca de modo ${previousType} → ${nextType}`, {
        level: 'error',
        detail: { erro: error?.message || 'exceção' },
      });
      console.error(`[MODE SWITCH] ERROR: ${previousType.toUpperCase()} → ${nextType.toUpperCase()}`);
      console.error(`[MODE SWITCH] Step: loadAndPlay`);
      console.error(`[MODE SWITCH] Error: ${error?.message || error}`);
      // Keep the current mode working. Clear the pending seek.
      modeSwitchSeekRef.current = null;
      console.log(`[MODE SWITCH] Keeping current media (${previousType.toUpperCase()})`);
      return { success: false, mediaType: previousType,
        reason: 'switch-error' };
    } finally {
      // Release the concurrent-switch protection only if this
      // flip still owns it (a cancel + newer flip must not be
      // unguarded by this finally).
      if (modeSwitchTokenRef.current === switchToken) {
        modeSwitchingRef.current = false;
        modeSwitchTargetRef.current = null;
      }
    }
  };

  const playQueueTrack = async (track, index, options = {}) => {
    const origem = options?.source || 'manual';
    if (modeSwitchingRef.current) {
      logEvent('PLAYER', 'Seleção da fila ignorada durante troca de modo', {
        level: 'warn', detail: { origem, index },
      });
      return;
    }
    logEvent('PLAYER', 'Faixa da fila selecionada', { detail: { origem, index } });
    touchVisibleControls();
    // Any manual queue selection -- including returning to a
    // slot played earlier in this session -- is a new play
    // instance (counted on load success, see loadAndPlay).

    // Clicking a queue item keeps the future exactly as shown
    // (item 78): the following clips/songs are never rebuilt
    // away, whatever the seed. Recommendations may only append
    // after the preserved future when it runs out.
    const meta = queueMetaRef.current;
    const seedKey = trackIdentityKey(track) || track.uri || null;
    const differentArtist = !['web-account', 'web-youtube'].includes(meta.radioSource) &&
      !!(meta.seedKey && seedKey && meta.seedKey !== seedKey);

    const result = await loadQueueTrack(track, index,
      { newPlayInstance: true });
    if (differentArtist && result?.success !== false) {
      await rebuildQueueAround(track, index + 1, { preserveFuture: true });
    }
    scheduleQueuePrefetch();
  };

  const formatTime = (ms) => {
    if (!ms || !isFinite(ms) || ms < 0) return '0:00';
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };

  const seekEpochRef = useRef(0);
  const commitSeek = useCallback(async (targetMs) => {
    if (isLoadingRef.current || modeSwitchingRef.current) return;
    // Seek during a sounding fade: the engine refuses to cancel
    // it, so the seek landed on the outgoing deck and promotion
    // advanced anyway seconds later. Block for the fade only;
    // seek while planned still cancels and re-prepares below.
    if (mediaTypeRef.current === 'audio'
      && audioTransitionRef.current.isActive()) {
      logEvent('PLAYER', 'Seek ignorado durante transição de áudio', { level: 'warn' });
      seekPreviewRef.current = null;
      setSeekPreviewMs(null);
      return;
    }
    const type = mediaTypeRef.current;
    const clamped = clampSeekTargetMs(targetMs, duration, lastKnownDurationMs);
    const epoch = ++seekEpochRef.current;
    const trackAtStart = currentTrackRef.current;
    const previewAtStart = seekPreviewRef.current;
    // Seeking back into the track re-arms the one-shot finish advance.
    if (!isAtTrackEnd(clamped, duration || lastKnownDurationMs, 1000)) clearFinishGuard();
    try {
      if (type === 'video') {
        if (videoRef.current) await videoRef.current.setPositionAsync(clamped);
        if (epoch !== seekEpochRef.current) return;
        positionRef.current = clamped;
        setPosition(clamped);
      } else {
        // Cancel the prepared overlap BEFORE the seek: it was
        // timed against the old position, and the core drops it
        // on seek anyway. Re-prepare only after the engine
        // confirms SeekCompleted (seekTo resolves then), so the
        // new preparation is never dropped by the seek swap.
        const cancelled = await audioTransitionRef.current.cancel('seek')
          .catch(() => false);
        if (epoch !== seekEpochRef.current) return;
        // Cancel refused: a fade started meanwhile and owns the
        // decks; seeking now would land on the outgoing deck and
        // promotion would override it seconds later.
        if (cancelled === false && audioTransitionRef.current.isActive()) {
          seekPreviewRef.current = null;
          setSeekPreviewMs(null);
          return;
        }
        const result = await seekTo(clamped);
        if (epoch !== seekEpochRef.current
          || currentTrackRef.current !== trackAtStart) return;
        if (!result?.success) {
          showPlaybackDiagnostic(result.diagnostic || createStreamDiagnostic(result, {
            stage: 'PLAYER_SEEK',
            source: 'EXOPLAYER_OKHTTP',
            mediaType: 'audio',
          }));
          // Failed seek: rebuild the transition from the real
          // (unchanged) position instead of keeping a stale one.
          await reprepareAudioTransitionAfterSeek().catch(() => {});
          return;
        }
        const realPosition = Number.isFinite(result.positionMs)
          ? result.positionMs : clamped;
        positionRef.current = realPosition;
        setPosition(realPosition);
        await reprepareAudioTransitionAfterSeek().catch(() => {});
      }
    } catch (error) {
      if (epoch !== seekEpochRef.current) return;
      showPlaybackDiagnostic(createStreamDiagnostic(error, {
        stage: 'PLAYER_SEEK',
        source: 'EXOPLAYER_OKHTTP',
        mediaType: type,
        streamDiagnostics: getCurrentStreamDiagnostics(),
        range: null,
      }));
    } finally {
      // Only clear the preview this seek owned; a newer preview
      // created during the await must survive.
      if (seekPreviewRef.current === previewAtStart) {
        seekPreviewRef.current = null;
        setSeekPreviewMs(null);
      }
    }
  }, [duration, showPlaybackDiagnostic, clearFinishGuard, reprepareAudioTransitionAfterSeek]);

  const handleSeekDirection = useCallback((direction) => {
    if (direction !== 'LEFT' && direction !== 'RIGHT') return false;
    const effectiveDuration = duration > 0 ? duration : lastKnownDurationMs;
    if (!(effectiveDuration > 0)) return false;
    const base = seekPreviewRef.current != null ? seekPreviewRef.current : positionRef.current;
    // Steps proportional to the duration (minimum 5s) for comfortable seeking.
    const step = Math.max(SEEK_MIN_STEP_MS, Math.round(effectiveDuration / 80));
    const nextPosition = clampTimelinePositionMs(
      base + (direction === 'RIGHT' ? step : -step), effectiveDuration);
    if (nextPosition === base) return false;
    seekPreviewRef.current = nextPosition;
    setSeekPreviewMs(nextPosition);
    return true;
  }, [duration]);

  const clearSeekPreview = useCallback(() => {
    seekPreviewRef.current = null;
    setSeekPreviewMs(null);
  }, []);

  const handleBarTouchSeek = useCallback((event) => {
    const locationX = event?.nativeEvent?.locationX;
    const effectiveDuration = duration > 0 ? duration : lastKnownDurationMs;
    if (locationX == null || !(effectiveDuration > 0) || !seekBarWidthRef.current) return;
    const ratio = Math.max(0, Math.min(1, locationX / seekBarWidthRef.current));
    commitSeek(ratio * effectiveDuration);
  }, [duration, commitSeek]);

  // "Ouvir só instrumental" (Davi 2026-12-26): flip the mode
  // and swap the sounding source at the SAME position -- no
  // transition, no stop, no restart. The version was searched
  // and extracted when the Player opened the track, so the
  // click only loads the prepared stream. Turning it off
  // returns the original at the same position. Next tracks
  // follow the mode (loadAndPlay + Crossfade preparation).
  const toggleInstrumental = useCallback(async () => {
    const track = currentTrackRef.current;
    if (!track || modeSwitchingRef.current || isLoadingRef.current) return;
    // A sounding Crossfade owns both decks, like next/seek:
    // toggling mid-fade would destroy it and lose promotion.
    if (audioTransitionRef.current.isActive()) return;
    const enabling = !isInstrumentalMode();
    setInstrumentalMode(enabling);
    if (mediaTypeRef.current === 'video') {
      if (!enabling) return; // already presenting the clip
      // Flip through the aligned audio path (segmentMap), so
      // the instrumental lands at the clip's song position.
      // The video intent underneath is preserved (item 90).
      const flipped = await handleMediaTypeChange('audio',
        { preserveIntent: true });
      // Coherence: instrumental stays on only if an audio
      // presentation actually landed (instrumental swap or
      // restored audio). A failed flip leaving the vocal clip
      // on screen must not keep the mode claiming instrumental.
      const audioLanded = flipped?.success === true
        || flipped?.mediaType === 'audio';
      if (!audioLanded) setInstrumentalMode(false);
      prepareInstrumentalWindow();
      return;
    }
    if (!enabling && desiredMediaTypeRef.current === 'video') {
      // Turning instrumental off returns to the clip the user
      // was watching, aligned, instead of stranding them in
      // audio (item 90).
      const flipped = await handleMediaTypeChange('video',
        { preserveIntent: true });
      // Coherence the other way: if the clip failed and the
      // instrumental audio was PRESERVED (still sounding), the
      // mode is still on in truth -- revert the toggle. If
      // original audio was restored instead, off is honest.
      if (flipped?.success !== true
          && flipped?.preservedAudio === true) {
        setInstrumentalMode(true);
      }
      return;
    }
    const status = getPlaybackStatus();
    const positionMs = mediaTypeRef.current === 'audio' && status?.isLoaded
      ? Math.max(status.position || 0, positionRef.current || 0)
      : positionRef.current || 0;
    const shouldPlay = desiredPlayingRef.current !== false;
    logEvent('PLAYER', enabling ? 'Instrumental ligado' : 'Instrumental desligado', {
      detail: { title: track.title || '', positionMs: Math.round(positionMs) },
    });
    const swapped = await loadAndPlay(track, 'audio', {
      instrumentalSwitch: true,
      startPositionMs: positionMs,
      shouldPlay,
    });
    // Coherence: a swap that failed outright while the
    // previous source is still loaded/sounding reverts the
    // mode to match what is actually playing. The designed
    // not-found notice (original preserved, mode stays for
    // the next tracks) and original-restored recovery keep
    // the chosen mode.
    if (swapped?.success !== true
        && swapped?.reason === 'load-failed'
        && getPlaybackStatus().isLoaded
        && getCurrentTrack()?.uri === track.uri) {
      setInstrumentalMode(!enabling);
    }
    // Prepare the next track's version right away so the
    // advance/Crossfade is instrumental too.
    prepareInstrumentalWindow();
  }, [prepareInstrumentalWindow, handleMediaTypeChange]);

  /**
   * Leaving the Player mid-flip (item 89): cancel the pending
   * clip load generation-safely so it cannot stop/restart the
   * audio after the screen is gone. The sounding audio keeps
   * playing for the miniplayer; the sticky intent is kept.
   * Returns true when a flip was actually cancelled.
   */
  const cancelPendingFlipForUnmount = useCallback(() => {
    const flipping = modeSwitchingRef.current
      && modeSwitchTargetRef.current === 'video';
    if (!flipping && !pendingVideoLoadRef.current) return false;
    const track = currentTrackRef.current;
    const shouldPlay = desiredPlayingRef.current !== false;
    const positionMs = positionRef.current || 0;
    // Was a clip source already handed to the (single, on
    // Windows) engine? Then the audio was replaced/paused/
    // stopped behind it and simply clearing the source leaves
    // silence for the miniplayer. Extraction-stage cancels
    // (no video source yet, audio still sounding) need none.
    const clipWasApplied = Boolean(videoSource)
      || mediaTypeRef.current === 'video';
    const engineStatus = getPlaybackStatus();
    const audioStillSounding = !clipWasApplied
      && engineStatus?.isLoaded === true
      && (!shouldPlay || engineStatus.isPlaying === true)
      && getCurrentTrack()?.uri === track?.uri;
    activeChainRef.current = ++chainCounterRef.current;
    loadGenerationRef.current += 1;
    // Invalidate the cancelled flip's guard ownership so its
    // finally cannot release a newer flip's guard.
    modeSwitchTokenRef.current += 1;
    pendingVideoLoadRef.current?.reject(Object.assign(
      new Error('Troca de modo cancelada ao sair do Player.'),
      { code: 'SUPERSEDED' }));
    pendingVideoLoadRef.current = null;
    modeSwitchSeekRef.current = null;
    modeSwitchingRef.current = false;
    modeSwitchTargetRef.current = null;
    // Both the ref AND the state: the superseded load's
    // finally no longer owns the generation, so it will not
    // clear the loading state it set.
    isLoadingRef.current = false;
    setIsLoading(false);
    setVideoSource(null);
    mediaTypeRef.current = 'audio';
    setMediaType('audio');
    logEvent('PLAYER', 'Flip cancelado ao sair do Player; áudio preservado', {
      level: 'warn', detail: {
        desiredMediaType: desiredMediaTypeRef.current,
        clipWasApplied, audioStillSounding,
      },
    });
    if (track && !audioStillSounding) {
      // Restore the sounding audio for the detached session
      // at the flip position instead of leaving silence.
      void (loadAndPlayRef.current || loadAndPlay)(track, 'audio', {
        retry: true,
        startPositionMs: positionMs,
        shouldPlay,
      }).catch(() => {});
    }
    return true;
  }, [videoSource]);

  /**
   * Explicit re-selection of the track already current
   * (Home/Search/Library click while it is loaded): playing
   * restarts it, paused resumes it, ended replays it. A
   * restart/replay is a new physical play and counts; a plain
   * resume of the same play does not.
   */
  const restartOrResumeCurrent = useCallback(async () => {
    const track = currentTrackRef.current;
    if (!track || isLoadingRef.current || modeSwitchingRef.current) {
      return false;
    }
    touchVisibleControls();
    const atEnd = isAtTrackEnd(
      positionRef.current, duration || lastKnownDurationMs);
    const restart = isPlayingRef.current || atEnd;
    desiredPlayingRef.current = true;
    audioTransitionRef.current.notePlayback(true);
    if (restart) {
      clearFinishGuard();
      if (mediaTypeRef.current === 'video') {
        await videoRef.current?.setPositionAsync(0).catch(() => {});
        await videoRef.current?.playAsync?.().catch(() => {});
      } else {
        await seekTo(0).catch(() => {});
        await reprepareAudioTransitionAfterSeek().catch(() => {});
        await resumeAudio().catch(() => {});
      }
      positionRef.current = 0;
      setPosition(0);
      playEpochRef.current += 1;
      reportPlayOnce(track, mediaTypeRef.current,
        mediaTypeRef.current === 'video'
          ? (videoSource?.counterpartVideoId
            || track.clipVideoId || null) : null);
    } else if (mediaTypeRef.current === 'video') {
      await videoRef.current?.playAsync?.().catch(() => {});
    } else {
      await resumeAudio().catch(() => {});
    }
    isPlayingRef.current = true;
    setIsPlaying(true);
    return true;
  }, [touchVisibleControls, duration, clearFinishGuard,
    reprepareAudioTransitionAfterSeek, videoSource]);

  return {
    showPlaybackDiagnostic,
    loadAndPlay,
    restartOrResumeCurrent,
    cancelPendingFlipForUnmount,
    getDesiredMediaType: () => desiredMediaTypeRef.current,
    setDesiredMediaType,
    togglePlayPause,
    next,
    previous,
    handleMediaTypeChange,
    playQueueTrack,
    formatTime,
    commitSeek,
    handleSeekDirection,
    clearSeekPreview,
    handleBarTouchSeek,
    applyIdentifiedTrack,
    beginIdentification,
    handleDiagnosticDirection,
    reprepareAudioTransitionAfterSeek,
    instrumentalMode,
    toggleInstrumental,
    prepareInstrumentalWindow,
    isTransitionActive: () => audioTransitionRef.current.isActive(),
  };
}
