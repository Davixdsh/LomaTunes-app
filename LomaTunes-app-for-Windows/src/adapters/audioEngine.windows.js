/**
 * LomaAudioEngine on Windows (Testing opt-in).
 *
 * Unlike Android, there is no separate Sound here: mediaService
 * passes audioEngine:true in the load request and the native
 * PlayerEngine facade routes audio to the shared core, falling
 * back to MediaPlayer in the expo-av adapter on AUDIO_ENGINE_*.
 * The toggle is visible only in the Testing identity; the native
 * side re-checks identity + FFmpeg payload on every load.
 */
import appIdentity from '../appIdentity.json';
import { shouldUseAudioEngine, isAudioEngineErrorCode } from '../../../LomaTunes-app-for-Android/src/utils/audioEnginePolicy';

export function isAudioEngineToggleVisible() {
  return appIdentity?.testing === true;
}

export function isAudioEngineAvailable() {
  // Native re-checks Testing identity and ffmpeg\ffmpeg.exe at
  // load time and reports AUDIO_ENGINE_UNAVAILABLE, which the
  // adapter turns into the MediaPlayer fallback.
  return appIdentity?.testing === true;
}

export function audioEngineRequested(settings, rate) {
  return shouldUseAudioEngine({
    enabled: settings?.audioEngineEnabled === true,
    available: isAudioEngineAvailable(),
    rate,
    mediaType: 'audio',
  });
}

export async function createEngineSound() {
  throw Object.assign(new Error('Motor de áudio via facade Windows.'), {
    code: 'AUDIO_ENGINE_UNAVAILABLE',
  });
}

export { isAudioEngineErrorCode };
