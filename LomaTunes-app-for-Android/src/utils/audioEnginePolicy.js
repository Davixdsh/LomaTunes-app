/**
 * LomaAudioEngine policy (pure, no React Native imports).
 *
 * Davi override: in Testing builds (Windows Testing identity /
 * Android Testing build flag) the engine is the ONLY audio
 * mechanism. The old players (MediaPlayer / expo-av ExoPlayer)
 * are disabled and inaccessible for audio, there is no automatic
 * fallback and no dual playback; failures surface with structured
 * diagnostics. Videoclip keeps its current surface. In the main
 * app the engine is never used.
 */
export function shouldUseAudioEngine({ testingBuild, mediaType } = {}) {
  if (testingBuild !== true) return false;
  if (mediaType && mediaType !== 'audio') return false;
  return true;
}

export function isAudioEngineErrorCode(code) {
  return typeof code === 'string' && code.startsWith('AUDIO_ENGINE_');
}

export function normalizeAudioEngineEnabled(value) {
  return value === true;
}
