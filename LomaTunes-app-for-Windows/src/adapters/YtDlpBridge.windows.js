/**
 * Windows adapter with the SAME exports/contracts as Android's
 * src/native/YtDlpBridge.js, backed by the embedded-CPython TurboModule
 * (native/LomaTunesPython) instead of Chaquopy. Shared services can import
 * either file unchanged; Metro/platform resolution picks this one on Windows.
 * Python contract preserved: ytdlp.main.request_json(action, payloadJson).
 */
import NativeLomaTunesPython from '../specs/NativeLomaTunesPython';

// Module registration only proves the TurboModule exists. CPython being
// initialized, dependencies importing and search being ready are separate
// states reported by getPythonStatus() (native detailed status).
export function isAvailable() { return NativeLomaTunesPython != null; }
export function isModuleRegistered() { return isAvailable(); }
let statusCache = null;
export async function getPythonStatus() {
  if (!isAvailable()) return {success: false, module_registered: false,
    python_initialized: false, dependencies_ready: false, search_ready: false,
    stage: 'module-registration',
    error: 'TurboModule LomaTunesPython não registrado neste build.'};
  try {
    const s = JSON.parse(await NativeLomaTunesPython.getStatus());
    statusCache = s;
    return s;
  } catch (e) {
    return {success: false, module_registered: true, python_initialized: false,
      dependencies_ready: false, search_ready: false, stage: 'status-call',
      error: String(e?.message ?? e)};
  }
}
export async function isPythonReady() {
  const s = statusCache?.search_ready ? statusCache : await getPythonStatus();
  return s?.search_ready === true;
}

function unavailable() {
  return {success: false, code: 'NATIVE_MODULE_ERROR', stage: 'NATIVE_MODULE',
    error: 'CPython incorporado indisponível neste build Windows.',
    message: 'CPython incorporado indisponível neste build Windows.'};
}

// Identical in-flight requests share one native/Python execution. Native
// lanes already separate playback/catalog/lyrics; this also prevents the
// user search and recommendation builder from duplicating the same query.
const inFlightRequests = new Map();
let suggestionSequence = 0;
function logTiming(result) {
  const t = result?._timing;
  if (t) console.info(`[python] lane=${t.lane} action=${t.action} queueMs=${t.queueMs} execMs=${t.execMs} totalMs=${t.totalMs} outcome=${t.outcome}`);
  return result;
}
async function request(action, payload = {}) {
  if (!isAvailable()) return unavailable();
  const payloadJson = JSON.stringify(payload ?? {});
  const key = `${action}:${payloadJson}`;
  const existing = inFlightRequests.get(key);
  if (existing) return existing;
  const pending = (async () => {
    try {
      return logTiming(JSON.parse(await NativeLomaTunesPython.request(action, payloadJson)));
    } catch (e) {
      return {success: false, code: 'PYTHON_ERROR', stage: 'PYTHON',
        error: String(e?.message ?? e), message: String(e?.message ?? e)};
    } finally {
      if (inFlightRequests.get(key) === pending) inFlightRequests.delete(key);
    }
  })();
  inFlightRequests.set(key, pending);
  return pending;
}

export async function getSearchSuggestions(query) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (q.length < 2) return [];
  const sequence = ++suggestionSequence;
  const r = await request('search_suggestions', {query: q});
  // A slower answer for an older query must never replace newer typing.
  if (sequence !== suggestionSequence) return [];
  return r?.success && Array.isArray(r.suggestions) ? r.suggestions.slice(0, 6) : [];
}
export async function search(query, maxResults = 15, type = 'music') {
  const r = await request('search', {query, maxResults, type: type === 'video' ? 'video' : 'music'});
  const raw = r.tracks || r.results || [];
  const tracks = raw.map(t => ({...t, id: t.id || t.video_id, uri: t.uri || t.url || t.webpage_url,
    artworkUrl: t.artworkUrl || t.thumbnail || null, duration: t.duration || 0, sourceName: t.sourceName || 'youtube'}));
  if (!r.success) return {...r, tracks: [], count: 0, query, source: 'local-python'};
  return {...r, tracks, count: r.count || tracks.length, query: r.query || query, source: 'local-python'};
}
export async function readPublicPlaylist(provider, id) {
  const r = await request('import_playlist', {provider, id});
  if (!r.success) throw new Error(r.error || 'Não foi possível ler a playlist.');
  return r;
}
export async function extractInfo(url) {
  const r = await request('info', {url});
  return r.success ? {success: true, info: r.info || {}} : r;
}
export const getVideoInfo = extractInfo;
export async function getAudioFormats(url) { const r = await request('audio_formats', {url}); return r.success ? r : {...r, formats: []}; }
export async function getVideoFormats(url) { const r = await request('video_formats', {url}); return r.success ? r : {...r, formats: []}; }
export async function getStreamUrl(url, formatId = '', type = 'audio') { return request('stream_url', {url, formatId, type}); }
export async function getAudioStream(url, quality = 'high', options = {}) { return request('audio_stream', {url, quality, alternateClient: options?.alternateClient === true}); }
export async function getVideoStream(url, quality = '720p') { return request('video_stream', {url, quality}); }
export async function romanizeLyrics(lines, language = 'auto') {
  if (!isAvailable()) return unavailable();
  try { return logTiming(JSON.parse(await NativeLomaTunesPython.romanize(JSON.stringify({lines, language})))); }
  catch (e) { return {success: false, code: 'PYTHON_ERROR', error: String(e?.message ?? e)}; }
}
export async function getVideoFile(url, quality = '720p') { return request('video_file', {url, quality}); }
export async function getAudioFile(url, quality = 'high') { return request('audio_file', {url, quality}); }
export async function getStreamInfo(url) {
  const r = await request('stream_info', {url});
  return r.success ? {...r, audioFormats: r.audio_formats || [], videoFormats: r.video_formats || []} : r;
}
export async function cancelCurrentRequest() {
  if (!isAvailable()) return unavailable();
  try { return JSON.parse(await NativeLomaTunesPython.cancelCurrentRequest()); }
  catch (e) { return {success: false, error: String(e?.message ?? e)}; }
}
export async function cleanupCacheFiles(files = []) {
  return request('cache_cleanup', {files: Array.isArray(files) ? files : []});
}
export function logStreamEvent() { /* diagnostics hook; native logging lands with Stage 3 player */ }
export async function downloadOfflineTrack(url, artworkUrl = '') {
  // Python writes to %LOCALAPPDATA%\LomaTunes\offline (user data, not cache).
  return request('offline_download', {url, artworkUrl: artworkUrl || null});
}
export async function downloadAudio() { return {success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não habilitado.'}; }
export async function download() { return downloadAudio(); }
export async function downloadVideo() { return downloadAudio(); }
export async function cancelDownload() { return {success: true}; }
export async function getProgress() { return {success: true, progress: 0}; }
export async function getActiveDownloads() { return {success: true, downloads: []}; }
export async function getDownloadPath() { return {success: false, error: 'Indisponível no Windows ainda.'}; }
export function onDownloadEvent() { return () => {}; }
export const onProgress = onDownloadEvent;
export const onComplete = onDownloadEvent;
export const onError = onDownloadEvent;
export default {isAvailable, getPythonStatus, search, extractInfo, getAudioStream, getVideoStream, romanizeLyrics};

export async function youtubeAuthStatus() { return request('youtube_auth_status', {}); }
export async function youtubeAuthStart() { return request('youtube_auth_start', {}); }
export async function youtubeAuthPoll() { return request('youtube_auth_poll', {}); }
export async function youtubeAuthLogout() { return request('youtube_auth_logout', {}); }
export async function youtubeHistoryProgress(payload) { return request('youtube_history_progress', payload || {}); }
export async function youtubeHome(limit = 30) { return request('youtube_home', {limit}); }
