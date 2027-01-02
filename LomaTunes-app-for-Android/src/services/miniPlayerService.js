/**
 * Bridge to the native floating miniplayer: always-on-top Win32 window
 * on Windows (LomaTunesMiniPlayer TurboModule) and a draggable
 * draw-over-other-apps overlay on Android (LomaFloatingMiniPlayer,
 * Davi 2026-12-26), so it keeps floating after leaving the app while
 * the foreground service keeps playback alive. Same show/update/
 * updatePosition/hide contract and action JSON on both platforms.
 * Android needs the special overlay access: the first show() opens
 * the system settings screen and resolves not-visible until granted.
 */
import {
  DeviceEventEmitter, NativeModules, Platform, TurboModuleRegistry,
} from 'react-native';
import { parseMiniPlayerAction } from '../utils/miniPlayerState';

let cachedModule;
let moduleResolved = false;
let actionListeners = new Set();
let bridgeSubscribed = false;
const recentActions = new Map();

// Actions arrive twice by design (event bridge + queue drained on the
// position tick); deliver each physical click once.
function dispatchAction(parsed, dedupe = true) {
  if (!parsed) return false;
  if (dedupe) {
    const key = `${parsed.action}:${parsed.positionMs || ''}`;
    const now = Date.now();
    if (now - (recentActions.get(key) || 0) < 700) return true;
    recentActions.set(key, now);
  }
  if (parsed.action === 'close') setMiniVisible(false);
  let handled = false;
  actionListeners.forEach((cb) => { handled = true; cb(parsed); });
  // Detached (outside Player): the registered session still drives
  // toggle/next/previous/seek. While the Player is mounted its own
  // listener handles actions, so never deliver twice.
  if (!handled && playerSession?.onAction) {
    handled = true;
    playerSession.onAction(parsed);
  }
  return handled;
}

/**
 * In-app transport request from the bottom now-playing bar. It drives
 * the same registered Player session as the floating miniplayer (one
 * queue, one player); with no session, toggle/seek fall back to the
 * global audio instance and next/previous honestly do nothing.
 */
export async function requestPlaybackAction(action, positionMs) {
  const parsed = { action };
  if (action === 'seek') parsed.positionMs = Math.max(0, Math.round(Number(positionMs) || 0));
  if (dispatchAction(parsed, false)) return true;
  try {
    const media = await import('./mediaService');
    if (action === 'toggle') {
      if (media.getPlaybackStatus().isPlaying) await media.pauseAudio();
      else await media.resumeAudio();
      return true;
    }
    if (action === 'seek') {
      await media.seekTo(parsed.positionMs);
      return true;
    }
  } catch (_) {}
  return false;
}

function nativeModule() {
  if (!moduleResolved) {
    moduleResolved = true;
    try {
      cachedModule = Platform.OS === 'windows'
        ? TurboModuleRegistry.get('LomaTunesMiniPlayer')
        : Platform.OS === 'android'
          ? NativeModules.LomaFloatingMiniPlayer
          : null;
    } catch (_) {
      cachedModule = null;
    }
  }
  return cachedModule || null;
}

export function isMiniPlayerAvailable() {
  return nativeModule() != null;
}

let androidBridgeSubscribed = false;
function ensureAndroidNotificationBridge() {
  if (Platform.OS !== 'android' || androidBridgeSubscribed) return;
  androidBridgeSubscribed = true;
  // Notification previous/play-pause/next (LomaAudioEngineService)
  // drives the same Player session as the in-app miniplayer.
  DeviceEventEmitter.addListener('lomaMediaAction', (action) => {
    if (['toggle', 'next', 'previous'].includes(action)
      && !dispatchAction({ action }, false)) {
      requestPlaybackAction(action).catch(() => {});
    }
  });
}

let androidOverlayBridgeSubscribed = false;
function ensureAndroidOverlayBridge() {
  if (Platform.OS !== 'android' || androidOverlayBridgeSubscribed) return;
  androidOverlayBridgeSubscribed = true;
  DeviceEventEmitter.addListener('lomaFloatingMiniPlayerAction', (raw) => {
    dispatchAction(parseMiniPlayerAction(raw));
  });
  // Overlay shown after returning from the permission settings:
  // sync visibility so state/position ticks start flowing.
  DeviceEventEmitter.addListener('lomaFloatingMiniPlayerVisibility', (value) => {
    setMiniVisible(value === 'visible');
  });
}

function ensureActionBridge() {
  ensureAndroidNotificationBridge();
  ensureAndroidOverlayBridge();
  const mod = nativeModule();
  if (!mod || bridgeSubscribed || Platform.OS !== 'windows') return;
  const handler = (raw) => dispatchAction(parseMiniPlayerAction(raw));
  // Codegen EventEmitters are exposed directly on the TurboModule (same
  // pattern as the Windows expo-av adapter).
  const emitter = mod.onMiniPlayerAction;
  if (emitter && typeof emitter.addListener === 'function') {
    emitter.addListener(handler);
    bridgeSubscribed = true;
  } else if (typeof mod.addListener === 'function') {
    mod.addListener('onMiniPlayerAction', handler);
    bridgeSubscribed = true;
  }
}

/** Subscribe to miniplayer actions (toggle/next/previous/seek/close/open). */
export function onMiniPlayerAction(callback) {
  ensureActionBridge();
  actionListeners.add(callback);
  return () => actionListeners.delete(callback);
}

export async function showMiniPlayer(state) {
  const mod = nativeModule();
  if (!mod) return false;
  ensureActionBridge();
  try {
    const visible = (await mod.show(JSON.stringify(state))) === 'visible';
    setMiniVisible(visible);
    return visible;
  } catch (_) {
    return false;
  }
}

export async function updateMiniPlayer(state) {
  const mod = nativeModule();
  if (!mod) return false;
  try {
    return (await mod.update(JSON.stringify(state))) === 'visible';
  } catch (_) {
    return false;
  }
}

/** Lightweight position tick; the native window interpolates between ticks. */
export async function updateMiniPlayerPosition(positionMs, durationMs, isPlaying) {
  const mod = nativeModule();
  if (!mod) return false;
  try {
    const result = await mod.updatePosition(
      Math.max(0, Math.round(Number(positionMs) || 0)),
      Math.max(0, Math.round(Number(durationMs) || 0)),
      isPlaying === true,
    );
    // Native queues actions and drains them here ("visible|{...}|{...}"):
    // play/next/previous/seek must work even if the event bridge never
    // delivered (0.3.0: only the native X responded).
    const parts = String(result || '').split('|');
    for (const raw of parts.slice(1)) {
      dispatchAction(parseMiniPlayerAction(raw));
    }
    if (parts[0] !== 'visible') setMiniVisible(false);
    return parts[0] === 'visible';
  } catch (_) {
    return false;
  }
}

export async function hideMiniPlayer() {
  const mod = nativeModule();
  if (!mod) return false;
  try {
    await mod.hide();
    setMiniVisible(false);
    return true;
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Playback session controller (miniplayer + autoplay outside the Player).
//
// Davi: leaving the Player must not close the miniplayer, and a song
// ending outside the Player must autoplay the next one. The queue
// controls/status handler live in the Player hooks, so the Player
// registers its session here; on unmount the session detaches instead
// of dying, this controller forwards global playback status to it
// (didJustFinish -> advance) and keeps the miniplayer tick/state
// alive. Returning to the Player registers a fresh session. Closing
// the miniplayer (its X or the Player button) or switching profile
// clears visibility; app close ends the process with the window.
// ---------------------------------------------------------------------------
let miniVisible = false;
const miniVisibleListeners = new Set();
let playerSession = null;
let sessionDetached = false;
let detachedStatusUnsubscribe = null;
let miniTickTimer = null;

function setMiniVisible(visible) {
  if (miniVisible === visible) return;
  miniVisible = visible;
  miniVisibleListeners.forEach((cb) => cb(visible));
  if (visible) startMiniTick();
  else stopMiniTick();
}

export function isMiniPlayerVisible() {
  return miniVisible;
}

export function onMiniPlayerVisibilityChange(callback) {
  miniVisibleListeners.add(callback);
  return () => miniVisibleListeners.delete(callback);
}

function startMiniTick() {
  if (miniTickTimer) return;
  miniTickTimer = setInterval(() => {
    // Mounted Player runs its own tick; controller tick is detached-only.
    if (sessionDetached) playerSession?.tick?.();
  }, 100);
}

function stopMiniTick() {
  if (miniTickTimer) clearInterval(miniTickTimer);
  miniTickTimer = null;
}

/** Player registers its live session (controls/status/tick/save). */
export function registerPlayerSession(session) {
  playerSession = session || null;
  sessionDetached = false;
  if (detachedStatusUnsubscribe) {
    detachedStatusUnsubscribe();
    detachedStatusUnsubscribe = null;
  }
}

/** Player unmounted: keep the session for miniplayer + autoplay. */
export function detachPlayerSession() {
  if (!playerSession || sessionDetached) return;
  sessionDetached = true;
  // Forward global status so a natural end outside the Player still
  // advances the queue and autoplays (finish guard dedupes).
  import('./mediaService').then(({ onPlaybackStatusChange }) => {
    if (!sessionDetached || !playerSession) return;
    detachedStatusUnsubscribe = onPlaybackStatusChange((status) => {
      if (!sessionDetached || !playerSession) return;
      playerSession.onStatus?.({
        isLoaded: status.isLoaded,
        isPlaying: status.isPlaying,
        positionMillis: status.position || 0,
        durationMillis: status.duration || 0,
        didJustFinish: status.didJustFinish,
        error: status.error,
        errorCode: status.errorCode || null,
        mediaType: 'audio',
        diagnostic: status.diagnostic,
        // Transition identity must reach the detached session too,
        // or completion outside the Player never advances the track.
        transition: status.transition || null,
        transitionState: status.transitionState || null,
        transitionEvent: status.transitionEvent || null,
        isTransitioning: status.isTransitioning === true,
        transitionCompleted: status.transitionCompleted === true,
      });
      playerSession.saveQueue?.();
    });
  }).catch(() => {});
  if (miniVisible) startMiniTick();
}

/** Profile switch / explicit stop: nothing leaks to the next profile. */
export function clearPlayerSession() {
  playerSession = null;
  sessionDetached = false;
  if (detachedStatusUnsubscribe) {
    detachedStatusUnsubscribe();
    detachedStatusUnsubscribe = null;
  }
  setMiniVisible(false);
}

/** Playlist menu insertion into the live/detached Player queue. */
export function insertIntoPlayerQueue(track, position) {
  if (!playerSession?.insertQueueTrack) return null;
  return playerSession.insertQueueTrack(track, position);
}
export function hasPlayerSession() { return !!playerSession; }

ensureAndroidNotificationBridge();
