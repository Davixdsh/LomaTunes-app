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

function parseStatus(raw) {
  const status = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {};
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
    audioEngine: true,
  };
}

class EngineSound {
  constructor() {
    this.onStatus = null;
    this.subscription = null;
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
    if (status.error || !status.isLoaded) {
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
  async setRateAsync(rate) {
    if (rate === 1) return this.getStatusAsync();
    // No rate control in this stage: honest rejection, mediaService
    // keeps the previous rate instead of pretending.
    throw Object.assign(new Error('Motor de áudio sem controle de velocidade.'), {
      code: 'AUDIO_ENGINE_RATE_UNSUPPORTED',
    });
  }
  async unloadAsync() {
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
