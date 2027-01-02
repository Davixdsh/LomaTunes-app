/**
 * Windows implementation of the expo-av surface shared code already uses.
 *
 * Android: expo-av (ExoPlayer). Windows: the native LomaTunesPlayer
 * TurboModule (Windows.Media.Playback.MediaPlayer) plus the
 * LomaTunesVideoView Fabric component for the video surface. Metro maps
 * 'expo-av' here, so Player.js / mediaService.js bundle unchanged.
 *
 * One native engine backs both Audio.Sound and Video: switching
 * audio<->music-video only swaps the source at the aligned position the
 * shared playbackAlignment logic computed, keeping queue and position.
 */
import React, {forwardRef, useEffect, useImperativeHandle, useRef, useState} from 'react';
import NativeLomaTunesPlayer from '../specs/NativeLomaTunesPlayer';
import appIdentity from '../appIdentity.json';
import LomaTunesVideoView from '../specs/LomaTunesVideoViewNativeComponent';
import {buildLoadRequest, normalizeStatus, statusError, statusLoadError, loadingStatus, createStatusDispatchGate, createLoadedLatch, clampProgressUpdateIntervalMillis, videoErrorPayload, errorNotificationKey} from './playerLogic.cjs';
import {createSession, beginLoad, invalidateSession, applyNativeStatus, acceptMediaButton} from '../player/playerSession.cjs';

export const ResizeMode = {CONTAIN: 'contain', COVER: 'cover', STRETCH: 'stretch'};

let owner = null; // {onStatus} currently receiving playback events
const session = createSession(); // single central state/generation guard
let pollTimer = null;
let pollIntervalMs = 0;
let eventBridgeSubscribed = false;
const bridgeSubscriptions = {onPlaybackStatus: false, onMediaButton: false};
// Identical-repeat suppression + one-shot finish (re-armed by a
// seek/play back inside the track), shared with the Node tests.
const dispatchGate = createStatusDispatchGate();
// Loaded/first-frame latch per generation, shared by the event
// bridge and every command return: an event that proved the
// clip loaded covers a loadAsync snapshot taken during the
// post-gate seek dip (readyState 2), which used to
// failCurrentLoad and unload the clip just started.
const loadedLatch = createLoadedLatch();
const mediaButtonListeners = new Set();
const LOAD_TIMEOUT_MS = 35000; // native timeout is 30s; this only guards a dead bridge

function native() {
  if (!NativeLomaTunesPlayer) {
    throw Object.assign(
      new Error('Player nativo Windows indisponível neste build.'),
      {code: 'NATIVE_MODULE_ERROR'},
    );
  }
  return NativeLomaTunesPlayer;
}

// Session generation is checked BEFORE the latch sees a
// status: a stale status (superseded load's late command
// return or event, idle residue stamped with an old or zero
// generation) must not reset/clear the current generation's
// loaded latch on its way to the dispatch guard, which would
// only drop it after the damage. Stale statuses normalize
// only; dispatch still rejects them. The latch itself is
// monotonic as a second line of defense.
function applyLatchedStatus(raw) {
  let generation = 0;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    generation = Number(parsed?.generation) || 0;
  } catch (_) {}
  if (!generation || generation !== session.generation) {
    return normalizeStatus(raw);
  }
  return loadedLatch.apply(raw);
}

async function call(method, ...args) {
  return applyLatchedStatus(await native()[method](...args));
}

function dispatch(status, generation = status?.generation, force = false) {
  // Explicit generation only: native status echoes the JS
  // generation supplied in the load request, and command paths
  // pass theirs. Generation 0/missing is a stale idle event
  // (no load owns it -- e.g. the audio engine after flipping
  // to the clip); substituting session.generation let it pass
  // as the current track and kill the videoclip. Discard it.
  // Late events from a previous track (or after unload) never reach the UI.
  // A status stamped generation 0 is idle residue even when a
  // command path passes its handle generation explicitly:
  // delivering it would downgrade the session to not-loaded.
  if (!generation || !status?.generation) return false;
  if (!applyNativeStatus(session, generation, status)) return false;
  if (owner && owner.generation !== generation) return false;
  // No listener attached yet: do not consume the signature or the
  // one-shot finish, or the callback registered a tick later
  // would never see this state/event.
  if (!owner?.onStatus) return false;
  // Identical repeats only re-render the whole player (lyrics,
  // queue, HUD) for nothing; the gate signature covers every
  // field a consumer reacts to, and didJustFinish is reported
  // once per generation until a seek/play back inside the track
  // re-arms it (pause/resume at the end never re-reports).
  const accepted = dispatchGate.accept(status, generation, force);
  if (!accepted) return true;
  owner.onStatus(accepted);
  return true;
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  pollIntervalMs = 0;
}

// Shared mediaService still applies a few optimistic values after awaiting
// expo-av (for example isPlaying=true right after createAsync). Re-apply the
// native truth on the next tick so loading/buffering/paused/error can never
// be overwritten by that optimistic state. This is a one-shot correction
// after a command, not polling.
function scheduleNativeCorrection(generation = session.generation) {
  setTimeout(async () => {
    if (generation !== session.generation || !owner) return;
    try {
      const status = await call('getStatus');
      if (generation === session.generation) dispatch(status, generation, true);
    } catch (_) {}
  }, 0);
}
export function getPlayerSession() { return session; }

/** Volume/mute for keyboard + SMTC-style control in both audio/video modes. */
export async function setPlayerVolume(volume) {
  ensureEventBridge();
  const generation = session.generation;
  const status = await call('setVolume', Math.max(0, Math.min(1, volume)));
  if (generation === session.generation) dispatch(status, generation, true);
  return status;
}
export async function togglePlayerMute() {
  ensureEventBridge();
  const generation = session.generation;
  const status = await call('setMuted', !session.muted);
  if (generation === session.generation) dispatch(status, generation, true);
  return status;
}

function ensureEventBridge() {
  if (!NativeLomaTunesPlayer) return eventBridgeSubscribed;
  // Per-event flags, retried on the next call: marking the bridge
  // "done" before subscribing meant one not-yet-ready emitter (or
  // a throwing addListener) disabled native events for the whole
  // session and left only the slow fallback poll.
  const subscribe = (event, handler) => {
    if (bridgeSubscriptions[event]) return true;
    try {
      // Codegen EventEmitters are exposed directly on the TurboModule.
      const emitter = NativeLomaTunesPlayer[event];
      if (emitter && typeof emitter.addListener === 'function') {
        emitter.addListener(handler);
      } else if (typeof NativeLomaTunesPlayer.addListener === 'function') {
        NativeLomaTunesPlayer.addListener(event, handler);
      } else {
        return false;
      }
    } catch (_) {
      return false;
    }
    bridgeSubscriptions[event] = true;
    return true;
  };
  eventBridgeSubscribed = subscribe('onPlaybackStatus', raw => {
    const status = applyLatchedStatus(raw);
    dispatch(status, status.generation);
  });
  subscribe('onMediaButton', raw => {
    let button = null;
    try { button = JSON.parse(raw)?.button; } catch (_) {}
    if (button && acceptMediaButton(session, button)) mediaButtonListeners.forEach(cb => cb(button));
  });
  return eventBridgeSubscribed;
}

/** SMTC next/previous: the shared JS queue decides what plays next. */
export function onMediaButton(callback) {
  ensureEventBridge();
  mediaButtonListeners.add(callback);
  return () => mediaButtonListeners.delete(callback);
}

function startPolling(requestedIntervalMs = 0) {
  // Native events (PositionChanged/PlaybackStateChanged/MediaOpened/
  // MediaFailed) are the source of truth. Polling on top of them doubled
  // every status update and re-rendered the player ~8x/s. Only fall back
  // to polling if the event bridge could not subscribe at all, at
  // the progress interval the caller asked expo-av for (shared
  // code requests 50ms for the karaoke/progress anchor; the old
  // fixed 1s poll silently ignored it), else a slow 1s.
  if (eventBridgeSubscribed) { stopPolling(); return; }
  const intervalMs = clampProgressUpdateIntervalMillis(requestedIntervalMs, 1000);
  if (pollTimer && pollIntervalMs === intervalMs) return;
  stopPolling();
  pollIntervalMs = intervalMs;
  pollTimer = setInterval(async () => {
    if (!owner) { stopPolling(); return; }
    const generation = session.generation;
    try {
      const status = await call('getStatus');
      dispatch(status, generation);
      if (status.error && !status.isLoaded) stopPolling();
    } catch (_) { stopPolling(); }
  }, intervalMs);
}

class PlaybackHandle {
  constructor(mediaType) {
    this.mediaType = mediaType;
    this.onStatus = null;
    this.loaded = false;
    this.progressUpdateIntervalMillis = 0;
  }
  setOnPlaybackStatusUpdate(callback) { this.onStatus = callback; }
  // Definitive load failure of the CURRENT generation: release
  // ownership so no dead handle keeps receiving events, and
  // unload the native source only when one was actually handed
  // to the engine. A guard rejection before the native load
  // (incompatible format / page URL) must not unload the audio
  // that is still playing underneath the failed flip.
  failCurrentLoad(generation, nativeAttempted) {
    if (generation !== session.generation) return;
    invalidateSession(session);
    loadedLatch.reset();
    if (owner === this) owner = null;
    this.loaded = false;
    stopPolling();
    dispatchGate.resetSignature();
    if (nativeAttempted) call('unload').catch(() => {});
  }
  async loadAsync(source, initialStatus = {}, onStatus) {
    ensureEventBridge();
    if (onStatus) this.onStatus = onStatus;
    owner = this;
    const generation = beginLoad(session, source, null, -1, this.mediaType);
    this.generation = generation;
    this.loaded = false;
    this.progressUpdateIntervalMillis = clampProgressUpdateIntervalMillis(
      initialStatus.progressUpdateIntervalMillis);
    dispatchGate.resetSignature();
    // Honest loading state first: controls stay visible and no code path
    // can mistake this for playing before native MediaOpened.
    dispatch(loadingStatus(this.mediaType, generation), generation);
    startPolling(this.progressUpdateIntervalMillis);
    let timeoutTimer = null;
    let nativeAttempted = false;
    let status;
    try {
      // Inside the try: the Windows MP4-only guard in
      // buildLoadRequest throws STREAM_INCOMPATIBLE_FORMAT, which
      // must surface as a load error (surface deactivated, audio
      // restored), not as an unhandled rejection.
      const request = {...buildLoadRequest(source, initialStatus, this.mediaType), generation};
      // Testing identity: LomaAudioEngine is the ONLY audio
      // mechanism. Force the flag here so no entry point (retry,
      // flip-back, miniplayer, remote) can reach MediaPlayer audio.
      if (appIdentity?.testing === true && this.mediaType === 'audio') {
        request.audioEngine = true;
      }
      const loadNative = (req) => Promise.race([
        call('load', JSON.stringify(req)),
        new Promise((_, reject) => {
          timeoutTimer = setTimeout(() => reject(Object.assign(
            new Error('O player nativo demorou demais para abrir a mídia.'),
            {code: 'PLAYER_LOAD_TIMEOUT'},
          )), LOAD_TIMEOUT_MS);
        }),
      ]);
      nativeAttempted = true;
      status = await loadNative(request);
      // No fallback in Testing: AUDIO_ENGINE_* failures surface
      // as-is with their structured diagnostic (status.diagnostic).
    } catch (error) {
      if (generation === session.generation) {
        dispatch(normalizeStatus({
          isLoaded: false, isPlaying: false, isBuffering: false,
          mediaType: this.mediaType, generation,
          error: error?.message || String(error),
          errorCode: error?.code || error?.errorCode || 'PLAYER_LOAD_ERROR',
          httpStatus: error?.httpStatus || 0,
          audioEngine: !!error?.diagnostic,
          diagnostic: error?.diagnostic || null,
          nativeLog: error?.nativeLog || '',
        }), generation, true);
        // A timed-out native load must not open later behind an
        // error UI; a pre-native guard rejection unloads nothing.
        this.failCurrentLoad(generation, nativeAttempted);
      }
      throw error;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
    // A newer track superseded this load while it was opening. This handle
    // no longer owns the single native engine; shared code unloads it, and
    // that unload must be a no-op (see isCurrent), not kill the new track.
    if (generation !== session.generation) { this.loaded = false; return status; }
    this.loaded = status.isLoaded;
    dispatch(status, generation, true);
    const error = statusError(status);
    if ((error && !status.isLoaded) || !status.isLoaded) {
      // Same release as the throw path: a failed native source
      // must not stay the owner (dead surface, events routed to
      // a handle shared code already abandoned).
      this.failCurrentLoad(generation, true);
      throw error || statusLoadError(status);
    }
    scheduleNativeCorrection(generation);
    return status;
  }
  // One native engine backs every handle. Only the current owner may drive
  // it: the shared audio<->video switch loads the new mode, starts it, and
  // only then stops/unloads the old handle — on Android those are separate
  // players, here an unguarded stale stop/unload would kill the new mode.
  isCurrent() {
    return owner === this && this.generation === session.generation;
  }
  staleStatus() {
    // stale:true is the explicit dead-handle signal shared JS
    // checks: isLoaded:false with no error is otherwise
    // indistinguishable from the post-seek readyState dip of a
    // live clip, which must be accepted. Android expo-av never
    // sets it.
    return {
      ...normalizeStatus({
        isLoaded: false, isPlaying: false, isBuffering: false,
        mediaType: this.mediaType, generation: this.generation,
      }),
      stale: true,
    };
  }
  async command(method, ...args) {
    if (!this.isCurrent()) return this.staleStatus();
    const generation = this.generation;
    const status = await call(method, ...args);
    if (generation === session.generation) {
      dispatch(status, generation, true);
      scheduleNativeCorrection(generation);
    }
    return status;
  }
  async getStatusAsync() {
    if (!this.isCurrent()) return this.staleStatus();
    const status = await call('getStatus');
    if (this.isCurrent()) dispatch(status, this.generation);
    return status;
  }
  async playAsync() {
    // A stale handle must never reclaim ownership of the engine.
    return this.command('play');
  }
  async pauseAsync() { return this.command('pause'); }
  async stopAsync() { return this.command('stop'); }
  async unloadAsync() {
    this.loaded = false;
    // Stale handle (superseded by the other mode/track): the engine now
    // belongs to the newer load, so unloading here would silence it.
    if (!this.isCurrent()) return this.staleStatus();
    owner = null;
    stopPolling();
    dispatchGate.reset();
    loadedLatch.reset();
    // Invalidate before the native call: any queued MediaOpened/status event
    // for the old source is stale by the time it reaches JS.
    invalidateSession(session);
    // Best effort: unloading an already-dead native source must
    // not reject into shared code paths that await it before a
    // load (that turned cleanup into a load failure).
    try {
      return await call('unload');
    } catch (_) {
      return this.staleStatus();
    }
  }
  async setPositionAsync(positionMillis) {
    const target = Math.max(0, Number(positionMillis) || 0);
    // Seeking back inside the track re-arms the one-shot finish.
    if (this.isCurrent()) {
      dispatchGate.noteSeek(this.generation, target, session.durationMs);
    }
    return this.command('seekTo', target);
  }
  async setVolumeAsync(volume) {
    return this.command('setVolume',
      Math.min(1, Math.max(0, Number(volume) || 0)));
  }
  async setIsMutedAsync(muted) { return this.command('setMuted', muted); }
  async setRateAsync(rate) {
    return this.command('setRate',
      Number(rate) > 0 ? Math.min(4, Number(rate)) : 1);
  }
  async replayAsync() { await this.setPositionAsync(0); return this.playAsync(); }
  async setStatusAsync(status = {}) {
    if (Number.isFinite(status.progressUpdateIntervalMillis)) {
      this.progressUpdateIntervalMillis =
        clampProgressUpdateIntervalMillis(status.progressUpdateIntervalMillis);
      if (this.isCurrent()) startPolling(this.progressUpdateIntervalMillis);
    }
    // Pause first when requested, seek while still, then play last. The
    // shared audio<->video switch relies on this ordering to preserve the
    // aligned position without a burst of audio from the old position.
    let result = await this.getStatusAsync();
    if (status.shouldPlay === false) result = await this.pauseAsync();
    if (Number.isFinite(status.positionMillis)) {
      result = await this.setPositionAsync(status.positionMillis);
    }
    if (Number.isFinite(status.volume)) result = await this.setVolumeAsync(status.volume);
    if (typeof status.isMuted === 'boolean') result = await this.setIsMutedAsync(status.isMuted);
    if (Number.isFinite(status.rate)) result = await this.setRateAsync(status.rate);
    if (status.shouldPlay === true) result = await this.playAsync();
    return result;
  }
}

class Sound extends PlaybackHandle {
  constructor() { super('audio'); }
  static async createAsync(source, initialStatus = {}, onStatus) {
    const sound = new Sound();
    const status = await sound.loadAsync(source, initialStatus, onStatus);
    return {sound, status};
  }
}

export const Audio = {
  Sound,
  // Windows has no audio-session modes to configure; SMTC/background are
  // handled by MediaPlayer itself.
  setAudioModeAsync: async () => {},
  setIsEnabledAsync: async () => {},
};

export const Video = forwardRef(function Video(props, ref) {
  const handleRef = useRef(null);
  if (!handleRef.current) handleRef.current = new PlaybackHandle('video');
  const handle = handleRef.current;
  const {source, style, resizeMode, shouldPlay, positionMillis, onLoad, onError, onReadyForDisplay,
    onPlaybackStatusUpdate, progressUpdateIntervalMillis, hudRect} = props;
  const sourceKey = `${source?.uri || ''}#${source?.loadGeneration ?? ''}#${source?.trackId || ''}`;
  // Davi 0.5.8: audio restored but the grey clip surface stayed.
  // The native view collapses on active=false; a failed load must
  // deactivate it here too, not rely only on React unmounting the
  // island (which can outlive the component on RNW Composition).
  const [surfaceActive, setSurfaceActive] = useState(true);
  const firstFrameNotifiedRef = useRef(false);
  const errorNotifiedKeyRef = useRef('');
  // Synchronous reset during render, not useEffect: the new
  // source must not paint one commit with the previous clip's
  // surfaceActive=false (missing surface) or a stale
  // firstFrameNotified that swallows this clip's
  // onReadyForDisplay (overlay never lifts / grey stays).
  const [seenSourceKey, setSeenSourceKey] = useState(sourceKey);
  if (seenSourceKey !== sourceKey) {
    setSeenSourceKey(sourceKey);
    setSurfaceActive(true);
    firstFrameNotifiedRef.current = false;
    errorNotifiedKeyRef.current = '';
  }

  useImperativeHandle(ref, () => handle, [handle]);

  useEffect(() => {
    let alive = true;
    // One failure, one onError: the native error status and the
    // loadAsync rejection describe the same failure, and firing
    // both drove the shared recovery/diagnostic twice. A loaded
    // status re-arms it for a later, distinct failure.
    const notifyError = (error) => {
      if (!alive) return;
      const payload = videoErrorPayload(error);
      const key = errorNotificationKey(payload);
      if (key === errorNotifiedKeyRef.current) return;
      errorNotifiedKeyRef.current = key;
      setSurfaceActive(false);
      onError?.(payload);
    };
    handle.onStatus = status => {
      if (!alive) return;
      if (status.isLoaded) errorNotifiedKeyRef.current = '';
      if (status.firstFrameReady && !firstFrameNotifiedRef.current) {
        firstFrameNotifiedRef.current = true;
        onReadyForDisplay?.(status);
      }
      onPlaybackStatusUpdate?.(status);
      if (status.error && !status.isLoaded) notifyError(status);
    };
    if (source?.uri) {
      handle
        .loadAsync(source, {
          shouldPlay: shouldPlay === true,
          // Flip opens the clip at the aligned position, not at 0.
          positionMillis: Number.isFinite(positionMillis)
            ? positionMillis
            : source?.initialPositionMillis,
          progressUpdateIntervalMillis,
        })
        .then(status => {
          if (!alive) return;
          if (status?.firstFrameReady && !firstFrameNotifiedRef.current) {
            firstFrameNotifiedRef.current = true;
            onReadyForDisplay?.(status);
          }
          onLoad?.(status);
        })
        // Stale catch: a superseded load rejecting late must not
        // deactivate the NEW clip's surface (or report its error).
        .catch(error => { if (alive) notifyError(error); });
    }
    return () => {
      alive = false;
      // Unmount unload: leaving the player (or a source change)
      // must not leave the clip playing on the single native
      // engine behind the next screen. unloadAsync is a no-op
      // for a stale handle, so a flip back to audio (audio
      // already owns the engine) is never silenced here.
      handle.unloadAsync().catch(() => {});
    };
    // sourceKey captures uri+generation; callbacks are read fresh via refs
    // in shared code (statusHandlerRef), matching Android behaviour.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey]);

  // Davi 0.5.9: audio restored but the grey surface persisted
  // despite native Visibility.Collapsed. Do not keep the island
  // mounted at all after a failure: returning null unmounts the
  // Fabric component (island teardown), and the next flip's
  // sourceKey reactivates and remounts it.
  if (!surfaceActive) return null;
  return (
    <LomaTunesVideoView
      style={style}
      resizeMode={resizeMode || ResizeMode.CONTAIN}
      active={surfaceActive}
      hudX={hudRect?.x || 0}
      hudY={hudRect?.y || 0}
      hudWidth={hudRect?.width || 0}
      hudHeight={hudRect?.height || 0}
    />
  );
});

export default {Audio, Video, ResizeMode, onMediaButton};
