/**
 * JavaScript bridge for the local Android Chaquopy/InnerTube module.
 * The module is available in an Expo development/release build with the native
 * Android project; it is intentionally unavailable in Expo Go.
 */

import { NativeModules, Platform } from 'react-native';
import { safeErrorText } from '../utils/errors';
import { cleanArtistName, cleanArtistList, cleanTrackArtistFields } from '../services/artistService';
import { sanitizeCounterpart } from '../utils/counterpartSync';

const { YtDlpModule } = NativeModules;
const isNativeAvailable = Platform.OS === 'android' && YtDlpModule != null;

export function isAvailable() {
  return isNativeAvailable;
}

function unavailable() {
  return {
    success: false,
    code: 'NATIVE_MODULE_ERROR',
    stage: 'NATIVE_MODULE',
    source: 'NATIVE_MODULE',
    exceptionClass: 'NativeModuleUnavailableError',
    exceptionMessage: 'Processamento local indisponível neste build.',
    originalError: 'Processamento local indisponível neste build.',
    error: 'Processamento local indisponível neste build. Use uma build Android com Chaquopy.',
  };
}

function normalizeError(error) {
  if (!error) {
    return {
      code: 'NATIVE_MODULE_ERROR',
      stage: 'NATIVE_MODULE',
      source: 'NATIVE_MODULE',
      exceptionClass: 'NativeModuleError',
      exceptionMessage: 'Erro desconhecido ao executar o provedor InnerTube.',
      originalError: 'Erro desconhecido ao executar o provedor InnerTube.',
      error: 'Erro desconhecido ao executar o provedor InnerTube.',
    };
  }
  const code = error.code || 'NATIVE_MODULE_ERROR';
  const message = safeErrorText(error.error || error.message || String(error));
  return {
    ...error,
    code,
    // Safe cause label + explicit attempts list: diagnostics must
    // never show a bare error code with attempts=null.
    category: error.category || 'native',
    extraction_attempts: Array.isArray(error.extraction_attempts)
      ? error.extraction_attempts : [],
    stage: error.stage || (code.startsWith('INNERTUBE_') ? 'INNERTUBE_EXTRACTION' : 'NATIVE_MODULE'),
    source: error.source || (code.startsWith('INNERTUBE_') ? 'INNERTUBE' : 'NATIVE_MODULE'),
    exceptionClass: error.exceptionClass || error.name || 'NativeModuleError',
    exceptionMessage: safeErrorText(error.exceptionMessage || message),
    originalError: safeErrorText(error.originalError || message),
    error: message,
    message: message,
  };
}

// Identical read-only calls in flight share one native/Python
// execution (Windows bridge parity): duplicate identical
// searches/radio/home/artist calls used to run twice on Android.
const DEDUPE_METHODS = new Set([
  'search', 'searchTyped', 'searchScoped', 'youtubeRadio',
  'youtubeHome', 'youtubeArtist', 'youtubePlaylist', 'extractInfo',
]);
const inFlightCalls = new Map();

async function call(method, ...args) {
  if (!isNativeAvailable) return unavailable();
  const dedupeKey = DEDUPE_METHODS.has(method)
    ? `${method}:${JSON.stringify(args.map((arg, index) => (
      index === 0 && method.startsWith('search')
        ? String(arg || '').trim().replace(/\s+/g, ' ').toLowerCase()
        : arg)))}`
    : null;
  if (dedupeKey && inFlightCalls.has(dedupeKey)) {
    return inFlightCalls.get(dedupeKey);
  }
  const request = (async () => {
    try {
      return await YtDlpModule[method](...args);
    } catch (error) {
      const normalized = normalizeError(error);
      console.error(`[InnerTubeBridge/${method}]`, normalized.code, normalized.exceptionClass);
      return { success: false, ...normalized };
    } finally {
      if (dedupeKey && inFlightCalls.get(dedupeKey) === request) {
        inFlightCalls.delete(dedupeKey);
      }
    }
  })();
  if (dedupeKey) inFlightCalls.set(dedupeKey, request);
  return request;
}

export async function getPythonStatus() {
  const result = await call('isInitialized');
  const dependencies = result.dependencies || {};
  return {
    ...result,
    available: result.success === true,
    initialized: result.success === true,
    pythonVersion: result.python_version || result.version || '',
    providerVersion: dependencies.innertube?.version || result.version || '',
    providerInstalled: !!dependencies.innertube?.installed,
  };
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
  // `searchScoped` (newer native) also carries the personalized flag:
  // only the user-facing Músicas search may authenticate with the
  // web session. `searchTyped` carries just the type ('music' →
  // YouTube Music; 'video' → regular YouTube) and the 2-argument
  // `search` is the oldest fallback; both run anonymous, and the
  // result then honestly reports the anonymous source.
  const scoped = isNativeAvailable && typeof YtDlpModule.searchScoped === 'function';
  const typed = isNativeAvailable && typeof YtDlpModule.searchTyped === 'function';
  const result = scoped
    ? await call('searchScoped', query, maxResults, type === 'video' ? 'video' : 'music', personalized === true && type !== 'video')
    : typed
      ? await call('searchTyped', query, maxResults, type === 'video' ? 'video' : 'music')
      : await call('search', query, maxResults);
  const rawTracks = result.tracks || result.results || [];
  const tracks = rawTracks.map((track) => cleanTrackArtistFields({
    ...track,
    id: track.id || track.video_id,
    uri: track.uri || track.url || track.webpage_url,
    artworkUrl: track.artworkUrl || track.thumbnail || null,
    duration: track.duration || 0,
    sourceName: track.sourceName || 'youtube',
  }));
  return {
    ...result,
    accountSearch: sanitizeAccountSearch(result.accountSearch),
    tracks,
    count: result.count || tracks.length,
    query: result.query || query,
    source: 'youtube-innertube',
  };
}

export async function readPublicPlaylist(provider, id) {
  if (!isNativeAvailable || typeof YtDlpModule.importPlaylist !== 'function') {
    throw new Error('Atualize o aplicativo Android para importar playlists neste aparelho.');
  }
  const result = await call('importPlaylist', provider, id);
  if (!result.success) {
    if (['INNERTUBE_AUTH_REQUIRED', 'INNERTUBE_VIDEO_UNAVAILABLE'].includes(result.code)) {
      throw new Error('Confira o ID e a visibilidade da playlist. Ela precisa abrir sem entrar na conta de origem.');
    }
    throw new Error(result.error || 'Não foi possível ler a playlist.');
  }
  return sanitizeTrackList(result);
}

export async function extractInfo(url) {
  const result = await call('extractInfo', url);
  return result.success
    ? { success: true, info: cleanTrackArtistFields(result.info || {}) } : result;
}

// Backwards-compatible alias used by older service callers.
export const getVideoInfo = extractInfo;

export async function getAudioFormats(url) {
  const result = await call('getAudioFormats', url);
  return result.success ? result : { ...result, formats: [] };
}

export async function getVideoFormats(url) {
  const result = await call('getVideoFormats', url);
  return result.success ? result : { ...result, formats: [] };
}

// Stream identity: a successful extraction must prove it is
// the requested video. The expected id is never stamped onto
// an unproven result -- missing identity is a refusal the
// recovery ladder can act on, not fabricated proof.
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
  return { success: false, code: 'IDENTITY_MISMATCH',
    category: 'identity', stage: 'PYTHON', source: 'PYTHON',
    extraction_attempts: result.extraction_attempts || [],
    error: got ? 'Stream de outro vídeo recusado.'
      : 'Stream sem identidade comprovada recusado.',
    message: got ? 'Stream de outro vídeo recusado.'
      : 'Stream sem identidade comprovada recusado.' };
}

export async function getStreamUrl(url, formatId = '', type = 'audio', options = {}) {
  const result = await call('getStreamUrl', url, formatId, type);
  return verifyStreamIdentity(result, expectedVideoIdFrom(url, options));
}

export async function getAudioStream(url, quality = 'high', options = {}) {
  // purpose='prefetch' is anonymous-only in Python (no account
  // reserve); alternateClient rotates the extraction client on
  // retry, exactly like Windows. Newer native builds take both;
  // older ones fall back (purpose then only takes effect after
  // the next APK Davi builds).
  const purpose = options?.purpose === 'prefetch' ? 'prefetch' : 'playback';
  const expectedVideoId = expectedVideoIdFrom(url, options);
  if (typeof YtDlpModule?.getAudioStreamWithPurpose === 'function') {
    return verifyStreamIdentity(await call(
      'getAudioStreamWithPurpose', url, quality,
      options?.alternateClient === true, purpose), expectedVideoId);
  }
  if (options?.alternateClient === true
      && typeof YtDlpModule?.getAudioStreamWithOptions === 'function') {
    return verifyStreamIdentity(await call(
      'getAudioStreamWithOptions', url, quality, true), expectedVideoId);
  }
  return verifyStreamIdentity(
    await call('getAudioStream', url, quality), expectedVideoId);
}

export async function getVideoStream(url, quality = '1080p', options = {}) {
  // alternateClient rotates the extraction client/format on a flip
  // retry, exactly like audio, and purpose='prefetch' keeps the
  // extraction anonymous-only; native builds without the method
  // fall back to a fresh normal extraction.
  const purpose = options?.purpose === 'prefetch' ? 'prefetch' : 'playback';
  const expectedVideoId = expectedVideoIdFrom(url, options);
  if (typeof YtDlpModule?.getVideoStreamWithPurpose === 'function') {
    return verifyStreamIdentity(await call(
      'getVideoStreamWithPurpose', url, quality,
      options?.alternateClient === true, purpose), expectedVideoId);
  }
  if (options?.alternateClient === true
      && typeof YtDlpModule?.getVideoStreamWithOptions === 'function') {
    return verifyStreamIdentity(await call(
      'getVideoStreamWithOptions', url, quality, true), expectedVideoId);
  }
  return verifyStreamIdentity(
    await call('getVideoStream', url, quality), expectedVideoId);
}

export async function romanizeLyrics(lines, language = 'auto') {
  return call('romanizeLyrics', JSON.stringify({ lines, language }));
}

export async function getVideoFile(url, quality = '1080p') {
  return call('getVideoFile', url, quality);
}

/** Download one song + cover into the offline library (filesDir/offline). */
export async function downloadOfflineTrack(url, artworkUrl = '', downloadId = '') {
  if (!isNativeAvailable || typeof YtDlpModule.downloadOffline !== 'function') {
    return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Atualize o aplicativo para baixar músicas offline.' };
  }
  // Older native builds take two arguments; the id only enables
  // progress/cancel, so pass it only when the method accepts it.
  return YtDlpModule.downloadOffline.length >= 3 || downloadId
    ? call('downloadOffline', url, artworkUrl || '', downloadId || '')
    : call('downloadOffline', url, artworkUrl || '');
}

/** Progress of the current offline download (percent of this song). */
export async function offlineDownloadStatus(downloadId) {
  if (!isNativeAvailable || typeof YtDlpModule.offlineDownloadStatus !== 'function') {
    return { success: true, percent: 0, status: 'unknown' };
  }
  return call('offlineDownloadStatus', String(downloadId || ''));
}

/** Cancel the current offline download; Python deletes the partial. */
export async function cancelOfflineDownload(downloadId) {
  if (!isNativeAvailable || typeof YtDlpModule.cancelOfflineDownload !== 'function') {
    return { success: false, code: 'DOWNLOAD_UNAVAILABLE' };
  }
  return call('cancelOfflineDownload', String(downloadId || ''));
}

/** Fetch only the cover next to an already-downloaded audio file. */
export async function downloadOfflineArtwork(filePath, artworkUrl) {
  if (!isNativeAvailable || typeof YtDlpModule.downloadOfflineArtwork !== 'function') {
    return { success: false, artworkPath: null };
  }
  return call('downloadOfflineArtwork', String(filePath || ''), String(artworkUrl || ''));
}

/** Audio/cover files in the offline library (orphan sweep input). */
export async function listOfflineFiles() {
  if (!isNativeAvailable || typeof YtDlpModule.listOfflineFiles !== 'function') {
    return { success: true, files: [] };
  }
  return call('listOfflineFiles');
}

/** Delete offline-library files (profile removal); native side only
 * accepts files inside the app's offline directory. */
export async function deleteOfflineFiles(files = []) {
  const paths = Array.isArray(files) ? files.filter((path) => typeof path === 'string') : [];
  if (!paths.length) return { success: true, removed: [], errors: [] };
  if (!isNativeAvailable || typeof YtDlpModule.deleteOfflineFiles !== 'function') {
    return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Atualize o aplicativo para excluir os downloads do perfil.', removed: [], errors: paths };
  }
  return call('deleteOfflineFiles', JSON.stringify({ files: paths }));
}

export async function getAudioFile(url, quality = 'high') {
  return call('getAudioFile', url, quality);
}

export async function getStreamInfo(url) {
  const result = await call('getStreamInfo', url);
  return result.success ? {
    ...result,
    audioFormats: result.audio_formats || [],
    videoFormats: result.video_formats || [],
  } : result;
}

export async function cancelCurrentRequest() {
  return call('cancelCurrentRequest');
}

/**
 * Remove media cache files (audio_cache/video_cache). Never cancels
 * the in-flight request: the task joins the native executor queue.
 * @param {string[]} files - Absolute paths of the files to remove.
 */
export async function cleanupCacheFiles(files = []) {
  const paths = Array.isArray(files) ? files.filter((path) => typeof path === 'string') : [];
  if (!isNativeAvailable || typeof YtDlpModule.cleanupCache !== 'function') {
    return { success: false, code: 'NATIVE_MODULE_ERROR', error: 'Limpeza de cache indisponível neste build.' };
  }
  try {
    const result = await YtDlpModule.cleanupCache(JSON.stringify({ files: paths }));
    return result || { success: false, code: 'NATIVE_MODULE_ERROR', error: 'Sem resposta da limpeza de cache.' };
  } catch (error) {
    return { success: false, code: 'NATIVE_MODULE_ERROR', error: 'Falha ao limpar cache de mídia.', originalError: String(error?.message || error) };
  }
}

export function logStreamEvent({ stage = 'STREAM', status = 0, domain = '', format = '', protocol = '', fromCache = false, retryAttempt = 1, range = 'unknown' } = {}) {
  if (!isNativeAvailable || typeof YtDlpModule.logStreamEvent !== 'function') return;
  try {
    YtDlpModule.logStreamEvent(stage, Number(status) || 0, String(domain), String(format), String(protocol), !!fromCache, Number(retryAttempt) || 1, String(range));
  } catch (_) {
    // Diagnostics must never interrupt playback.
  }
}

// Downloads remain exposed for compatibility, but are not advertised as local
// streaming. The old DownloadModule was never registered in this project.
export async function downloadAudio() {
  return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não está habilitado; streaming local está disponível.' };
}

export async function download(url, formatId = '', type = 'audio') {
  return type === 'video' ? downloadVideo(url, { formatId }) : downloadAudio(url, { formatId });
}

export async function downloadVideo() {
  return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Download local ainda não está habilitado; streaming local está disponível.' };
}

export async function cancelDownload() {
  return cancelCurrentRequest();
}

export async function getProgress() {
  return { success: false, code: 'DOWNLOAD_UNAVAILABLE', error: 'Progresso de download não disponível.' };
}

export async function getActiveDownloads() {
  return { success: true, downloads: [] };
}

export async function getDownloadPath() {
  return null;
}

export function onDownloadEvent() {
  return () => {};
}

export const onProgress = onDownloadEvent;
export const onComplete = onDownloadEvent;
export const onError = onDownloadEvent;

// --- YouTube account surfaces (allowlisted) -------------------------------
// Cookie/session values never cross this bridge. Status, home and
// radio results are rebuilt field by field so a future native field
// cannot leak into JS, logs or diagnostics by spread.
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
function sanitizeOAuth(oauth, fallback) {
  return {
    signedIn: oauth?.signedIn === true || fallback?.signedIn === true,
    accountName: String(oauth?.accountName || ''),
    avatarUrl: String(oauth?.avatarUrl || ''),
  };
}
export function sanitizeYouTubeAccountStatus(result) {
  const oauth = sanitizeOAuth(result?.oauth, null);
  const web = sanitizeWebSession(result?.web);
  const signedIn = oauth.signedIn || web.signedIn;
  return {
    success: result?.success !== false,
    signedIn,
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
    ...(result?.error ? {error: safeErrorText(result.error)} : {}),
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
  if (context.recommendationSource === 'youtube'
      || context.recommendationSource === 'youtube-music') {
    clean.recommendationSource = context.recommendationSource;
  }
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
      sourceName: String(track?.sourceName || 'youtube_music'),
      resultType: String(track?.resultType || 'song'),
      album: track?.album?.name || track?.album || null,
      plays: String(track?.plays || ''),
      queueContext: sanitizeQueueContext(track?.queueContext),
      // Official audio<->clip pair of this queue slot (metadata
      // only, never a queue entry); absent without a pair.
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
  if (typeof YtDlpModule?.youtubeAuthSetProfile !== 'function') return {success: true};
  return call('youtubeAuthSetProfile', String(profileId || 'principal'));
}
// Clip route / anonymous PO token (Davi 2026-12-29). Android's
// isolated-WebView mint is not built yet (it only proves in Davi's
// APK), so mintPoTokenNative reports that honestly and extraction
// proceeds on the proof-exempt clients; route/limiter/storage are
// shared Python and already live here.
export async function clipRouteStatus() {
  if (typeof YtDlpModule?.clipRouteStatus !== 'function') {
    return {success: false, code: 'CLIP_ROUTE_UNAVAILABLE'};
  }
  return call('clipRouteStatus');
}
export async function poTokenMintAllowed() {
  if (typeof YtDlpModule?.poTokenMintAllowed !== 'function') {
    return {success: false, code: 'CLIP_ROUTE_UNAVAILABLE'};
  }
  return call('poTokenMintAllowed');
}
export async function poTokenStore(profileId, videoId, token, visitor) {
  if (typeof YtDlpModule?.poTokenStore !== 'function') {
    return {success: false, code: 'CLIP_ROUTE_UNAVAILABLE'};
  }
  return call('poTokenStore', String(profileId || ''), String(videoId || ''),
    String(token || ''), String(visitor || ''));
}
export async function poTokenForgetProfile(profileId) {
  if (typeof YtDlpModule?.poTokenForgetProfile !== 'function') {
    return {success: false, code: 'CLIP_ROUTE_UNAVAILABLE'};
  }
  return call('poTokenForgetProfile', String(profileId || ''));
}
export async function mintPoTokenNative() {
  return {success: false, code: 'PO_TOKEN_NATIVE_PENDING',
    error: 'Geração anônima do token ainda não implementada no Android.'};
}
export async function youtubeAuthStatus() {
  if (typeof YtDlpModule?.youtubeAuthStatus !== 'function') {
    return sanitizeYouTubeAccountStatus({success: true});
  }
  return sanitizeYouTubeAccountStatus(await call('youtubeAuthStatus'));
}
export async function youtubeAuthStart() {
  if (typeof YtDlpModule?.youtubeAuthStart !== 'function') return unavailable();
  return call('youtubeAuthStart');
}
export async function youtubeAuthPoll() {
  if (typeof YtDlpModule?.youtubeAuthPoll !== 'function') return unavailable();
  const result = await call('youtubeAuthPoll');
  return {...result, ...sanitizeYouTubeAccountStatus(result),
    pending: result?.pending === true,
    signedIn: result?.signedIn === true};
}
export async function youtubeAuthLogout() {
  // OAuth only: the web session has its own disconnect.
  if (typeof YtDlpModule?.youtubeOAuthLogout === 'function') {
    return sanitizeYouTubeAccountStatus(await call('youtubeOAuthLogout'));
  }
  if (typeof YtDlpModule?.youtubeAuthLogout !== 'function') {
    return sanitizeYouTubeAccountStatus({success: true});
  }
  return sanitizeYouTubeAccountStatus(await call('youtubeAuthLogout'));
}
export const youtubeOAuthLogout = youtubeAuthLogout;
export async function youtubeAuthClearAll() {
  if (typeof YtDlpModule?.youtubeAuthClearAll === 'function') {
    return sanitizeYouTubeAccountStatus(await call('youtubeAuthClearAll'));
  }
  return youtubeAuthLogout();
}
export async function youtubeWebSessionStatus(validate = false) {
  if (typeof YtDlpModule?.youtubeWebSessionStatus !== 'function') {
    return {success: true, web: sanitizeWebSession({state: 'unavailable'})};
  }
  const result = await call('youtubeWebSessionStatus', validate === true);
  return {success: result?.success !== false,
    web: sanitizeWebSession(result?.web),
    ...(result?.code ? {code: String(result.code)} : {}),
    ...(result?.error ? {error: safeErrorText(result.error)} : {})};
}
export async function youtubeWebSessionConnect(profileId, consentVersion) {
  if (typeof YtDlpModule?.youtubeWebSessionConnect !== 'function') {
    return {success: false, code: 'WEB_SESSION_UNAVAILABLE',
      error: 'Sessão web indisponível neste build. Atualize o aplicativo.',
      web: sanitizeWebSession({state: 'unavailable'})};
  }
  const result = await call('youtubeWebSessionConnect',
    String(profileId || 'principal'), Number(consentVersion) || 0);
  return {...sanitizeYouTubeAccountStatus(result),
    success: result?.success === true,
    ...(result?.code ? {code: String(result.code)} : {}),
    ...(result?.error ? {error: safeErrorText(result.error)} : {})};
}
export async function youtubeWebSessionDisconnect() {
  if (typeof YtDlpModule?.youtubeWebSessionDisconnect !== 'function') {
    return sanitizeYouTubeAccountStatus({success: true});
  }
  return sanitizeYouTubeAccountStatus(
    await call('youtubeWebSessionDisconnect'));
}
export async function youtubeRadio(videoId, limit = 30, reset = false,
    queueContext = null) {
  if (typeof YtDlpModule?.youtubeRadio !== 'function') {
    return {success: false, tracks: [], count: 0,
      diagnostics: sanitizeDiagnostics({source: 'none', state: 'error'})};
  }
  const result = await call('youtubeRadio', String(videoId || ''),
    Number(limit) || 30, reset === true,
    JSON.stringify(sanitizeQueueContext(queueContext) || {}));
  const tracks = sanitizeAccountTracks(result?.tracks);
  return {success: result?.success === true, tracks, count: tracks.length,
    diagnostics: sanitizeDiagnostics(result?.diagnostics),
    ...(result?.code ? {code: String(result.code)} : {})};
}
export async function youtubeHistoryProgress(payload) {
  if (typeof YtDlpModule?.youtubeHistoryProgress !== 'function') return {success: true, skipped: 'unavailable'};
  return call('youtubeHistoryProgress', JSON.stringify(payload || {}));
}
export async function youtubeHome(limit = 30) {
  if (typeof YtDlpModule?.youtubeHome !== 'function') {
    return {success: false, tracks: [], shelves: [], count: 0,
      diagnostics: sanitizeDiagnostics({source: 'none', state: 'error'})};
  }
  const result = await call('youtubeHome', limit);
  const tracks = sanitizeAccountTracks(result?.tracks);
  return {success: result?.success === true, tracks,
    shelves: sanitizeHomeShelves(result?.shelves),
    count: tracks.length,
    diagnostics: sanitizeDiagnostics(result?.diagnostics)};
}
export async function youtubeHistory(limit = 50) {
  if (typeof YtDlpModule?.youtubeHistory !== 'function') return {success: false, tracks: []};
  return sanitizeTrackList(await call('youtubeHistory', limit));
}
export async function youtubePlaylists(limit = 100) {
  if (typeof YtDlpModule?.youtubePlaylists !== 'function') return {success: false, playlists: []};
  return sanitizeTrackList(await call('youtubePlaylists', limit));
}
export async function youtubeArtist(name, browseId = '', options = {}) {
  if (typeof YtDlpModule?.youtubeArtist !== 'function') {
    return {success: false, artist: null, tracks: []};
  }
  const result = await call('youtubeArtist', String(name || ''),
    String(browseId || ''));
  return {...result, tracks: sanitizeAccountTracks(result?.tracks)};
}
export async function youtubeArtistSubscribe(browseId, subscribe) {
  if (typeof YtDlpModule?.youtubeArtistSubscribe !== 'function') {
    return {success: false, code: 'UNAVAILABLE'};
  }
  return call('youtubeArtistSubscribe', String(browseId || ''),
    subscribe !== false);
}
export async function youtubePlaylist(id) {
  if (typeof YtDlpModule?.youtubePlaylist !== 'function') return {success: false, tracks: []};
  return sanitizeTrackList(await call('youtubePlaylist', String(id || '')));
}

export default {
  isAvailable,
  getPythonStatus,
  search,
  extractInfo,
  getVideoInfo,
  getAudioFormats,
  getVideoFormats,
  getStreamUrl,
  getAudioStream,
  getVideoStream,
  getVideoFile,
  getAudioFile,
  downloadOfflineTrack,
  offlineDownloadStatus,
  cancelOfflineDownload,
  downloadOfflineArtwork,
  listOfflineFiles,
  deleteOfflineFiles,
  getStreamInfo,
  cancelCurrentRequest,
  cleanupCacheFiles,
  logStreamEvent,
  downloadAudio,
  downloadVideo,
  download,
  cancelDownload,
  getProgress,
  getActiveDownloads,
  getDownloadPath,
  onDownloadEvent,
  onProgress,
  onComplete,
  onError,
};
