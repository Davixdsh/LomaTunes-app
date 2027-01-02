/**
 * Windows adapter with the SAME exports/contracts as Android's
 * src/native/YtDlpBridge.js, backed by the embedded-CPython TurboModule
 * (native/LomaTunesPython) instead of Chaquopy. Shared services can import
 * either file unchanged; Metro/platform resolution picks this one on Windows.
 * Python contract preserved: ytdlp.main.request_json(action, payloadJson).
 */
import NativeLomaTunesPython from '../specs/NativeLomaTunesPython';
import NativeLomaTunesPlayer from '../specs/NativeLomaTunesPlayer';
import {version as packageVersion} from '../../package.json';
import appIdentity from '../appIdentity.json';
// Testing builds rewrite appIdentity.json in CI before bundling, so
// About shows e.g. 0.1.7Testing instead of the main app version
// (Davi Testing 0.1.0Testing showed 0.7.2). Main builds keep the
// committed {testing:false} and show package.json's version.
const appVersion = appIdentity?.testing && appIdentity?.versionDisplay
  ? appIdentity.versionDisplay : packageVersion;
import {cleanArtistName, cleanArtistList, cleanTrackArtistFields} from '../../../LomaTunes-app-for-Android/src/services/artistService';
import {sanitizeCounterpart} from '../../../LomaTunes-app-for-Android/src/utils/counterpartSync';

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
    // Same normalized shape Android's bridge returns, so the shared
    // Profile About section reads real values instead of always
    // showing processing unavailable and the Android version.
    return {
      ...s,
      available: s?.search_ready === true || s?.success === true,
      initialized: s?.python_initialized === true,
      pythonVersion: s?.python_version || '',
      providerVersion: s?.provider_version || '',
      appVersion,
    };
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
// Canonical in-flight identity: object key order (queueContext
// built by different callers) and search-query case/whitespace
// must not split one identical call into two Python executions.
function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
function requestKey(action, payload) {
  const canonical = action === 'search' && payload && typeof payload === 'object'
    ? {...payload,
      query: String(payload.query || '').trim().replace(/\s+/g, ' ').toLowerCase()}
    : payload;
  return `${action}:${stableStringify(canonical ?? {})}`;
}
function logTiming(result) {
  const t = result?._timing;
  if (t) console.info(`[python] lane=${t.lane} action=${t.action} queueMs=${t.queueMs} execMs=${t.execMs} totalMs=${t.totalMs} outcome=${t.outcome}`);
  return result;
}
// Per-action JS timeout: a hung native/Python call must surface as
// a timeout the player can recover from, not hang the flip forever.
// On timeout the in-flight entry is CLEARED (an identical retry
// must not join the hung request and time out forever) and, for
// playback-lane actions where this request is still the latest
// one started, the native request is cancelled -- cancelCurrent
// owns the playback/lyrics lanes, so it is never fired for a
// catalog timeout or when a newer playback request superseded
// this one. The timer itself is cleared when the request
// settles first, instead of lingering for the full budget.
const ACTION_TIMEOUTS_MS = {
  // Clip attempt ceiling (2026-12-29 log: 37 s per attempt, twice):
  // mint is capped separately below, extraction in Python, and this
  // watchdog is the outer bound -- a clip that cannot start inside
  // it returns to audio instead of spinning. Audio keeps its budget.
  audio_stream: 240000, video_stream: 60000, stream_url: 240000,
  search: 45000, youtube_home: 45000, youtube_radio: 45000,
  youtube_history: 45000, youtube_playlists: 45000,
  youtube_playlist: 45000, youtube_artist: 45000,
  import_playlist: 45000, info: 30000, stream_info: 30000,
  audio_formats: 30000, video_formats: 30000,
  youtube_auth_status: 15000, youtube_web_session_status: 15000,
  offline_download_status: 10000, offline_download_cancel: 10000,
  cache_cleanup: 30000, offline_list_files: 30000,
  offline_delete_files: 30000, offline_artwork: 30000,
  // offline_download / audio_file / video_file: no short timeout;
  // they are long transfers with their own status/cancel surface.
};
function timeoutFor(action, payload) {
  if (action === 'video_stream' && payload?.purpose === 'prefetch') {
    return 25000;
  }
  if ((action === 'audio_stream' || action === 'stream_url')
      && payload?.purpose === 'prefetch') {
    return 45000;
  }
  return ACTION_TIMEOUTS_MS[action] || 0;
}
function timeoutResult(action) {
  return {success: false, code: 'BRIDGE_TIMEOUT', category: 'timeout',
    stage: 'PYTHON', source: 'PYTHON', extraction_attempts: [],
    error: 'Tempo limite excedido ao preparar a faixa.',
    message: 'Tempo limite excedido ao preparar a faixa.'};
}
export function expectedVideoIdFrom(url, options) {
  const fromOptions = String(options?.expectedVideoId
    || options?.videoId || '');
  if (/^[A-Za-z0-9_-]{11}$/.test(fromOptions)) return fromOptions;
  const text = String(url || '');
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  const match = text.match(/[?&]v=([A-Za-z0-9_-]{11})/)
    || text.match(/youtu\.be\/([A-Za-z0-9_-]{11})/)
    || text.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
  return match ? match[1] : '';
}
export function verifyStreamIdentity(result, expectedVideoId) {
  if (!result?.success || !expectedVideoId) return result;
  const got = String(result.video_id || result.videoId || '');
  if (got === expectedVideoId) return result;
  // Never stamp the expected id onto a result that did not
  // prove it: a missing identity is unproven, not verified,
  // and stamping it fabricated the proof downstream checks
  // (cache identity, clip id) then trusted.
  return {success: false, code: 'IDENTITY_MISMATCH',
    category: 'identity', stage: 'PYTHON', source: 'PYTHON',
    extraction_attempts: result.extraction_attempts || [],
    error: got ? 'Stream de outro vídeo recusado.'
      : 'Stream sem identidade comprovada recusado.',
    message: got ? 'Stream de outro vídeo recusado.'
      : 'Stream sem identidade comprovada recusado.'};
}
// Exported for tests/callers: the stream-extraction budget is the
// same per-action timeout above (clip playback 60s / prefetch 25s,
// audio 240s / 45s), never a second shorter race that would kill a
// legitimate preparation or blind-cancel a lane.
export function bridgeTimeoutMs(action, payload = {}) {
  if (!['video_stream', 'audio_stream', 'stream_url'].includes(action)) return 0;
  return timeoutFor(action, payload ?? {});
}

const PLAYBACK_ACTIONS = new Set([
  'audio_stream', 'video_stream', 'stream_url', 'audio_file',
  'video_file',
]);
let latestPlaybackKey = null;

async function request(action, payload = {}) {
  if (!isAvailable()) return unavailable();
  const payloadJson = JSON.stringify(payload ?? {});
  const key = requestKey(action, payload ?? {});
  const existing = inFlightRequests.get(key);
  const timeoutMs = timeoutFor(action, payload ?? {});
  if (PLAYBACK_ACTIONS.has(action)) latestPlaybackKey = key;
  const withTimeout = (promise) => {
    if (!timeoutMs) return promise;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // Clear the hung entry so a retry starts fresh work,
        // and cancel natively only when this is still the
        // latest playback request (never a newer one's lane).
        if (inFlightRequests.get(key) === promise) {
          inFlightRequests.delete(key);
        }
        if (PLAYBACK_ACTIONS.has(action)
            && latestPlaybackKey === key) {
          latestPlaybackKey = null;
          try {
            const cancelled = NativeLomaTunesPython
              .cancelCurrentRequest();
            if (cancelled?.catch) cancelled.catch(() => {});
          } catch (_) { /* timeout result stands */ }
        }
        resolve(timeoutResult(action));
      }, timeoutMs);
      promise.then((result) => {
        clearTimeout(timer);
        resolve(result);
      }, () => {
        clearTimeout(timer);
        resolve(timeoutResult(action));
      });
    });
  };
  if (existing) return withTimeout(existing);
  const pending = (async () => {
    try {
      const raw = await NativeLomaTunesPython.request(action, payloadJson);
      return logTiming(JSON.parse(raw));
    } catch (e) {
      // Bridge-level failure (native throw / unparseable reply): keep
      // a safe cause category and an explicit empty attempts list so
      // diagnostics never show a bare PYTHON_ERROR with attempts=null.
      const safe = String(e?.message ?? e)
        .replace(/https?:\/\/[^\s"']+/gi, '[url]').slice(0, 300);
      return {success: false, code: 'PYTHON_ERROR', category: 'python-bridge',
        stage: 'PYTHON', source: 'PYTHON',
        exceptionClass: String(e?.name || 'Error'),
        extraction_attempts: [], error: safe, message: safe};
    } finally {
      if (inFlightRequests.get(key) === pending) inFlightRequests.delete(key);
    }
  })();
  inFlightRequests.set(key, pending);
  return withTimeout(pending);
}

// Safe labels only: which source ran and whether the web session
// authenticated it. Rebuilt field by field so no future native
// field (cookie/token/secret) can leak into JS by spread.
function sanitizeAccountSearch(info) {
  if (!info || typeof info !== 'object') return null;
  return {
    account: info.account === true,
    degraded: info.degraded === true,
    source: String(info.source || ''),
    client: String(info.client || ''),
    authProof: String(info.authProof || ''),
    accountState: String(info.accountState || ''),
    code: String(info.code || ''),
  };
}
export async function search(query, maxResults = 15, type = 'music', personalized = false) {
  // personalized is only the user-facing Músicas search: the active
  // profile's web session may authenticate it in Python. Clips and
  // internal searches never send it.
  const r = await request('search', {query, maxResults,
    type: type === 'video' ? 'video' : 'music',
    personalized: personalized === true && type !== 'video'});
  const raw = r.tracks || r.results || [];
  const tracks = raw.map(t => cleanTrackArtistFields({...t, id: t.id || t.video_id, uri: t.uri || t.url || t.webpage_url,
    artworkUrl: t.artworkUrl || t.thumbnail || null, duration: t.duration || 0, sourceName: t.sourceName || 'youtube'}));
  if (!r.success) return {...r, accountSearch: sanitizeAccountSearch(r.accountSearch), tracks: [], count: 0, query, source: 'local-python'};
  return {...r, accountSearch: sanitizeAccountSearch(r.accountSearch), tracks, count: r.count || tracks.length, query: r.query || query, source: 'local-python'};
}
export async function readPublicPlaylist(provider, id) {
  const r = await request('import_playlist', {provider, id});
  if (!r.success) throw new Error(r.error || 'Não foi possível ler a playlist.');
  return sanitizeTrackList(r);
}
export async function extractInfo(url) {
  const r = await request('info', {url});
  return r.success ? {success: true, info: cleanTrackArtistFields(r.info || {})} : r;
}
export const getVideoInfo = extractInfo;
export async function getAudioFormats(url) { const r = await request('audio_formats', {url}); return r.success ? r : {...r, formats: []}; }
export async function getVideoFormats(url) { const r = await request('video_formats', {url}); return r.success ? r : {...r, formats: []}; }
export async function getStreamUrl(url, formatId = '', type = 'audio', options = {}) {
  const expectedVideoId = expectedVideoIdFrom(url, options);
  const purpose = options?.purpose === 'prefetch' ? 'prefetch' : 'playback';
  const result = await request('stream_url', {url, formatId, type,
    expectedVideoId, purpose,
    deadlineSeconds: purpose === 'prefetch' ? 40 : 230,
    ...(type === 'video' ? {platform: 'windows'} : {})});
  return verifyStreamIdentity(result, expectedVideoId);
}
export async function getAudioStream(url, quality = 'high', options = {}) {
  const expectedVideoId = expectedVideoIdFrom(url, options);
  const purpose = options?.purpose === 'prefetch' ? 'prefetch' : 'playback';
  const result = await request('audio_stream', {url, quality,
    expectedVideoId,
    deadlineSeconds: purpose === 'prefetch' ? 40 : 230,
    alternateClient: options?.alternateClient === true, purpose});
  return verifyStreamIdentity(result, expectedVideoId);
}
// Windows clip is progressive MP4 only (muxed or locally remuxed);
// platform tells Python to apply that selection instead of the
// Android adaptive-capable one.
export async function getVideoStream(url, quality = '1080p', options = {}) {
  const expectedVideoId = expectedVideoIdFrom(url, options);
  const purpose = options?.purpose === 'prefetch' ? 'prefetch' : 'playback';
  const result = await request('video_stream', {url, quality,
    platform: 'windows', expectedVideoId,
    // Python deadline inside the JS watchdog (60 s / 25 s): the
    // slack is return time, not extra work time.
    deadlineSeconds: purpose === 'prefetch' ? 20 : 50,
    alternateClient: options?.alternateClient === true,
    allowRemux: options?.allowRemux !== false, purpose});
  return verifyStreamIdentity(result, expectedVideoId);
}
export async function romanizeLyrics(lines, language = 'auto') {
  if (!isAvailable()) return unavailable();
  try { return logTiming(JSON.parse(await NativeLomaTunesPython.romanize(JSON.stringify({lines, language})))); }
  catch (e) { return {success: false, code: 'PYTHON_ERROR', error: String(e?.message ?? e)}; }
}
export async function getVideoFile(url, quality = '1080p', options = {}) {
  const expectedVideoId = expectedVideoIdFrom(url, options);
  return verifyStreamIdentity(await request('video_file',
    {url, quality, platform: 'windows', expectedVideoId}), expectedVideoId);
}
export async function getAudioFile(url, quality = 'high', options = {}) {
  const expectedVideoId = expectedVideoIdFrom(url, options);
  return verifyStreamIdentity(await request('audio_file',
    {url, quality, expectedVideoId}), expectedVideoId);
}
export async function getStreamInfo(url, options = {}) {
  const r = await request('stream_info',
    {url, expectedVideoId: expectedVideoIdFrom(url, options)});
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
export async function downloadOfflineTrack(url, artworkUrl = '', downloadId = '') {
  // Python writes to %LOCALAPPDATA%\LomaTunes\offline (user data, not cache).
  // The id enables per-song percent + cancel through the catalog lane
  // while the download runs on the other catalog worker.
  return request('offline_download', {url, artworkUrl: artworkUrl || null,
    downloadId: downloadId || null});
}
export async function offlineDownloadStatus(downloadId) {
  return request('offline_download_status', {downloadId: String(downloadId || '')});
}
export async function cancelOfflineDownload(downloadId) {
  return request('offline_download_cancel', {downloadId: String(downloadId || '')});
}
export async function downloadOfflineArtwork(filePath, artworkUrl) {
  return request('offline_artwork', {filePath: String(filePath || ''),
    artworkUrl: artworkUrl || null});
}
export async function listOfflineFiles() {
  return request('offline_list_files', {});
}
export async function deleteOfflineFiles(files = []) {
  const paths = Array.isArray(files) ? files.filter((path) => typeof path === 'string') : [];
  if (!paths.length) return {success: true, removed: [], errors: []};
  return request('offline_delete_files', {files: paths});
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

// --- YouTube account surfaces (allowlisted) -------------------------------
// Cookie/session values never cross this bridge. Status, home and
// radio results are rebuilt field by field so a future native field
// cannot leak into JS, logs or diagnostics by spread.
function safeAccountError(value) {
  return String(value || '').replace(/https?:\/\/[^\s"']+/gi, '[url]').slice(0, 300);
}
function sanitizeWebSession(web) {
  const state = ['disconnected', 'connected', 'expired', 'unavailable',
    'error', 'detected'].includes(web?.state) ? web.state : 'disconnected';
  return {
    state,
    signedIn: web?.signedIn === true && state === 'connected',
    accountName: String(web?.accountName || ''),
    avatarUrl: String(web?.avatarUrl || ''),
    connectedAt: Number(web?.connectedAt) || 0,
    lastValidatedAt: Number(web?.lastValidatedAt) || 0,
    code: String(web?.code || ''),
  };
}
function sanitizeOAuth(oauth) {
  return {
    signedIn: oauth?.signedIn === true,
    accountName: String(oauth?.accountName || ''),
    avatarUrl: String(oauth?.avatarUrl || ''),
  };
}
export function sanitizeYouTubeAccountStatus(result) {
  const oauth = sanitizeOAuth(result?.oauth);
  const web = sanitizeWebSession(result?.web);
  return {
    success: result?.success !== false,
    signedIn: oauth.signedIn || web.signedIn,
    accountName: oauth.signedIn ? oauth.accountName
      : (web.signedIn ? web.accountName : ''),
    avatarUrl: oauth.signedIn ? oauth.avatarUrl
      : (web.signedIn ? web.avatarUrl : ''),
    identitySource: oauth.signedIn ? 'oauth' : (web.signedIn ? 'web' : 'none'),
    oauthConfigured: result?.oauthConfigured === true,
    oauth,
    web,
    ...(web.state === 'expired' && !oauth.signedIn ? {expired: true} : {}),
    ...(result?.code ? {code: String(result.code)} : {}),
    ...(result?.error ? {error: safeAccountError(result.error)} : {}),
  };
}
function sanitizeDiagnostics(diagnostics) {
  const attempt = (item) => ({
    source: String(item?.source || ''),
    client: String(item?.client || ''),
    browseId: String(item?.browseId || ''),
    state: String(item?.state || ''),
    httpStatus: Number(item?.httpStatus) || 0,
    received: Number(item?.received) || 0,
    kept: Number(item?.kept) || 0,
    code: String(item?.code || ''),
    // Safe queue proof (categories/counts/hash only, never ids,
    // titles or secrets): what was asked, which auth proof rode
    // along, and whether the answer carried account markers.
    endpoint: String(item?.endpoint || ''),
    seedIdHash: String(item?.seedIdHash || ''),
    playlistKind: String(item?.playlistKind || ''),
    paramsKind: String(item?.paramsKind || ''),
    tunerSettingValue: String(item?.tunerSettingValue || ''),
    isAudioOnly: item?.isAudioOnly === true,
    authProof: String(item?.authProof || ''),
    pages: Number(item?.pages) || 0,
    panelSource: String(item?.panelSource || ''),
    panelItems: Number(item?.panelItems) || 0,
    counterpartDiscarded: Number(item?.counterpartDiscarded) || 0,
    counterpartCount: Number(item?.counterpartCount) || 0,
    segmentMapCount: Number(item?.segmentMapCount) || 0,
    outsidePanelDiscarded: Number(item?.outsidePanelDiscarded) || 0,
    continuationPresent: item?.continuationPresent === true,
    continuationKind: String(item?.continuationKind || ''),
    seedPosition: Number.isFinite(item?.seedPosition)
      ? item.seedPosition : -1,
    seedSelected: item?.seedSelected === true,
    selectedCount: Number(item?.selectedCount) || 0,
    atvCount: Number(item?.atvCount) || 0,
    omvCount: Number(item?.omvCount) || 0,
    unknownTypeCount: Number(item?.unknownTypeCount) || 0,
    likeStatusCount: Number(item?.likeStatusCount) || 0,
    feedbackTokenCount: Number(item?.feedbackTokenCount) || 0,
    inLibraryCount: Number(item?.inLibraryCount) || 0,
    panelSourceFirst: String(item?.panelSourceFirst || ''),
    chipCount: Number(item?.chipCount) || 0,
    chipLabels: Array.isArray(item?.chipLabels)
      ? item.chipLabels.slice(0, 16).map((label) => String(label).slice(0, 40))
      : [],
    familiarPresent: item?.familiarPresent === true,
    familiarSelected: item?.familiarSelected === true,
    selectedChipKind: String(item?.selectedChipKind || ''),
    familiarApplyFailed: item?.familiarApplyFailed === true,
    chipParamsPresent: item?.chipParamsPresent === true,
    chipParamsLen: Number(item?.chipParamsLen) || 0,
    headerKind: String(item?.headerKind || ''),
    overlapAllFamiliar: Number.isFinite(item?.overlapAllFamiliar)
      ? item.overlapAllFamiliar : -1,
    wrapperCount: Number(item?.wrapperCount) || 0,
    pagesDetail: Array.isArray(item?.pagesDetail)
      ? item.pagesDetail.slice(0, 8).map((page) => String(page).slice(0, 160))
      : [],
    continuationGate: String(item?.continuationGate || ''),
    originKind: String(item?.originKind || ''),
    seedVideoType: String(item?.seedVideoType || ''),
    counterpartSeed: item?.counterpartSeed === true,
    proofState: String(item?.proofState || ''),
    shelf: String(item?.shelf || ''),
    shelfCount: Number(item?.shelfCount) || 0,
    shelfItemCount: Number(item?.shelfItemCount) || 0,
    shelfSongCount: Number(item?.shelfSongCount) || 0,
  });
  return {
    source: String(diagnostics?.source || 'none'),
    state: String(diagnostics?.state || 'empty'),
    accountState: String(diagnostics?.accountState || ''),
    exhausted: diagnostics?.exhausted === true,
    shelf: String(diagnostics?.shelf || ''),
    shelfCount: Number(diagnostics?.shelfCount) || 0,
    shelfItemCount: Number(diagnostics?.shelfItemCount) || 0,
    shelfSongCount: Number(diagnostics?.shelfSongCount) || 0,
    code: String(diagnostics?.code || ''),
    attempts: Array.isArray(diagnostics?.attempts)
      ? diagnostics.attempts.map(attempt) : [],
  };
}
// Click context the site would carry into next (origin kind, real
// type, endpoint playlist/params/index). Values are opaque watch
// data, validated by shape here and again in Python; never logged.
function sanitizeQueueContext(context) {
  if (!context || typeof context !== 'object') return undefined;
  const originKind = ['search', 'home', 'album', 'artist',
    'playlist', 'queue', 'unknown'].includes(context.originKind)
    ? context.originKind : 'unknown';
  const musicVideoType = String(context.musicVideoType || '');
  const clean = {originKind, musicVideoType};
  if (/^[A-Za-z0-9_-]{2,128}$/.test(String(context.playlistId || ''))) {
    clean.playlistId = String(context.playlistId);
  }
  if (/^[A-Za-z0-9_\-=%+]{1,512}$/.test(String(context.params || ''))) {
    clean.params = String(context.params);
  }
  if (Number.isInteger(context.index)
      && context.index >= 0 && context.index <= 100000) {
    clean.index = context.index;
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(
      String(context.counterpartVideoId || ''))) {
    clean.counterpartVideoId = String(context.counterpartVideoId);
  }
  return clean;
}

// Home/queue/history/playlist tracks cross this bridge: their artist
// can be the whole shelf subtitle ("M\u00fasica \u2022 X \u2022 Album"), the
// category alone, or clean -- clean every artist-shaped field here so
// no surface downstream ever sees the contamination.
export function sanitizeAccountTracks(tracks) {
  return (Array.isArray(tracks) ? tracks : []).map((track) => {
    const artists = cleanArtistList(track?.artists);
    const channel = cleanArtistName(track?.channel)
      || cleanArtistName(track?.channelTitle);
    const uploader = cleanArtistName(track?.uploader);
    const author = cleanArtistName(track?.author);
    const artist = cleanArtistName(track?.artist) || artists[0] || '';
    return {
      id: String(track?.id || track?.videoId || ''),
      videoId: String(track?.videoId || track?.id || ''),
      title: String(track?.title || ''),
      artist: cleanArtistName(track?.artist) || artists.join(' feat. ')
        || channel || uploader || author,
      artists: artists.map((name) => {
        const ref = (Array.isArray(track?.artists) ? track.artists : [])
          .find((entry) => cleanArtistName(entry) === name);
        return {name, browseId: /^UC[\w-]+$/.test(String(ref?.browseId || '')) ? String(ref.browseId) : ''};
      }),
      artistBrowseId: String(track?.artistBrowseId
        || (Array.isArray(track?.artists)
          ? track.artists.find((entry) => entry?.browseId
            && cleanArtistName(entry) === artist)?.browseId
          : '') || ''),
      channel,
      channelTitle: cleanArtistName(track?.channelTitle) || channel,
      uploader,
      author,
      duration: Number(track?.duration) || 0,
      thumbnail: String(track?.thumbnail || ''),
      artworkUrl: track?.artworkUrl || track?.thumbnail || null,
      artworkAspect: Number(track?.artworkAspect) || 0,
      uri: String(track?.uri || ''),
      videoType: String(track?.videoType || ''),
      musicVideoType: String(track?.musicVideoType || ''),
      contentType: String(track?.contentType || ''),
      isLive: track?.isLive === true || track?.is_live === true,
      is_live: track?.isLive === true || track?.is_live === true,
      thumbnails: (Array.isArray(track?.thumbnails)
        ? track.thumbnails : []).slice(0, 8).map((thumb) => ({
          url: String(thumb?.url || ''),
          width: Number(thumb?.width) || 0,
          height: Number(thumb?.height) || 0,
        })).filter((thumb) => thumb.url),
      albumBrowseId: String(track?.albumBrowseId
        || track?.album?.browseId || ''),
      sourceName: String(track?.sourceName || 'youtube_music'),
      resultType: String(track?.resultType || 'song'),
      album: track?.album?.name || track?.album || null,
      plays: String(track?.plays || ''),
      queueContext: sanitizeQueueContext(track?.queueContext),
      counterpart: sanitizeCounterpart(
        track?.counterpart, String(track?.videoId || track?.id || '')),
      counterpartAbsent: track?.counterpartAbsent === true,
    };
  }).filter((track) => track.videoId && track.title);
}

// Whole Home, shelf by shelf as the server delivered it: titles and
// order preserved, every item tappable (song plays, playlist/album
// opens, artist searches). Unknown/dead cards are dropped here too.
export function sanitizeHomeShelves(shelves) {
  return (Array.isArray(shelves) ? shelves : []).map((shelf) => {
    const items = (Array.isArray(shelf?.items) ? shelf.items : [])
      .map((item) => {
        const kind = ['song', 'playlist', 'artist'].includes(item?.kind)
          ? item.kind : 'song';
        if (kind === 'song') {
          const song = sanitizeAccountTracks([item])[0];
          return song ? { ...song, kind } : null;
        }
        const id = String(item?.playlistId || item?.id || '');
        const title = String(item?.title || '');
        if (!id || !title) return null;
        return {
          kind, id, title,
          playlistId: kind === 'playlist' ? id : '',
          artist: kind === 'artist' ? title
            : cleanArtistName(item?.artist),
          subtitle: String(item?.subtitle || ''),
          thumbnail: String(item?.thumbnail || ''),
          artworkUrl: item?.artworkUrl || item?.thumbnail || null,
          artworkAspect: Number(item?.artworkAspect) || 0,
        };
      }).filter(Boolean);
    return { title: String(shelf?.title || ''), items };
  }).filter((shelf) => shelf.title && shelf.items.length);
}

// History/playlist payloads keep their extra fields; only the
// artist-shaped ones are cleaned, in place on a copy.
function sanitizeTrackList(result) {
  if (!result || typeof result !== 'object') return result;
  const tracks = Array.isArray(result.tracks)
    ? result.tracks.map((track) => cleanTrackArtistFields(track)) : result.tracks;
  const playlists = Array.isArray(result.playlists)
    ? result.playlists.map((playlist) => (
      playlist && (playlist.artist || playlist.artists || playlist.channel)
        ? cleanTrackArtistFields(playlist) : playlist))
    : result.playlists;
  return { ...result, tracks, playlists };
}

export async function youtubeAuthSetProfile(profileId) {
  return request('youtube_auth_set_profile', {profileId: String(profileId || 'principal')});
}
// Clip route / anonymous PO token (Davi 2026-12-29): logged-in
// profile -> the person's own account, never an anonymous token;
// logged-out profile -> its own isolated token minted in a hidden
// WebView2 with a per-profile user-data folder (no account
// cookies). The token value is never logged here.
export async function clipRouteStatus() {
  return request('clip_route_status', {});
}
export async function poTokenMintAllowed() {
  return request('po_token_mint_allowed', {});
}
export async function poTokenStore(profileId, videoId, token, visitor) {
  return request('po_token_store', {
    profileId: String(profileId || ''), videoId: String(videoId || ''),
    token: String(token || ''), visitor: String(visitor || ''),
  });
}
export async function poTokenForgetProfile(profileId) {
  // Python forgets the in-memory token/visitor; the native side
  // deletes the profile's isolated WebView2 folder.
  const result = await request('po_token_forget_profile',
    {profileId: String(profileId || '')});
  try {
    if (NativeLomaTunesPlayer?.forgetPoTokenProfile) {
      await NativeLomaTunesPlayer.forgetPoTokenProfile(
        String(profileId || ''));
    }
  } catch (_) { /* Python forget already landed */ }
  return result;
}
// Native mint budget is 9 s (PoTokenEngine); this race is the JS
// backstop so a wedged native surface can never again hold the
// clip for 35 s before extraction starts. The result is rebuilt
// field by field: stage/elapsed/errorCode are the safe diagnosis,
// the token only ever crosses on success toward Python storage.
export const PO_TOKEN_MINT_TIMEOUT_MS = 10000;
export async function mintPoTokenNative(profileId, videoId, loggedIn) {
  if (!NativeLomaTunesPlayer?.mintPoToken) {
    return {success: false, code: 'PO_TOKEN_NATIVE_PENDING',
      stage: 'native-missing',
      error: 'Mint nativo indisponível neste build.'};
  }
  const startedAt = Date.now();
  try {
    const raw = await Promise.race([
      NativeLomaTunesPlayer.mintPoToken(JSON.stringify({
        profileId: String(profileId || ''),
        videoId: String(videoId || ''),
        loggedIn: loggedIn === true,
      })),
      new Promise((resolve) => {
        setTimeout(() => resolve(null), PO_TOKEN_MINT_TIMEOUT_MS);
      }),
    ]);
    if (raw == null) {
      return {success: false, code: 'PO_TOKEN_MINT_FAILED',
        stage: 'bridge-timeout',
        elapsedMs: Date.now() - startedAt,
        error: 'O token anônimo demorou demais.'};
    }
    const parsed = JSON.parse(raw);
    const result = {
      success: parsed?.success === true,
      code: String(parsed?.code || ''),
      stage: String(parsed?.stage || ''),
      errorCode: Number.isFinite(parsed?.errorCode)
        ? parsed.errorCode : null,
      elapsedMs: Number(parsed?.elapsedMs) || (Date.now() - startedAt),
      error: safeAccountError(parsed?.error),
    };
    if (result.success) {
      result.token = String(parsed?.token || '');
      result.visitor = String(parsed?.visitor || '');
    }
    return result;
  } catch (e) {
    return {success: false, code: 'PO_TOKEN_MINT_FAILED',
      stage: 'bridge-error',
      elapsedMs: Date.now() - startedAt,
      error: safeAccountError(e?.message ?? e)};
  }
}
export async function youtubeAuthStatus() {
  return sanitizeYouTubeAccountStatus(await request('youtube_auth_status', {}));
}
export async function youtubeAuthStart() { return request('youtube_auth_start', {}); }
export async function youtubeAuthPoll() {
  const result = await request('youtube_auth_poll', {});
  return {...result, ...sanitizeYouTubeAccountStatus(result),
    pending: result?.pending === true,
    signedIn: result?.signedIn === true};
}
export async function youtubeAuthLogout() {
  // OAuth only: the web session has its own disconnect.
  return sanitizeYouTubeAccountStatus(await request('youtube_oauth_logout', {}));
}
export const youtubeOAuthLogout = youtubeAuthLogout;
export async function youtubeAuthClearAll() {
  return sanitizeYouTubeAccountStatus(await request('youtube_auth_clear_all', {}));
}
export async function youtubeWebSessionStatus(validate = false) {
  const result = await request('youtube_web_session_status',
    {validate: validate === true});
  return {success: result?.success !== false,
    web: sanitizeWebSession(result?.web),
    ...(result?.code ? {code: String(result.code)} : {}),
    ...(result?.error ? {error: safeAccountError(result.error)} : {})};
}
export async function youtubeWebSessionConnect(profileId, consentVersion) {
  if (!isAvailable() || typeof NativeLomaTunesPython.connectWebSession !== 'function') {
    return {success: false, code: 'WEB_SESSION_UNAVAILABLE',
      error: 'Sessão web indisponível neste build. Atualize o aplicativo.',
      web: sanitizeWebSession({state: 'unavailable'})};
  }
  try {
    const result = JSON.parse(await NativeLomaTunesPython.connectWebSession(
      String(profileId || 'principal'), Number(consentVersion) || 0));
    return {...sanitizeYouTubeAccountStatus(result),
      success: result?.success === true,
      ...(result?.code ? {code: String(result.code)} : {}),
      ...(result?.error ? {error: safeAccountError(result.error)} : {})};
  } catch (e) {
    return {success: false, code: 'WEB_SESSION_ERROR',
      error: 'Não foi possível abrir o login web. O resto do aplicativo continua funcionando.',
      web: sanitizeWebSession({state: 'error'})};
  }
}
export async function youtubeWebSessionDisconnect() {
  return sanitizeYouTubeAccountStatus(
    await request('youtube_web_session_disconnect', {}));
}
export async function youtubeRadio(videoId, limit = 30, reset = false,
    queueContext = null) {
  const result = await request('youtube_radio', {
    videoId: String(videoId || ''), limit: Number(limit) || 30,
    reset: reset === true,
    queueContext: sanitizeQueueContext(queueContext) || {}});
  const tracks = sanitizeAccountTracks(result?.tracks);
  return {success: result?.success === true, tracks, count: tracks.length,
    diagnostics: sanitizeDiagnostics(result?.diagnostics),
    ...(result?.code ? {code: String(result.code)} : {})};
}
export async function youtubeHistoryProgress(payload) {
  return request('youtube_history_progress', payload || {});
}
export async function youtubeHome(limit = 30) {
  const result = await request('youtube_home', {limit});
  const tracks = sanitizeAccountTracks(result?.tracks);
  return {success: result?.success === true, tracks,
    shelves: sanitizeHomeShelves(result?.shelves),
    count: tracks.length,
    diagnostics: sanitizeDiagnostics(result?.diagnostics)};
}
export async function youtubeHistory(limit = 50) {
  return sanitizeTrackList(await request('youtube_history', {limit}));
}
export async function youtubePlaylists(limit = 100) {
  return sanitizeTrackList(await request('youtube_playlists', {limit}));
}
export async function youtubeArtist(name, browseId = '', options = {}) {
  const result = await request('youtube_artist',
    {name: String(name || ''), browseId: String(browseId || ''),
     summary: options?.summary === true});
  return {...result, tracks: sanitizeAccountTracks(result?.tracks)};
}
export async function youtubeArtistSubscribe(browseId, subscribe) {
  return request('youtube_artist_subscribe',
    {browseId: String(browseId || ''), subscribe: subscribe !== false});
}
export async function youtubePlaylist(id) {
  return sanitizeTrackList(await request('youtube_playlist', {id: String(id || '')}));
}
