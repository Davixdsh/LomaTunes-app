/**
 * Pure player contract logic shared by the Windows expo-av adapter and its
 * Node tests. No React Native imports here.
 */
function extensionOf(source) {
  if (!source || typeof source !== 'object') return '';
  if (source.overrideFileExtensionAndroid) return String(source.overrideFileExtensionAndroid);
  if (source.ext) return String(source.ext);
  const path = String(source.uri || '').split(/[?#]/)[0];
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  return match ? match[1].toLowerCase() : '';
}

function buildLoadRequest(source, initialStatus = {}, mediaType = 'audio') {
  const uri = typeof source === 'string' ? source : source?.uri || source?.url || '';
  return {
    uri,
    // Headers go to the native player only; they are never logged here.
    headers: (source && typeof source === 'object' && source.headers) || {},
    mediaType,
    mimeType: source?.mimeType || source?.mime_type || '',
    protocol: source?.protocol || '',
    ext: extensionOf(source),
    shouldPlay: initialStatus.shouldPlay !== false,
    positionMs: Number.isFinite(initialStatus.positionMillis)
      ? initialStatus.positionMillis
      : -1,
    volume: Number.isFinite(initialStatus.volume) ? initialStatus.volume : 1,
    rate: Number.isFinite(initialStatus.rate) ? initialStatus.rate : 1,
    muted: initialStatus.isMuted === true,
    title: source?.title || initialStatus.title || '',
    artist: source?.artist || initialStatus.artist || '',
    album: source?.album || initialStatus.album || '',
    artworkUrl: source?.artworkUrl || source?.thumbnail || initialStatus.artworkUrl || '',
  };
}

function normalizeStatus(raw) {
  const status = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw || {};
  return {
    isLoaded: status.isLoaded === true,
    isPlaying: status.isPlaying === true,
    isBuffering: status.isBuffering === true,
    positionMillis: Number(status.positionMillis) || 0,
    durationMillis: Number(status.durationMillis) || 0,
    playableDurationMillis: Number(status.playableDurationMillis) || 0,
    rate: Number(status.rate) || 1,
    volume: Number.isFinite(status.volume) ? status.volume : 1,
    isMuted: status.isMuted === true,
    didJustFinish: status.didJustFinish === true,
    mediaType: status.mediaType || 'audio',
    videoWidth: Number(status.videoWidth) || 0,
    videoHeight: Number(status.videoHeight) || 0,
    httpStatus: Number(status.httpStatus) || 0,
    error: status.error || null,
    errorCode: status.errorCode || null,
  };
}

function statusError(status) {
  if (!status?.error) return null;
  return Object.assign(new Error(status.error), {
    code: status.errorCode || 'PLAYER_LOAD_ERROR',
    httpStatus: status.httpStatus || 0,
  });
}

module.exports = {buildLoadRequest, normalizeStatus, statusError, extensionOf};
