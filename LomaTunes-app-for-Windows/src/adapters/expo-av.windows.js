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
import {buildLoadRequest, normalizeStatus, statusError, loadingStatus, nativeDiagnostics} from './playerLogic.cjs';
import {createSession, beginLoad, invalidateSession, applyNativeStatus, acceptMediaButton} from '../player/playerSession.cjs';

export const ResizeMode = {CONTAIN: 'contain', COVER: 'cover', STRETCH: 'stretch'};

let owner = null; // {onStatus} currently receiving playback events
const session = createSession(); // single central state/generation guard
let pollTimer = null;
let eventBridgeSubscribed = false;
let lastDispatchedSignature = '';
let lastFinishedGeneration = null;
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

async function call(method, ...args) {
  return normalizeStatus(await native()[method](...args));
}

function dispatch(status, generation = status?.generation || session.generation, force = false) {
  // Native status echoes the JS generation supplied in the load request.
  // Late events from a previous track (or after unload) never reach the UI.
  if (!applyNativeStatus(session, generation, status)) return false;
  if (owner && owner.generation !== generation) return false;
  // didJustFinish is an event, not state: report it once per load
  // generation. Pause/resume at the end (and the forced correction after
  // commands) must not re-report the same finish to the shared queue.
  if (status.didJustFinish) {
    if (lastFinishedGeneration === generation) {
      status = {...status, didJustFinish: false};
    } else {
      lastFinishedGeneration = generation;
    }
  }
  // Native PositionChanged already arrives ~4x/s; identical repeats only
  // re-render the whole player (lyrics, queue, HUD) for nothing.
  const signature = [
    generation, status.isLoaded, status.firstFrameReady, status.isPlaying, status.isBuffering,
    status.positionMillis, status.durationMillis, status.didJustFinish,
    status.errorCode || '', status.transition?.eventSeq || 0,
    status.transition?.state || '', status.transition?.event || '',
  ].join('|');
  if (!force && signature === lastDispatchedSignature) return true;
  lastDispatchedSignature = signature;
  owner?.onStatus?.(status);
  return true;
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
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
  if (ensureEventBridge.done || !NativeLomaTunesPlayer) return eventBridgeSubscribed;
  ensureEventBridge.done = true;
  const subscribe = (event, handler) => {
    // Codegen EventEmitters are exposed directly on the TurboModule.
    const emitter = NativeLomaTunesPlayer[event];
    if (emitter && typeof emitter.addListener === 'function') {
      emitter.addListener(handler);
      return true;
    }
    if (typeof NativeLomaTunesPlayer.addListener === 'function') {
      NativeLomaTunesPlayer.addListener(event, handler);
      return true;
    }
    return false;
  };
  eventBridgeSubscribed = subscribe('onPlaybackStatus',
    raw => dispatch(normalizeStatus(raw)));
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

function startPolling() {
  // Native events (PositionChanged/PlaybackStateChanged/MediaOpened/
  // MediaFailed) are the source of truth. Polling on top of them doubled
  // every status update and re-rendered the player ~8x/s. Only fall back
  // to a slow poll if the event bridge could not subscribe at all.
  if (pollTimer || eventBridgeSubscribed) return;
  pollTimer = setInterval(async () => {
    if (!owner) { stopPolling(); return; }
    const generation = session.generation;
    try {
      const status = await call('getStatus');
      dispatch(status, generation);
      if (status.error && !status.isLoaded) stopPolling();
    } catch (_) { stopPolling(); }
  }, 1000);
}

class PlaybackHandle {
  constructor(mediaType) {
    this.mediaType = mediaType;
    this.onStatus = null;
    this.loaded = false;
  }
  setOnPlaybackStatusUpdate(callback) { this.onStatus = callback; }
  async loadAsync(source, initialStatus = {}, onStatus) {
    ensureEventBridge();
    if (onStatus) this.onStatus = onStatus;
    owner = this;
    const generation = beginLoad(session, source, null, -1, this.mediaType);
    this.generation = generation;
    this.loaded = false;
    lastDispatchedSignature = '';
    // Honest loading state first: controls stay visible and no code path
    // can mistake this for playing before native MediaOpened.
    dispatch(loadingStatus(this.mediaType, generation), generation);
    startPolling();
    let timeoutTimer = null;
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
      status = await loadNative(request);
      // No fallback in Testing: AUDIO_ENGINE_* failures surface
      // as-is with their structured diagnostic (status.diagnostic).
    } catch (error) {
      if (generation === session.generation) {
        dispatch(normalizeStatus({
          isLoaded: false, isPlaying: false, isBuffering: false,
          mediaType: this.mediaType, generation,
          error: error?.message || String(error),
          errorCode: error?.code || 'PLAYER_LOAD_ERROR',
          audioEngine: !!error?.diagnostic,
          diagnostic: error?.diagnostic || null,
          nativeLog: error?.nativeLog || '',
        }), generation, true);
        // A timed-out native load must not open later behind an error UI.
        invalidateSession(session);
        if (owner === this) owner = null;
        stopPolling();
        call('unload').catch(() => {});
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
    scheduleNativeCorrection(generation);
    const error = statusError(status);
    if (error && !status.isLoaded) { stopPolling(); throw error; }
    if (!status.isLoaded) {
      stopPolling();
      throw Object.assign(
        new Error('O player nativo não confirmou a abertura da mídia.'),
        {code: 'PLAYER_LOAD_ERROR'},
      );
    }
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
    return normalizeStatus({
      isLoaded: false, isPlaying: false, isBuffering: false,
      mediaType: this.mediaType, generation: this.generation,
    });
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
    lastDispatchedSignature = '';
    // Invalidate before the native call: any queued MediaOpened/status event
    // for the old source is stale by the time it reaches JS.
    invalidateSession(session);
    return call('unload');
  }
  async setPositionAsync(positionMillis) { return this.command('seekTo', positionMillis); }
  async setVolumeAsync(volume) { return this.command('setVolume', volume); }
  async setIsMutedAsync(muted) { return this.command('setMuted', muted); }
  async setRateAsync(rate) { return this.command('setRate', rate); }
  async replayAsync() { await this.setPositionAsync(0); return this.playAsync(); }
  async setStatusAsync(status = {}) {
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
    onPlaybackStatusUpdate} = props;
  const sourceKey = `${source?.uri || ''}#${source?.loadGeneration ?? ''}`;
  // Davi 0.5.8: audio restored but the grey clip surface stayed.
  // The native view collapses on active=false; a failed load must
  // deactivate it here too, not rely only on React unmounting the
  // island (which can outlive the component on RNW Composition).
  const [surfaceActive, setSurfaceActive] = useState(true);
  const firstFrameNotifiedRef = useRef(false);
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
  }

  useImperativeHandle(ref, () => handle, [handle]);

  useEffect(() => {
    let alive = true;
    handle.onStatus = status => {
      if (!alive) return;
      if (status.firstFrameReady && !firstFrameNotifiedRef.current) {
        firstFrameNotifiedRef.current = true;
        onReadyForDisplay?.(status);
      }
      onPlaybackStatusUpdate?.(status);
      if (status.error && !status.isLoaded) {
        setSurfaceActive(false);
        onError?.({
          message: status.error,
          code: status.errorCode || 'PLAYER_LOAD_ERROR',
          httpStatus: status.httpStatus || 0,
          nativeLog: status.nativeLog || '',
          ...nativeDiagnostics(status),
        });
      }
    };
    if (source?.uri) {
      handle
        .loadAsync(source, {
          shouldPlay: shouldPlay === true,
          // Flip opens the clip at the aligned position, not at 0.
          positionMillis: Number.isFinite(positionMillis)
            ? positionMillis
            : source?.initialPositionMillis,
        })
        .then(status => {
          if (!alive) return;
          if (status?.firstFrameReady && !firstFrameNotifiedRef.current) {
            firstFrameNotifiedRef.current = true;
            onReadyForDisplay?.(status);
          }
          onLoad?.(status);
        })
        .catch(error => { setSurfaceActive(false); if (alive) onError?.(error); });
    }
    return () => { alive = false; };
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
    />
  );
});

export default {Audio, Video, ResizeMode, onMediaButton};
