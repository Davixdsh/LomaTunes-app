/**
 * LomaAudioEngine Android bridge.
 *
 * In Testing builds this is the ONLY audio mechanism: expo-av /
 * ExoPlayer audio is never called, there is no fallback, and
 * failures surface with structured diagnostics. Windows gets
 * src/adapters/audioEngine.windows.js via Metro (flag-in-load-
 * request path through the expo-av adapter, forced in Testing).
 */
import { NativeModules, NativeEventEmitter, Platform } from 'react-native';
import { shouldUseAudioEngine, isAudioEngineErrorCode } from '../utils/audioEnginePolicy';
import { parseTrackDurationMs } from '../utils/audioTransitionController';

const nativeModule = Platform.OS === 'android' ? NativeModules.LomaAudioEngine : null;

export function isAudioEngineToggleVisible() {
  return nativeModule?.testingBuild === true;
}

export function isAudioEngineTestingBuild() {
  return nativeModule?.testingBuild === true;
}

export function isAudioEngineAvailable() {
  return nativeModule?.available === true;
}

export function audioEngineRequested() {
  return shouldUseAudioEngine({
    testingBuild: isAudioEngineTestingBuild(),
    mediaType: 'audio',
  });
}

/**
 * Transition bridge (same JS-facing contract as Windows'
 * audioEngine.windows.js): setTransitionMode(mode, crossfadeMs, transitionId),
 * prepareNext(track), cancelPrepareNext().
 * Each resolves with the parsed native status, whose
 * `transition` object carries mode/coreMode/state/event/
 * eventSeq/result/stage/fromTrackId/toTrackId. Events also
 * stream via addTransitionListener (dedupe by eventSeq).
 */
export const TRANSITION_MODES = ['off', 'crossfade'];

export function normalizeTransitionMode(mode) {
  const normalized = String(mode || '')
    .toLowerCase()
    .replace(/[-_\s]/g, '');
  if (normalized === 'off' || normalized === 'none' || normalized === 'disabled') return 'off';
  if (normalized === 'crossfade') return 'crossfade';
  // A stored 'automix' migrates to Crossfade.
  if (normalized === 'automix') return 'crossfade';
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
    // Crossfade audit line from the native core (diagnostic
    // only; controller logs it, never treats it as state).
    audit: typeof transition.audit === 'string' ? transition.audit : '',
  };
}

function parseStatus(raw) {
  const status = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {};
  const transition = parseTransition(status.transition);
  return {
    isLoaded: status.isLoaded === true,
    isPlaying: status.isLoaded === true && status.isPlaying === true,
    isBuffering: status.isBuffering === true,
    positionMillis: Number(status.positionMillis) || 0,
    durationMillis: Number(status.durationMillis) || 0,
    playableDurationMillis: Number(status.playableDurationMillis) || 0,
    rate: 1,
    volume: Number.isFinite(status.volume) ? status.volume : 1,
    isMuted: status.isMuted === true,
    didJustFinish: status.didJustFinish === true,
    error: status.error || null,
    errorCode: status.errorCode || null,
    diagnostic: status.diagnostic || null,
    transition,
    transitionState: transition.state,
    transitionEvent: transition.event,
    isTransitioning: transition.state === 'crossfading',
    transitionCompleted: transition.state === 'completed'
      && transition.event === 'transitionCompleted',
    audioEngine: true,
  };
}

function requireNativeModule() {
  if (!nativeModule) {
    throw Object.assign(new Error('Motor de áudio indisponível neste build.'), {
      code: 'AUDIO_ENGINE_UNAVAILABLE',
    });
  }
  return nativeModule;
}

export async function setTransitionMode(mode, crossfadeMs = 0, transitionId = '') {
  // Also accepts the object form:
  // setTransitionMode({mode, crossfadeDurationMs, transitionId}).
  // transitionId is audit correlation only and is forwarded
  // to the native bridge so its set-mode lines carry the
  // same tx as the prepare that follows.
  transitionId = String(transitionId || '').slice(0, 64);
  if (mode && typeof mode === 'object') {
    crossfadeMs = mode.crossfadeMs ?? mode.crossfadeDurationMs ?? 0;
    transitionId = String(mode.transitionId || '').slice(0, 64);
    mode = mode.mode;
  }
  const normalized = normalizeTransitionMode(mode);
  if (!normalized) {
    throw Object.assign(new Error(`Modo de transição inválido: ${mode}`), {
      code: 'AUDIO_ENGINE_TRANSITION_INVALID_MODE',
    });
  }
  return parseStatus(await requireNativeModule().setTransitionMode(
    normalized,
    Number.isFinite(crossfadeMs) ? Math.max(0, crossfadeMs) : 0,
    transitionId,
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
    // Audit correlation id + why prepareNext was requested.
    transitionId: String(track?.transitionId || '').slice(0, 64),
    auditReason: String(track?.reason || '').slice(0, 64),
  };
  return parseStatus(
    await requireNativeModule().prepareNext(JSON.stringify(request)),
  );
}

export async function cancelPrepareNext() {
  return parseStatus(await requireNativeModule().cancelPrepareNext());
}

export async function skipToNext() {
  return parseStatus(await requireNativeModule().skipToNext());
}

// Aliases probed by the shared transition controller.
export const cancelTransition = cancelPrepareNext;
export const cancelPreparedNext = cancelPrepareNext;
export const clearNext = cancelPrepareNext;
export const completeTransition = skipToNext;
export const finishTransition = skipToNext;
export const skipTransition = skipToNext;

export function addTransitionListener(callback) {
  if (!nativeModule) return () => {};
  const emitter = new NativeEventEmitter(nativeModule);
  const subscription = emitter.addListener(
    'lomaAudioEngineTransition',
    raw => callback(parseTransition(raw)),
  );
  return () => subscription?.remove?.();
}

class EngineSound {
  constructor() {
    this.onStatus = null;
    this.subscription = null;
    this.pollTimer = null;
  }

  // Status samples must never depend on a single channel: on the
  // TiVo the event ticker stopped delivering while audio kept
  // playing (progress frozen at 0:01, pause/seek/instrumental all
  // reading a stale position). Polling the native status at the
  // ticker's own cadence keeps position/isPlaying fresh even if
  // the event channel dies; duplicate samples are harmless.
  startPolling() {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      nativeModule.getStatus()
        .then(raw => this.onStatus?.(parseStatus(raw)))
        .catch(() => {});
    }, 250);
  }

  stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  setOnPlaybackStatusUpdate(callback) {
    this.onStatus = callback;
  }

  async loadAsync(source, initialStatus = {}, onStatus) {
    if (onStatus) this.onStatus = onStatus;
    const emitter = new NativeEventEmitter(nativeModule);
    this.subscription = emitter.addListener('lomaAudioEngineStatus', (raw) => {
      this.onStatus?.(parseStatus(raw));
    });
    const request = {
      trackId: String(
        source?.trackId || source?.id || initialStatus.trackId || '',
      ),
      uri: source?.uri || '',
      headers: source?.headers || {},
      positionMs: Number.isFinite(initialStatus.positionMillis)
        ? initialStatus.positionMillis : 0,
      durationMs: Number(source?.durationMillis) || 0,
      volume: Number.isFinite(initialStatus.volume) ? initialStatus.volume : 1,
      muted: initialStatus.isMuted === true,
      shouldPlay: initialStatus.shouldPlay !== false,
      title: source?.title || 'LomaTunes',
      artist: source?.artist || '',
      generation: Number(initialStatus.generation) || 0,
    };
    const status = parseStatus(await nativeModule.load(JSON.stringify(request)));
    this.onStatus?.(status);
    if (!status.error && status.isLoaded) this.startPolling();
    if (status.error || !status.isLoaded) {
      this.stopPolling();
      this.subscription?.remove();
      this.subscription = null;
      throw Object.assign(new Error(status.error || 'Motor de áudio indisponível.'), {
        code: status.errorCode || 'AUDIO_ENGINE_LOAD_FAILED',
        diagnostic: status.diagnostic || null,
      });
    }
    return status;
  }

  async command(method, ...args) {
    const status = parseStatus(await nativeModule[method](...args));
    this.onStatus?.(status);
    return status;
  }

  async playAsync() { return this.command('play'); }
  async pauseAsync() { return this.command('pause'); }
  async stopAsync() { return this.command('stop'); }
  async setPositionAsync(positionMillis) { return this.command('seekTo', positionMillis); }
  async setVolumeAsync(volume) { return this.command('setVolume', volume); }
  async setIsMutedAsync(muted) { return this.command('setMuted', muted); }
  async getStatusAsync() { return parseStatus(await nativeModule.getStatus()); }
  async setTransitionModeAsync(mode, crossfadeMs, transitionId = '') {
    const status = await setTransitionMode(mode, crossfadeMs, transitionId);
    this.onStatus?.(status);
    return status;
  }
  async prepareNextAsync(track) {
    const status = await prepareNext(track);
    this.onStatus?.(status);
    return status;
  }
  async skipToNextAsync() {
    const status = await skipToNext();
    this.onStatus?.(status);
    return status;
  }
  async cancelPrepareNextAsync() {
    const status = await cancelPrepareNext();
    this.onStatus?.(status);
    return status;
  }
  async setRateAsync(rate) {
    if (rate === 1) return this.getStatusAsync();
    // No rate control in this stage: honest rejection, mediaService
    // keeps the previous rate instead of pretending.
    throw Object.assign(new Error('Motor de áudio sem controle de velocidade.'), {
      code: 'AUDIO_ENGINE_RATE_UNSUPPORTED',
    });
  }
  async unloadAsync() {
    this.stopPolling();
    this.subscription?.remove();
    this.subscription = null;
    return this.command('unload');
  }
}

export async function createEngineSound(source, initialStatus, onStatus) {
  const sound = new EngineSound();
  const status = await sound.loadAsync(source, initialStatus, onStatus);
  return { sound, status };
}

export { isAudioEngineErrorCode };
