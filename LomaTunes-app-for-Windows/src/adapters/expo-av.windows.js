/**
 * Windows implementation of the expo-av surface shared code already uses.
 *
 * Android: expo-av (ExoPlayer). Windows: the native LomaTunesPlayer
 * TurboModule (Windows.Media.Playback.MediaPlayer) plus the
 * LomaTunesVideoView Fabric component for the video surface. Metro maps
 * 'expo-av' here, so Player.js / mediaService.js bundle unchanged.
 *
 * One native engine backs both Audio.Sound and Video: switching
 * audio<->videoclipe only swaps the source at the aligned position the
 * shared playbackAlignment logic computed, keeping queue and position.
 */
import React, {forwardRef, useEffect, useImperativeHandle, useRef} from 'react';
import NativeLomaTunesPlayer from '../specs/NativeLomaTunesPlayer';
import LomaTunesVideoView from '../specs/LomaTunesVideoViewNativeComponent';
import {buildLoadRequest, normalizeStatus, statusError} from './playerLogic.cjs';
import {createSession, beginLoad, applyNativeStatus, acceptMediaButton} from '../player/playerSession.cjs';

export const ResizeMode = {CONTAIN: 'contain', COVER: 'cover', STRETCH: 'stretch'};

let owner = null; // {onStatus} currently receiving playback events
const session = createSession(); // single central state/generation guard
let pollTimer = null;
const mediaButtonListeners = new Set();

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

function dispatch(status, generation = session.generation) {
  // Late native/poll events from a previous track never reach the UI.
  if (!applyNativeStatus(session, generation, status)) return false;
  owner?.onStatus?.(status);
  return true;
}
export function getPlayerSession() { return session; }

function ensureEventBridge() {
  if (ensureEventBridge.done || !NativeLomaTunesPlayer) return;
  ensureEventBridge.done = true;
  const subscribe = (event, handler) => {
    // Codegen EventEmitters are exposed directly on the TurboModule.
    const emitter = NativeLomaTunesPlayer[event];
    if (emitter && typeof emitter.addListener === 'function') {
      emitter.addListener(handler);
    } else if (typeof NativeLomaTunesPlayer.addListener === 'function') {
      NativeLomaTunesPlayer.addListener(event, handler);
    }
  };
  subscribe('onPlaybackStatus', raw => dispatch(normalizeStatus(raw)));
  subscribe('onMediaButton', raw => {
    let button = null;
    try { button = JSON.parse(raw)?.button; } catch (_) {}
    if (button && acceptMediaButton(session, button)) mediaButtonListeners.forEach(cb => cb(button));
  });
}

/** SMTC next/previous: the shared JS queue decides what plays next. */
export function onMediaButton(callback) {
  ensureEventBridge();
  mediaButtonListeners.add(callback);
  return () => mediaButtonListeners.delete(callback);
}

function startPolling() {
  if (pollTimer) return;
  // Position events from native are throttled; polling keeps lyrics/progress
  // smooth exactly like expo-av status updates did on Android.
  pollTimer = setInterval(async () => {
    if (!owner) return;
    const generation = session.generation;
    try { dispatch(await call('getStatus'), generation); } catch (_) {}
  }, 250);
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
    startPolling();
    const request = buildLoadRequest(source, initialStatus, this.mediaType);
    const status = await call('load', JSON.stringify(request));
    this.loaded = status.isLoaded;
    dispatch(status, generation);
    const error = statusError(status);
    if (error && !status.isLoaded) throw error;
    return status;
  }
  async getStatusAsync() { return call('getStatus'); }
  async playAsync() { owner = this; return call('play'); }
  async pauseAsync() { return call('pause'); }
  async stopAsync() { return call('stop'); }
  async unloadAsync() {
    if (owner === this) owner = null;
    if (!owner && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    this.loaded = false;
    return call('unload');
  }
  async setPositionAsync(positionMillis) { return call('seekTo', positionMillis); }
  async setVolumeAsync(volume) { return call('setVolume', volume); }
  async setIsMutedAsync(muted) { return call('setMuted', muted); }
  async setRateAsync(rate) { return call('setRate', rate); }
  async replayAsync() { await this.setPositionAsync(0); return this.playAsync(); }
  async setStatusAsync(status = {}) {
    let result = await this.getStatusAsync();
    if (Number.isFinite(status.positionMillis)) {
      result = await this.setPositionAsync(status.positionMillis);
    }
    if (Number.isFinite(status.volume)) result = await this.setVolumeAsync(status.volume);
    if (typeof status.isMuted === 'boolean') result = await this.setIsMutedAsync(status.isMuted);
    if (Number.isFinite(status.rate)) result = await this.setRateAsync(status.rate);
    if (status.shouldPlay === true) result = await this.playAsync();
    else if (status.shouldPlay === false) result = await this.pauseAsync();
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
  const {source, style, resizeMode, shouldPlay, onLoad, onError,
    onPlaybackStatusUpdate} = props;
  const sourceKey = `${source?.uri || ''}#${source?.loadGeneration ?? ''}`;

  useImperativeHandle(ref, () => handle, [handle]);

  useEffect(() => {
    let alive = true;
    handle.onStatus = status => {
      if (!alive) return;
      if (status.error && !status.isLoaded) onError?.(status.error);
      else onPlaybackStatusUpdate?.(status);
    };
    if (source?.uri) {
      handle
        .loadAsync(source, {shouldPlay: shouldPlay === true})
        .then(status => { if (alive) onLoad?.(status); })
        .catch(error => { if (alive) onError?.(error?.message || String(error)); });
    }
    return () => { alive = false; };
    // sourceKey captures uri+generation; callbacks are read fresh via refs
    // in shared code (statusHandlerRef), matching Android behaviour.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey]);

  return (
    <LomaTunesVideoView
      style={style}
      resizeMode={resizeMode || ResizeMode.CONTAIN}
      active
    />
  );
});

export default {Audio, Video, ResizeMode, onMediaButton};
