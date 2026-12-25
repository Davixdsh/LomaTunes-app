/**
 * LomaAudioEngine on Windows.
 *
 * In the Testing identity this is the ONLY audio mechanism:
 * mediaService/adapter force audioEngine:true, the native
 * PlayerEngine routes audio to the shared core, MediaPlayer
 * audio is inaccessible and there is no fallback. Failures
 * surface with structured diagnostics.
 */
import appIdentity from '../appIdentity.json';
import NativeLomaTunesPlayer from '../specs/NativeLomaTunesPlayer';
import { shouldUseAudioEngine, isAudioEngineErrorCode } from '../../../LomaTunes-app-for-Android/src/utils/audioEnginePolicy';
import {parseTrackDurationMs} from '../../../LomaTunes-app-for-Android/src/utils/audioTransitionController';

export function isAudioEngineToggleVisible() {
  return appIdentity?.testing === true;
}

export function isAudioEngineTestingBuild() {
  return appIdentity?.testing === true;
}

export function isAudioEngineAvailable() {
  return appIdentity?.testing === true;
}

export function audioEngineRequested() {
  return shouldUseAudioEngine({
    testingBuild: isAudioEngineTestingBuild(),
    mediaType: 'audio',
  });
}

export async function createEngineSound() {
  throw Object.assign(new Error('Motor de áudio via facade Windows.'), {
    code: 'AUDIO_ENGINE_UNAVAILABLE',
  });
}

export { isAudioEngineErrorCode };

/**
 * Transition bridge (same JS-facing contract as Android's
 * audioEngineService): setTransitionMode(mode, crossfadeMs,
 * autoMixMaxMs), prepareNext(track), cancelPrepareNext().
 * Each resolves with the parsed native status, whose
 * `transition` object carries mode/coreMode/state/event/
 * eventSeq/result/stage/fromTrackId/toTrackId. Transition
 * events also stream via addTransitionListener (dedupe by
 * eventSeq against status-embedded copies).
 */
export const TRANSITION_MODES = ['off', 'crossfade', 'automix'];

export function normalizeTransitionMode(mode) {
  const normalized = String(mode || '')
    .toLowerCase()
    .replace(/[-_\s]/g, '');
  if (normalized === 'off' || normalized === 'none' || normalized === 'disabled') return 'off';
  if (normalized === 'crossfade') return 'crossfade';
  if (normalized === 'automix') return 'automix';
  return null;
}

export function parseTransition(raw) {
  const transition = typeof raw === 'string'
    ? (() => { try { return JSON.parse(raw || '{}'); } catch (_) { return {}; } })()
    : raw || {};
  return {
    mode: normalizeTransitionMode(transition.mode) || 'off',
    coreMode: normalizeTransitionMode(transition.coreMode) || 'off',
    crossfadeMs: Number(transition.crossfadeMs) || 0,
    autoMixMaxMs: Number(transition.autoMixMaxMs) || 0,
    autoMixSupported: transition.autoMixSupported === true,
    state: transition.state || 'idle',
    event: transition.event || '',
    eventSeq: Number(transition.eventSeq) || 0,
    result: transition.result || '',
    stage: transition.stage || '',
    message: transition.message || '',
    currentTrackId: transition.currentTrackId || '',
    nextTrackId: transition.nextTrackId || '',
    fromTrackId: transition.fromTrackId || '',
    toTrackId: transition.toTrackId || '',
    generation: Number(transition.generation) || 0,
    nextGeneration: Number(transition.nextGeneration) || 0,
    positionMillis: Number(transition.positionMillis) || 0,
    durationMillis: Number(transition.durationMillis) || 0,
    plan: transition.plan && typeof transition.plan === 'object'
      ? transition.plan : null,
  };
}

function parseNativeStatus(raw) {
  const status = typeof raw === 'string'
    ? (() => { try { return JSON.parse(raw || '{}'); } catch (_) { return {}; } })()
    : raw || {};
  const transition = parseTransition(status.transition);
  return {
    ...status,
    transition,
    transitionState: transition.state,
    transitionEvent: transition.event,
    isTransitioning: transition.state === 'crossfading',
    transitionCompleted: transition.state === 'completed'
      && transition.event === 'transitionCompleted',
  };
}

function nativePlayer() {
  if (!NativeLomaTunesPlayer) {
    throw Object.assign(
      new Error('Player nativo Windows indisponível neste build.'),
      {code: 'AUDIO_ENGINE_UNAVAILABLE'},
    );
  }
  return NativeLomaTunesPlayer;
}

export async function setTransitionMode(mode, crossfadeMs = 0, autoMixMaxMs = 0) {
  // Also accepts the object form:
  // setTransitionMode({mode, crossfadeDurationMs, autoMixMaxDurationMs})
  if (mode && typeof mode === 'object') {
    crossfadeMs = mode.crossfadeMs ?? mode.crossfadeDurationMs ?? 0;
    autoMixMaxMs = mode.autoMixMaxMs ?? mode.autoMixMaxDurationMs ?? 0;
    mode = mode.mode;
  }
  const normalized = normalizeTransitionMode(mode);
  if (!normalized) {
    throw Object.assign(new Error(`Modo de transição inválido: ${mode}`), {
      code: 'AUDIO_ENGINE_TRANSITION_INVALID_MODE',
    });
  }
  return parseNativeStatus(await nativePlayer().setTransitionMode(
    normalized,
    Number.isFinite(crossfadeMs) ? Math.max(0, crossfadeMs) : 0,
    Number.isFinite(autoMixMaxMs) ? Math.max(0, autoMixMaxMs) : 0,
  ));
}

/**
 * track: {id|trackId, uri, headers, durationMs|durationMillis,
 * generation, title, artist, album, artworkUrl}
 */
export async function prepareNext(track) {
  const nested = track?.track || {};
  const request = {
    trackId: String(
      track?.trackId || track?.id || nested.trackId || nested.id
      || nested.videoId || '',
    ),
    uri: track?.uri || track?.url || nested.uri || nested.url || '',
    headers: track?.headers || {},
    durationMs: parseTrackDurationMs(track) || parseTrackDurationMs(nested),
    generation: Number(track?.generation) || 0,
    title: track?.title || nested.title || '',
    artist: track?.artist || nested.artist || '',
    album: track?.album || nested.album || '',
    artworkUrl: track?.artworkUrl || nested.artworkUrl || '',
  };
  return parseNativeStatus(
    await nativePlayer().prepareNext(JSON.stringify(request)),
  );
}

export async function cancelPrepareNext() {
  return parseNativeStatus(await nativePlayer().cancelPrepareNext());
}

export async function skipToNext() {
  return parseNativeStatus(await nativePlayer().skipToNext());
}

// Aliases probed by the shared transition controller.
export const cancelTransition = cancelPrepareNext;
export const cancelPreparedNext = cancelPrepareNext;
export const clearNext = cancelPrepareNext;
export const completeTransition = skipToNext;
export const finishTransition = skipToNext;
export const skipTransition = skipToNext;

export function addTransitionListener(callback) {
  const emitter = NativeLomaTunesPlayer?.onTransition;
  if (emitter && typeof emitter.addListener === 'function') {
    const subscription = emitter.addListener(raw => callback(parseTransition(raw)));
    return () => subscription?.remove?.();
  }
  if (typeof NativeLomaTunesPlayer?.addListener === 'function') {
    const subscription = NativeLomaTunesPlayer.addListener(
      'onTransition',
      raw => callback(parseTransition(raw)),
    );
    return () => subscription?.remove?.();
  }
  return () => {};
}
