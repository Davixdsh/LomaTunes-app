/**
 * LomaAudioEngine opt-in policy (pure, no React Native imports).
 *
 * The engine is Testing-only and off by default. It is used for
 * AUDIO only (videoclip keeps its current surface on both
 * platforms), only at rate 1 (no rate control in this stage), and
 * only when the platform reports it available (Windows Testing
 * identity + bundled FFmpeg; Android Testing build + JNI library
 * + FFmpeg payload). Every engine failure falls back to the
 * default player (MediaPlayer / ExoPlayer) with the same source.
 */
export function shouldUseAudioEngine({ enabled, available, rate, mediaType } = {}) {
  if (enabled !== true || available !== true) return false;
  if (mediaType && mediaType !== 'audio') return false;
  const effectiveRate = Number.isFinite(rate) ? rate : 1;
  return effectiveRate === 1;
}

export function isAudioEngineErrorCode(code) {
  return typeof code === 'string' && code.startsWith('AUDIO_ENGINE_');
}

export function normalizeAudioEngineEnabled(value) {
  return value === true;
}
