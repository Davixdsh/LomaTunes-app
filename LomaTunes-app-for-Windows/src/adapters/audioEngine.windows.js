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
import { shouldUseAudioEngine, isAudioEngineErrorCode } from '../../../LomaTunes-app-for-Android/src/utils/audioEnginePolicy';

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
