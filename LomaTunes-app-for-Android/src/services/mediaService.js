import { getUrlExpiryMs, normalizePlayerHeaders, createPlaybackSource, sameVideoUri } from '../utils/streamMetadata';
import { cleanArtistName } from './artistService';
/**
 * MediaService - LomaTunes Mobile  
 * 
 * Media and streaming service with support for:
 * 1. Local InnerTube via the native Android module (preferred)
 * 2. Remote server as fallback
 * 
 * Features:
 * - Audio/video streaming
 * - Playback centralized in ONE global audio instance (survives
 *   Player screen unmounting)
 * - Short stream URL cache to reduce YouTube re-extractions
 * - Downloads with progress
 * - Local file management
 * - Playback controls
 */
import { Audio } from 'expo-av';
import { Platform } from 'react-native';
import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  registerDownloadedFile as cacheRegisterFile,
  releaseInUse as cacheReleaseInUse,
} from './cacheMaintenanceService';
import { createStreamDiagnostic, getHttpStatus } from '../utils/errors';
import {
  getHeaderNames,
  logStreamDiagnostics,
  describeStreamResult,
  makeStreamFailure,
} from './mediaDiagnostics';
import { startOperation, logEvent, elapsedSince, monotonicNowMs } from './diagnosticsService';

const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REMOTE_REQUEST_TIMEOUT_MS = 30000;
const STREAM_CACHE_TTL_MS = 8 * 60 * 1000;
const STREAM_EXPIRY_SAFETY_MS = 60 * 1000;

async function fetchRemoteJson(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REMOTE_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { error: text.slice(0, 500) }; }
    if (!response.ok) {
      const detail = data.error || data.message || 'sem detalhes do servidor';
      const error = new Error(`HTTP ${response.status}: ${detail}`);
      Object.assign(error, { code: 'REMOTE_HTTP_ERROR', status: response.status, stage: 'HTTP_RESPONSE', source: 'BACKEND', providerError: detail, body: text.slice(0, 500) });
      throw error;
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error(`Servidor excedeu ${REMOTE_REQUEST_TIMEOUT_MS / 1000}s.`);
      Object.assign(timeoutError, { code: 'STREAM_TIMEOUT', stage: 'HTTP_REQUEST', source: 'BACKEND' });
      throw timeoutError;
    }
    throw error;
  } finally { clearTimeout(timeout); }
}

let currentSound = null;
let currentTrack = null;
let lastPlaybackTrack = null;
export function rememberPlaybackTrack(track) { lastPlaybackTrack = track ? { ...track } : null; }
export function getLastPlaybackTrack() { return lastPlaybackTrack; }
// Crossfade completion: the incoming deck is already
// playing in the same sound; adopt its identity so now-playing,
// miniplayer and flip stop pointing at the outgoing track.
export function adoptTransitionTrack(track) {
  if (!track) return;
  currentTrack = track;
  lastPlaybackTrack = { ...track };
  if (activeAudioStream) {
    activeAudioStream = { ...activeAudioStream, mediaUrl: track.uri || activeAudioStream.mediaUrl };
  }
}
// Identity for the bottom now-playing bar: the live audio track, or
// the last track the Player loaded. Video mode unloads the global
// audio (currentTrack clears) and leaving the Player reloads audio
// asynchronously, so currentTrack alone left the bar missing
// outside the Player; the remembered track is the same song.
export function getNowPlayingTrack() { return currentTrack || lastPlaybackTrack; }
let currentMediaType = 'audio';
let playbackStatus = { isLoaded: false, isPlaying: false, position: 0, duration: 0, rate: 1.0, shouldCorrectPitch: true, volume: 1.0, isMuted: false, didJustFinish: false, error: null, diagnostic: null };
let statusCallbacks = [];
const streamCache = new Map();
let currentStreamDiagnostics = null;
let lastStreamRequestType = 'initial';
let lastEngineDiagnosticKey = '';
let playGeneration = 0;
let activeAudioFilePath = null;
// Streaming URL playing (used to renew after expiration/403).
let activeAudioStream = null;
const pendingFileRequests = new Map();

function fileRequestKey(mediaUrl, type) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return `${type}:${String(mediaUrl)}`;
  const match = String(mediaUrl).match(/[?&]v=([A-Za-z0-9_-]{6,})/);
  if (match) return `${type}:${match[1]}`;
  let h = 0x811c9dc5; const s = String(mediaUrl);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${type}:url_${(h >>> 0).toString(36)}`;
}

const useLocalInnerTube = YtDlpBridge.isAvailable();

function getStatusCode(error) { return getHttpStatus(error); }
function logStreamHttpError(status, requestType, extra = {}) {
  if (!status) return;
  logStreamDiagnostics('STREAM_HTTP_ERROR', { status, method: 'GET', requestType, hasRange: extra.hasRange ?? null, rangeLength: extra.rangeLength ?? null, ...currentStreamDiagnostics });
}


export function isLocalInnerTubeAvailable() { return useLocalInnerTube; }
export async function setupAudioMode() { try { await Audio.setAudioModeAsync({ allowsRecordingIOS: false, staysActiveInBackground: true, playsInSilentModeIOS: true, shouldDuckAndroid: true, playThroughEarpieceAndroid: false }); } catch (e) {} }



function getCachedStream(key) {
  const item = streamCache.get(key);
  if (!item) return { item: null, cacheHit: false, cacheExpired: false, cacheAge: null };
  const now = Date.now();
  const cacheAge = Math.floor((now - item.timestamp) / 1000);
  if (now - item.timestamp >= STREAM_CACHE_TTL_MS || (item.expiresAt && now + STREAM_EXPIRY_SAFETY_MS >= item.expiresAt)) {
    streamCache.delete(key);
    return { item: null, cacheHit: false, cacheExpired: true, cacheAge };
  }
  return { item, cacheHit: true, cacheExpired: false, cacheAge };
}

/**
 * Streaming URL/METADATA CACHE (in-memory): stores the signed URL,
 * when it was obtained and when it expires. It is NOT a media file cache —
 * ExoPlayer fetches the bytes on demand and nothing is written to storage.
 */
function cacheStream(key, data) {
  if (data?.success && data?.url) {
    const obtainedAt = data.obtainedAt || Date.now();
    streamCache.set(key, {
      data,
      timestamp: obtainedAt,
      obtainedAt,
      expiresAt: data.expiresAt || getUrlExpiryMs(data.url),
    });
  }
  return data;
}

/** Cache entry (URL + metadata) for inspection/diagnostics, without extracting. */
export function getCachedStreamEntry(mediaUrl, type = 'audio', quality) {
  const resolvedQuality = quality || (type === 'audio' ? 'high' : '1080p');
  const lookup = getCachedStream(`${type}:${mediaUrl}:${resolvedQuality}:playback`);
  if (!lookup.item) return null;
  return {
    ...lookup.item.data,
    fromCache: true,
    cacheHit: true,
    streamAgeSec: lookup.cacheAge,
    obtainedAt: lookup.item.obtainedAt || lookup.item.timestamp,
    expiresAt: lookup.item.expiresAt,
  };
}

const pendingAudioStreams = new Map();
// INNERTUBE_AUTH_REQUIRED is deliberately NOT permanent: logged
// out it is usually the antibot refusing one anonymous client,
// and the single renewal below (fresh anonymous pass, then the
// account reserve in Python) is how playback recovers. Treating
// it as permanent ended the track on that first refusal.
const PERMANENT_AUDIO_ERRORS = new Set([
  'INNERTUBE_VIDEO_UNAVAILABLE', 'INNERTUBE_FORMAT_NOT_FOUND', 'STREAM_URL_ERROR',
]);

// Extraction purpose for Python: prefetch is anonymous-only (no
// account reserve, no second anonymous pass); playback may use
// the full ladder. Derived from either spelling callers use.
function extractionPurpose(options = {}) {
  return options.purpose === 'prefetch' || options.prefetch === true
    ? 'prefetch' : 'playback';
}

export async function getStreamUrl(mediaUrl, type = 'audio', options = {}) {
  // Alternate-client extractions are a different request: joining a
  // normal in-flight extraction would silently drop the rotation the
  // recovery ladder asked for (and vice versa). Purpose and quality
  // are part of the identity for the same reason.
  const key = `${type}:${options.quality || (type === 'audio' ? 'high' : '1080p')}:${options.alternateClient === true ? 'alt:' : ''}${extractionPurpose(options)}:${options.preferRemote === true ? 'remote:' : ''}${mediaUrl}`;
  // A bypassCache renewal joins an identical in-flight extraction
  // instead of orphaning it and starting a second identical one:
  // the in-flight call is already a fresh extraction, never a
  // cached URL, so joining IS the renewal.
  const pending = pendingAudioStreams.get(key);
  if (pending) return pending;
  const request = resolveStreamUrl(mediaUrl, type, options);
  pendingAudioStreams.set(key, request);
  try {
    return await request;
  } finally {
    if (pendingAudioStreams.get(key) === request) pendingAudioStreams.delete(key);
  }
}

// Anonymous PO token for the clip (Davi 2026-12-29), per profile:
// logged in -> the person's own account route, NO token generated;
// logged out -> mint in the isolated native WebView and hand it to
// Python storage for this profile only. Prefetch never mints and
// never spends the account. A mint failure never blocks the clip:
// the proof-exempt clients still play in flow, and the log says
// honestly which route ran. The token value is never logged.
//
// A failed mint is cached briefly per profile (session only): the
// 0.4.82Testing log paid the full 35 s native mint timeout twice
// for one track (1080p, then the 720p retry) before extraction
// even started. Inside the cooldown the clip goes straight to the
// proof-exempt clients; a success clears the entry, and the entry
// is keyed by profile so one profile's failure never suppresses
// (or lends anything to) another profile's mint.
const PO_TOKEN_MINT_FAILURE_COOLDOWN_MS = 3 * 60 * 1000;
const poTokenMintFailures = new Map(); // profileId -> {until, code, stage}
const poTokenMintInFlight = new Map(); // profileId:videoId -> Promise
export function __resetPoTokenMintFailureCacheForTests() {
  poTokenMintFailures.clear();
}
async function ensureClipPoToken(mediaUrl, purpose) {
  if (purpose === 'prefetch' || Platform.OS !== 'windows') return;
  try {
    const route = await YtDlpBridge.clipRouteStatus?.();
    if (!route?.success) return;
    if (route.loggedIn) {
      logEvent('CLIP_ROUTE', 'Videoclipe pela conta do perfil (sem token anônimo)', {
        detail: {route: 'account', profileId: route.profileId || null},
      });
      return;
    }
    const profileId = String(route.profileId || 'principal');
    const cachedFailure = poTokenMintFailures.get(profileId);
    if (cachedFailure && cachedFailure.until > Date.now()) {
      logEvent('CLIP_ROUTE', 'Token anônimo em espera após falha; clipe segue pelos clientes sem prova', {
        level: 'warn',
        detail: {route: 'anonymous-token', profileId,
          code: cachedFailure.code, stage: cachedFailure.stage,
          cachedFailure: true,
          retryInMs: cachedFailure.until - Date.now()},
      });
      return;
    }
    const gate = await YtDlpBridge.poTokenMintAllowed?.();
    if (!gate?.success || gate.allowed !== true) {
      logEvent('CLIP_ROUTE', 'Token anônimo não gerado (limitador/rota)', {
        level: 'warn',
        detail: {route: gate?.route || 'anonymous-token',
          code: gate?.code || null},
      });
      return;
    }
    const videoId = (String(mediaUrl).match(/[?&]v=([A-Za-z0-9_-]{11})/) || [])[1] || '';
    const mintStartedAt = monotonicNowMs();
    // Coalesce concurrent mints for the same profile+video
    // (flip + retry racing): one native mint, shared result.
    const mintKey = `${profileId}:${videoId}`;
    let mintPromise = poTokenMintInFlight.get(mintKey);
    if (!mintPromise) {
      mintPromise = Promise.resolve(
        YtDlpBridge.mintPoTokenNative?.(route.profileId, videoId, false),
      ).finally(() => {
        if (poTokenMintInFlight.get(mintKey) === mintPromise) {
          poTokenMintInFlight.delete(mintKey);
        }
      });
      poTokenMintInFlight.set(mintKey, mintPromise);
    }
    const minted = await mintPromise;
    const mintMs = elapsedSince(mintStartedAt);
    // Visitor identity required with the token: half a proof
    // pair is a failure, cached like any other mint failure.
    if (minted?.success && minted.token && minted.visitor) {
      poTokenMintFailures.delete(profileId);
      await YtDlpBridge.poTokenStore?.(
        route.profileId, videoId, minted.token, minted.visitor || '');
      logEvent('CLIP_ROUTE', 'Token anônimo gerado no perfil deslogado', {
        durationMs: mintMs,
        detail: {route: 'anonymous-token', profileId: route.profileId || null,
          stage: minted.stage || null,
          elapsedMs: Number(minted.elapsedMs) || mintMs},
      });
    } else {
      // Stage + native/JS error code + elapsed, never the token,
      // cookie or any URL: which mint stage died is the evidence
      // the 0.4.82Testing log did not carry.
      poTokenMintFailures.set(profileId, {
        until: Date.now() + PO_TOKEN_MINT_FAILURE_COOLDOWN_MS,
        code: minted?.code || 'PO_TOKEN_MINT_FAILED',
        stage: minted?.stage || null,
      });
      logEvent('CLIP_ROUTE', 'Token anônimo falhou; clipe segue pelos clientes sem prova', {
        level: 'warn',
        durationMs: mintMs,
        detail: {route: 'anonymous-token', code: minted?.code || null,
          stage: minted?.stage || null,
          errorCode: minted?.errorCode ?? null,
          elapsedMs: Number(minted?.elapsedMs) || mintMs},
      });
    }
  } catch (_) { /* route plumbing must never break playback */ }
}

async function resolveStreamUrl(mediaUrl, type, options) {
  if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) return makeStreamFailure({ code: 'STREAM_URL_ERROR', message: 'URL inválida.' }, { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: type, method: 'GET' });
  
  const quality = options.quality || (type === 'audio' ? 'high' : '1080p');
  const trackMeta = options.trackMeta || null;
  // Purpose is part of the cache identity: a prefetch must not be
  // served a URL minted with the account reserve, and playback
  // must not inherit a prefetch-only (anonymous) failure path.
  const purpose = extractionPurpose(options);
  const cacheKey = `${type}:${mediaUrl}:${quality}:${purpose}`;
  const refresh = options.bypassCache === true;
  const refreshOp = refresh ? startOperation('REFRESH', 'Renovação de URL iniciada', { operationId: options.operationId, detail: { type, quality, source: options.preferRemote || !useLocalInnerTube ? 'remote-server' : 'youtube-innertube' } }) : null;
  const preferRemote = type === 'video' && options.preferRemote === true;
  if (refresh || preferRemote) streamCache.delete(cacheKey);
  const cacheLookup = refresh || preferRemote ? { item: null, cacheHit: false, cacheExpired: false, cacheAge: null } : getCachedStream(cacheKey);

  if (cacheLookup.item) {
    const cached = {
      ...cacheLookup.item.data,
      fromCache: true,
      cacheHit: true,
      cacheExpired: false,
      urlFresh: false,
      streamAgeSec: cacheLookup.cacheAge,
      obtainedAt: cacheLookup.item.obtainedAt || cacheLookup.item.timestamp,
      expiresAt: cacheLookup.item.expiresAt,
    };
    currentStreamDiagnostics = describeStreamResult(cached.url, cached);
    return cached;
  }

  let localFailure = null;
  const extractionStartedAt = monotonicNowMs();
  if (useLocalInnerTube && !preferRemote) {
    try {
      let actualQuality = quality;
      if (type === 'video') await ensureClipPoToken(mediaUrl, purpose);
      let result = type === 'audio' ? await YtDlpBridge.getAudioStream(mediaUrl, quality, { alternateClient: options.alternateClient === true, purpose }) : await YtDlpBridge.getVideoStream(mediaUrl, quality, { alternateClient: options.alternateClient === true, allowRemux: purpose !== 'prefetch', purpose });
      // Antibot refusal on the clip (Davi 0.7.1, Drunk-Dazed):
      // one contained retry at 720p before giving up to audio.
      if (type === 'video' && !result?.success
        && result?.code === 'INNERTUBE_PROVIDER_BLOCKED' && quality !== '720p') {
        actualQuality = '720p';
        result = await YtDlpBridge.getVideoStream(mediaUrl, actualQuality, { alternateClient: true, allowRemux: purpose !== 'prefetch', purpose });
      }
      if (result?.success && result.url) {
        createPlaybackSource({ ...result, format: result }, type);
        const streamData = {
          success: true,
          refreshOperationId: refreshOp?.id,
          url: result.url,
          headers: normalizePlayerHeaders(result.http_headers),
          format: result,
          source: 'youtube-innertube',
          fromCache: false,
          cacheHit: false,
          cacheExpired: cacheLookup.cacheExpired,
          urlFresh: true,
          streamAgeSec: 0,
          obtainedAt: Date.now(),
          expiresAt: getUrlExpiryMs(result.url),
          mediaUrl,
          mediaType: type,
          quality: actualQuality,
          width: Number(result.width || 0) || 0,
          height: Number(result.height || 0) || 0,
          title: result.title || trackMeta?.title || '',
          artist: cleanArtistName(trackMeta?.artist),
          duration: result.duration || 0,
          // In-flow DASH sides (Windows clip): createPlaybackSource
          // forwards them to the native proxy; never logged.
          ...(result.dashManifest ? {
            dashManifest: result.dashManifest,
            dashVideoUrl: result.dashVideoUrl,
            dashAudioUrl: result.dashAudioUrl,
            dashVideoHeaders: result.dashVideoHeaders,
            dashAudioHeaders: result.dashAudioHeaders,
            preparation: result.preparation,
          } : {}),
          ...(result.clipRoute ? {clipRoute: result.clipRoute} : {}),
        };
        currentStreamDiagnostics = describeStreamResult(streamData.url, streamData);
        logEvent('INNERTUBE', `Extração local (${type}) concluída`, {
          level: 'success',
          durationMs: elapsedSince(extractionStartedAt),
          detail: { operationId: options.operationId, quality, formato: result.ext || null, formatId: result.format_id || null, protocol: result.protocol || null, preparation: result.preparation || null, clipRoute: result.clipRoute || null, vcodec: result.vcodec || null, client: result.player_client, attempts: Array.isArray(result.extraction_attempts) ? result.extraction_attempts : [], performanceStage: 'urlExtraction' },
        });
        const stored = cacheStream(`${type}:${mediaUrl}:${actualQuality}:${purpose}`, streamData);
        refreshOp?.info('URL renovada armazenada; aguardando player', { stage: 'stored' });
        return stored;
      }
      if (result?.code === 'CANCELLED') { refreshOp?.warn('Renovação cancelada', { code: 'CANCELLED' }); return { success: false, code: 'CANCELLED', error: 'Cancelado.', diagnostic: createStreamDiagnostic(result, { stage: 'NATIVE_MODULE', source: 'NATIVE_MODULE' }) }; }
      // Expected Windows prefetch skip (separate streams would need
      // a download+remux during playback): not a failure, so it
      // must reach prefetch with its own code, without the failure
      // log/retry classification below. The user flip still remuxes.
      if (result?.code === 'WINDOWS_MP4_PREFETCH_REMUX_SKIPPED') return { success: false, code: result.code, error: result.error || 'Videoclipe separado não é pré-carregado.', diagnostic: createStreamDiagnostic(result, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: type }) };
      logEvent('INNERTUBE', `Extração local (${type}) falhou: ${result?.code || 'INNERTUBE_EXTRACTION_ERROR'}`, {
        level: 'warn',
        durationMs: elapsedSince(extractionStartedAt),
        detail: {
          operationId: options.operationId, quality,
          code: result?.code || 'INNERTUBE_EXTRACTION_ERROR',
          category: result?.category || null,
          stage: result?.stage || null,
          source: result?.source || null,
          exceptionClass: result?.exceptionClass || null,
          httpStatus: result?.httpStatus || null,
          purpose,
          alternateClient: options.alternateClient === true,
          bypassCache: refresh,
          // Explicit list, never attempts=null: which clients refused
          // is the evidence that separates antibot from a dead format.
          attempts: Array.isArray(result?.extraction_attempts)
            ? result.extraction_attempts : [],
        },
      });
      localFailure = makeStreamFailure(result || { code: 'INNERTUBE_EXTRACTION_ERROR' }, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: type, url: mediaUrl });
    } catch (error) {
      if (error?.code === 'CANCELLED') return { success: false, code: 'CANCELLED' };
      logEvent('INNERTUBE', `Extração local (${type}) lançou exceção`, {
        level: 'error',
        durationMs: elapsedSince(extractionStartedAt),
        detail: { operationId: options.operationId, erro: error?.code || error?.message || 'exceção' },
      });
      localFailure = makeStreamFailure(error, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: type, url: mediaUrl });
    }
    if (localFailure?.code === 'CANCELLED') return { success: false, ...localFailure };
    // A local extraction failure is NOT followed by the remote
    // (Lavalink) server when local extraction exists -- for video
    // either. That fallback waited the full 30s remote timeout in
    // the middle of a flip/prefetch, then its late completion
    // re-triggered clip search/audio restoration over audio that
    // was already playing again. Recovery is local instead:
    // alternate client/format, another clip, or prompt audio
    // restoration (usePlayerPlayback). The remote server remains
    // only for builds without local extraction, or an explicit
    // preferRemote/allowRemoteFallback request.
    if (localFailure && options.allowRemoteFallback !== true) {
      refreshOp?.fail('Renovação falhou', {
        code: localFailure.code,
        category: localFailure.category
          || localFailure.diagnostic?.category || null,
        stage: localFailure.diagnostic?.stage || null,
        source: localFailure.diagnostic?.source || null,
        exceptionClass: localFailure.diagnostic?.exceptionClass || null,
        httpStatus: localFailure.diagnostic?.httpStatus || null,
        attempts: localFailure.extraction_attempts || [],
      });
      return { ...localFailure, remoteFallback: 'SKIPPED' };
    }
  }

  try {
    logEvent('STREAM', 'Extração remota iniciada', { detail: { operationId: options.operationId, type, quality, reason: preferRemote ? 'native-player-rejected-source' : localFailure?.code || 'native-unavailable' } });
    const data = await fetchRemoteJson(`${SERVER_URL}/api/stream?url=${encodeURIComponent(mediaUrl)}&type=${encodeURIComponent(type)}&quality=${encodeURIComponent(quality)}`);
    if (data.success === false || data.error) throw Object.assign(new Error(data.error || data.message || 'Extração remota recusada.'), { code: data.code || 'REMOTE_STREAM_ERROR' });
    const streamUrl = data.url || data.streamUrl;
    if (!streamUrl) throw new Error('Servidor não retornou URL de stream.');
    const streamData = {
      success: true,
      url: streamUrl,
      refreshOperationId: refreshOp?.id,
      urls: data.urls || [streamUrl],
      headers: normalizePlayerHeaders(data.headers || data.http_headers),
      ext: data.ext || data.format?.ext,
      protocol: data.protocol || data.format?.protocol,
      playback_ext: data.playback_ext || data.format?.playback_ext,
      mimeType: data.mime_type || data.mimeType || data.format?.mime_type,
      format: typeof data.format === 'object' ? data.format : { acodec: data.acodec, vcodec: data.vcodec },
      source: 'remote-server',
      fallbackFrom: localFailure?.code || null,
      fromCache: false,
      cacheHit: false,
      cacheExpired: cacheLookup.cacheExpired,
      urlFresh: true,
      streamAgeSec: 0,
      obtainedAt: Date.now(),
      expiresAt: getUrlExpiryMs(streamUrl),
      mediaUrl,
      mediaType: type,
      quality,
      width: Number(data.width || data.format?.width || 0) || 0,
      height: Number(data.height || data.format?.height || 0) || 0,
      title: data.title || trackMeta?.title || '',
      artist: cleanArtistName(trackMeta?.artist),
      duration: data.duration || 0,
    };
    createPlaybackSource(streamData, type); // Validate before caching a remote response.
    currentStreamDiagnostics = describeStreamResult(streamData.url, streamData);
    logEvent('STREAM', 'URL remota validada; aguardando player', { durationMs: elapsedSince(extractionStartedAt), detail: { operationId: options.operationId, type, fallbackFrom: streamData.fallbackFrom, source: streamData.source } });
    const stored = cacheStream(cacheKey, streamData);
    refreshOp?.info('URL renovada armazenada; aguardando player', { stage: 'stored' });
    return stored;
  } catch (error) {
    refreshOp?.fail('Renovação falhou', { code: error.code, error: error.message });
    return makeStreamFailure(error, { stage: error.stage || 'HTTP_RESPONSE', source: 'BACKEND', mediaType: type, url: mediaUrl });
  }
}

export async function getVideoFile(mediaUrl, quality = '1080p') {
  if (!useLocalInnerTube) return makeStreamFailure({ code: 'NATIVE_MODULE_ERROR', message: 'Indisponível.' }, { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: 'video' });
  const dedupKey = fileRequestKey(mediaUrl, `video:${quality}`);
  if (pendingFileRequests.has(dedupKey)) return pendingFileRequests.get(dedupKey);

  const task = (async () => {
    try {
      const result = await YtDlpBridge.getVideoFile(mediaUrl, quality);
      if (result?.success && result.filePath) {
        cacheRegisterFile({ url: mediaUrl, type: 'video', filePath: result.filePath, fileSize: result.fileSize }).catch(() => {});
        return { ...result, source: 'youtube-innertube-file', fromCache: result.fromCache === true };
      }
      if (result?.code === 'CANCELLED') return { success: false, code: 'CANCELLED', error: 'Operação cancelada.' };
      return makeStreamFailure(result || { code: 'INNERTUBE_EXTRACTION_ERROR', error: 'Falha vídeo local.' }, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: 'video', url: mediaUrl });
    } catch (error) {
      return makeStreamFailure(error, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: 'video', url: mediaUrl });
    } finally { pendingFileRequests.delete(dedupKey); }
  })();
  pendingFileRequests.set(dedupKey, task);
  return task;
}

export async function getAudioFile(mediaUrl, quality = 'high') {
  if (!useLocalInnerTube) return makeStreamFailure({ code: 'NATIVE_MODULE_ERROR', message: 'Indisponível.' }, { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: 'audio' });
  const dedupKey = fileRequestKey(mediaUrl, `audio:${quality}`);
  if (pendingFileRequests.has(dedupKey)) return pendingFileRequests.get(dedupKey);

  const task = (async () => {
    try {
      const result = await YtDlpBridge.getAudioFile(mediaUrl, quality);
      if (result?.success && result.filePath) {
        cacheRegisterFile({ url: mediaUrl, type: 'audio', filePath: result.filePath, fileSize: result.fileSize }).catch(() => {});
        return { ...result, source: 'youtube-innertube-file', fromCache: result.fromCache === true };
      }
      if (result?.code === 'CANCELLED') return { success: false, code: 'CANCELLED', error: 'Cancelado.' };
      return makeStreamFailure(result || { code: 'INNERTUBE_EXTRACTION_ERROR', error: 'Falha áudio local.' }, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: 'audio', url: mediaUrl });
    } catch (error) {
      return makeStreamFailure(error, { stage: 'INNERTUBE_EXTRACTION', source: 'INNERTUBE', mediaType: 'audio', url: mediaUrl });
    } finally { pendingFileRequests.delete(dedupKey); }
  })();
  pendingFileRequests.set(dedupKey, task);
  return task;
}

export function invalidateStreamCache(mediaUrl, type = 'audio') {
  let removed = false;
  for (const key of Array.from(streamCache.keys())) {
    if (key.startsWith(`${type}:${mediaUrl}:`)) { streamCache.delete(key); removed = true; }
  }
  return removed;
}

/**
 * Invalidate the URL actually playing (it may be the resolved Topic video,
 * not the original `track.uri`). Used when the player reports 403.
 */
export function invalidateActiveStream(type = 'audio') {
  if (!activeAudioStream || activeAudioStream.type !== type) return false;
  return invalidateStreamCache(activeAudioStream.mediaUrl, activeAudioStream.type);
}
export function clearStreamCache() { streamCache.clear(); }

export async function playAudio(track, onStatusChange = null, requestType = 'initial', diagnosticOptions = {}) {
  const generation = ++playGeneration;
  const retryAttempt = diagnosticOptions.retryAttempt || (requestType === 'initial-retry' ? 2 : 1);
  lastStreamRequestType = requestType;
  const totalStartMono = monotonicNowMs();
  let prefetchedStream = null;

  try {
    await unloadCurrentSound();
    await setupAudioMode();

    const { resolveAudioSource } = await import('./audioSourceService');
    const { getPrefetchedStream, waitForPrefetchedStream } = await import('./prefetchService');
    const resolvedAudio = await resolveAudioSource(track);
    const effectiveUri = resolvedAudio?.uri;
    if (!effectiveUri) return { success: false, code: 'INVALID_URL', error: 'A faixa selecionada não tem um endereço de áudio.' };
    if (generation !== playGeneration) return { success: false, code: 'SUPERSEDED', error: 'Substituída por outra faixa.' };

    // Offline library: a downloaded song plays from its local file, with
    // no extraction and no internet. Only audio; video mode still streams.
    let offlineStream = null;
    try {
      const { getOfflineEntry, fileUriForPath } = await import('./offlineService');
      const entry = track.offlineFilePath
        ? { filePath: track.offlineFilePath, ext: track.offlineExt }
        : await getOfflineEntry(track);
      if (entry?.filePath) {
        offlineStream = {
          success: true,
          // Windows native player opens a plain path via StorageFile;
          // a file:// URI round-trip percent-encodes and can break on
          // spaces/accents in the profile path (Davi 0.6.5: downloaded
          // songs would not play offline). Android keeps file://.
          url: /^[A-Za-z]:[\\/]/.test(String(entry.filePath))
            ? String(entry.filePath)
            : fileUriForPath(entry.filePath),
          ext: entry.ext || 'm4a',
          protocol: 'local-file',
          offline: true,
          fromCache: true,
        };
      }
    } catch (_) { offlineStream = null; }

    // A stream prepared ahead for exactly this source (the
    // instrumental version, extracted anonymously while the
    // original played): using it is what makes the swap land
    // immediately instead of extracting after the click.
    const preparedStream = diagnosticOptions.preparedStream?.url
      && sameVideoUri(diagnosticOptions.preparedStream.mediaUrl, effectiveUri)
      ? diagnosticOptions.preparedStream : null;
    let prefetched = preparedStream || (diagnosticOptions.cacheInvalidated || diagnosticOptions.alternateClient ? null : getPrefetchedStream(track, 'audio'));
    if (!prefetched?.url && !preparedStream && !diagnosticOptions.cacheInvalidated && !diagnosticOptions.alternateClient) {
      // Advance landed while this URL was still being prefetched:
      // join that extraction instead of starting a second one.
      prefetched = await waitForPrefetchedStream(track, 'audio');
      if (prefetched?.url) console.log('[URL] prefetched audio JOINED in-flight extraction');
    }
    if (prefetched?.url && sameVideoUri(prefetched.mediaUrl, effectiveUri)) prefetchedStream = prefetched;
    console.log(`[URL] prefetched audio ${prefetchedStream ? 'HIT (no extraction)' : prefetched?.url ? 'present but uri mismatch' : 'miss'}`);

    // STREAMING: get the direct URL (InnerTube, no download) and hand it to the player.
    // Never download the song file before playing.
    const quality = diagnosticOptions.quality || 'high';
    const urlStartMono = monotonicNowMs();
    // Online first (Davi 0.7.0): a downloaded song still streams
    // from YouTube when there is internet; the local file is the
    // fallback when extraction fails or there is no network.
    let streamResult = (prefetchedStream
      ? {
        success: true,
        url: prefetchedStream.url,
        headers: prefetchedStream.headers,
        fromCache: true,
        prefetched: true,
        obtainedAt: prefetchedStream.obtainedAt,
        expiresAt: prefetchedStream.expiresAt,
        ext: prefetchedStream.ext,
        protocol: prefetchedStream.protocol,
        playback_ext: prefetchedStream.playback_ext,
        mimeType: prefetchedStream.mimeType,
        format: { ext: prefetchedStream.ext },
      }
      : await getStreamUrl(effectiveUri, 'audio', {
        quality,
        trackMeta: track,
        bypassCache: diagnosticOptions.cacheInvalidated === true,
        alternateClient: diagnosticOptions.alternateClient === true,
      }));
    if (generation !== playGeneration) return { success: false, code: 'SUPERSEDED', error: 'Substituída por outra faixa.' };
    if (!streamResult?.success && offlineStream && streamResult?.code !== 'CANCELLED') {
      streamResult = offlineStream;
    }
    if (!streamResult?.success && streamResult?.code !== 'CANCELLED' && !PERMANENT_AUDIO_ERRORS.has(streamResult?.code)) {
      // SINGLE renewal, only when it is not an identical repeat:
      // a cacheInvalidated attempt already extracted fresh, and a
      // PYTHON_ERROR/CHAQUOPY_ERROR is a bridge failure the same
      // call would only reproduce. Both go straight to the
      // recovery ladder, whose next rung changes something
      // (fresh extraction, then alternate client) instead of
      // logging the same renewal failure twice.
      const identicalRenewal = diagnosticOptions.cacheInvalidated === true
        || streamResult?.code === 'PYTHON_ERROR'
        || streamResult?.code === 'CHAQUOPY_ERROR';
      if (identicalRenewal) {
        logEvent('REFRESH', 'Renovação idêntica ignorada; escada de recuperação assume', {
          level: 'warn',
          detail: {
            code: streamResult?.code || 'UNKNOWN',
            category: streamResult?.category
              || streamResult?.diagnostic?.category || null,
            stage: streamResult?.diagnostic?.stage || null,
            exceptionClass: streamResult?.diagnostic?.exceptionClass || null,
            cacheInvalidated: diagnosticOptions.cacheInvalidated === true,
            alternateClient: diagnosticOptions.alternateClient === true,
          },
        });
      } else {
        console.log(`[PLAYER] URL de áudio falhou (${streamResult?.code || 'UNKNOWN'}) — renovando uma vez`);
        streamResult = await getStreamUrl(effectiveUri, 'audio', { quality, trackMeta: track, bypassCache: true, alternateClient: diagnosticOptions.alternateClient === true });
      }
    }
    if (!streamResult?.success && offlineStream && streamResult?.code !== 'CANCELLED') {
      streamResult = offlineStream;
    }
    if (streamResult?.code === 'CANCELLED') return streamResult;
    console.log(`[URL] type=audio ms=${elapsedSince(urlStartMono)} success=${streamResult?.success === true}`);
    logEvent('STREAMING', `URL de áudio ${streamResult?.success ? 'obtida' : 'falhou'}`, {
      level: streamResult?.success ? 'success' : 'error',
      durationMs: elapsedSince(urlStartMono),
      detail: {
        tentativa: retryAttempt,
        fromCache: streamResult?.fromCache === true,
        offline: streamResult?.offline === true,
        prefetch: streamResult?.prefetched === true,
        code: streamResult?.success ? null : streamResult?.code || 'UNKNOWN',
      },
    });

    if (generation !== playGeneration) return { success: false, code: 'SUPERSEDED', error: 'Substituída por outra faixa.' };
    if (!streamResult?.success || !streamResult.url) {
      const diagnostic = streamResult?.diagnostic || createStreamDiagnostic(streamResult || { code: 'INNERTUBE_EXTRACTION_ERROR' }, { stage: 'INNERTUBE_EXTRACTION', source: 'MEDIA_SERVICE', mediaType: 'audio' });
      return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
    }

    const streamFormat = streamResult.format || {};
    const streamExt = streamFormat.ext || streamResult.ext || 'm4a';
    activeAudioStream = {
      resolvedSource: resolvedAudio,
      mediaUrl: effectiveUri,
      type: 'audio',
      quality,
      url: streamResult.url,
      ext: streamExt,
      obtainedAt: streamResult.obtainedAt || Date.now(),
    };

    currentStreamDiagnostics = describeStreamResult(streamResult.url, streamResult);
    logStreamDiagnostics('STREAM_PLAYER_REQUEST', { ...currentStreamDiagnostics, method: 'GET', requestType, hasRange: null, rangeLength: null, playerHeaderNames: getHeaderNames(streamResult.headers) });
    console.log(`[PLAYER] recebeu URL de streaming em ${elapsedSince(totalStartMono)}ms (fromCache=${streamResult.fromCache === true})`);

    const source = createPlaybackSource(streamResult, 'audio', track);

    let bufferLogged = false;
    const bufferingStart = monotonicNowMs();
    // 50ms native position samples keep the karaoke anchor fresh;
    // React position publishing stays throttled in the status handler.
    const initialStatus = { shouldPlay: diagnosticOptions.shouldPlay !== false, rate: playbackStatus.rate, shouldCorrectPitch: playbackStatus.shouldCorrectPitch, volume: playbackStatus.volume, progressUpdateIntervalMillis: 50,
      // Same-position source swap (instrumental on/off): the
      // position goes INTO the load on both engines, so the
      // new source never bursts from zero before a seek lands.
      ...(Number.isFinite(diagnosticOptions.initialPositionMillis) && diagnosticOptions.initialPositionMillis >= 0
        ? { positionMillis: Math.round(diagnosticOptions.initialPositionMillis) } : null) };
    const onPlaybackStatus = (status) => {
        if (generation !== playGeneration) return;
        if (!bufferLogged && status.isLoaded && (status.isPlaying || (status.playableDurationMillis || 0) > 0)) {
          bufferLogged = true;
          console.log(`[BUFFER] type=audio ms=${elapsedSince(bufferingStart)}`);
          console.log(`[TOTAL] type=audio ms=${elapsedSince(totalStartMono)}`);
          logEvent('PLAYER', 'Áudio começou a tocar', {
            level: 'success',
            durationMs: elapsedSince(totalStartMono),
            detail: { fromCache: streamResult?.fromCache === true, prefetch: streamResult?.prefetched === true, performanceStage: 'audioStart', bufferMs: elapsedSince(bufferingStart) },
          });
        }
        const statusCode = getStatusCode(status.error);
        if (statusCode) logStreamHttpError(statusCode, lastStreamRequestType, { hasRange: null });
        if (status.audioEngine && status.error) {
          const diag = status.diagnostic || {};
          const diagKey = `${generation}:${status.errorCode}:${diag.stage}:${diag.nativeCode}`;
          if (diagKey !== lastEngineDiagnosticKey) {
            lastEngineDiagnosticKey = diagKey;
            logEvent('PLAYER', 'LomaAudioEngine erro de reprodução', {
              level: 'error',
              detail: {
                engine: 'loma-audio-engine',
                stage: diag.stage || 'unknown',
                code: status.errorCode || diag.code || 'AUDIO_ENGINE_LOAD_FAILED',
                nativeCode: diag.nativeCode ?? 0,
                generation,
              },
            });
          }
        }
        // Forward the native diagnostic/nativeLog too: stripping
        // them here left usePlayerPlayback with a bare error string,
        // which became a generic PLAYER_LOAD_ERROR with empty
        // nativeLog in the final failure log (Davi 0.2.0Testing).
        playbackStatus = { ...playbackStatus, isLoaded: status.isLoaded, isPlaying: status.isPlaying, position: status.positionMillis || 0, duration: status.durationMillis || 0, didJustFinish: !!status.didJustFinish, error: status.error || null, errorCode: status.errorCode || null, audioEngine: status.audioEngine === true, diagnostic: status.diagnostic || null, nativeLog: status.nativeLog || '', transition: status.transition || null, transitionState: status.transitionState || null, transitionEvent: status.transitionEvent || null, isTransitioning: status.isTransitioning === true, transitionCompleted: status.transitionCompleted === true };
        statusCallbacks.forEach(cb => cb(playbackStatus));
        if (onStatusChange) onStatusChange(playbackStatus);
        // didJustFinish is an event, not state: clear it after dispatch so
        // optimistic pause/resume/seek callbacks cannot re-report the same
        // finish (pause/resume at the end repeated/skipped tracks).
        if (playbackStatus.didJustFinish) playbackStatus = { ...playbackStatus, didJustFinish: false };
    };

    // LomaAudioEngine: in Testing builds it is the ONLY audio
    // mechanism (Davi override). expo-av/ExoPlayer audio is never
    // called there, there is no fallback and no dual playback;
    // failures surface with structured diagnostics. Windows
    // passes the flag through the expo-av adapter (forced there
    // too); Android swaps in the engine Sound.
    let sound = null;
    let useAudioEngine = false;
    const engine = await import('./audioEngineService');
    useAudioEngine = engine.audioEngineRequested();
    if (useAudioEngine && Platform.OS !== 'windows') {
      try {
        ({ sound } = await engine.createEngineSound(
          source,
          { ...initialStatus, generation },
          onPlaybackStatus,
        ));
      } catch (engineError) {
        const diag = engineError?.diagnostic || {};
        logEvent('PLAYER', 'LomaAudioEngine falhou ao carregar', {
          level: 'error',
          detail: {
            engine: 'loma-audio-engine',
            stage: diag.stage || 'load',
            code: engineError?.code || diag.code || 'AUDIO_ENGINE_LOAD_FAILED',
            nativeCode: diag.nativeCode ?? 0,
            generation,
          },
        });
        throw engineError;
      }
    }
    if (!sound) {
      if (useAudioEngine && Platform.OS !== 'windows') {
        // Unreachable by construction; guard so a future edit can
        // never silently re-enable ExoPlayer audio in Testing.
        throw Object.assign(new Error('Motor de áudio indisponível.'), {
          code: 'AUDIO_ENGINE_UNAVAILABLE',
        });
      }
      ({ sound } = await Audio.Sound.createAsync(
        source,
        { ...initialStatus, audioEngine: useAudioEngine },
        onPlaybackStatus,
      ));
    }
    if (generation !== playGeneration) {
      await sound.unloadAsync().catch(() => {});
      return { success: false, code: 'SUPERSEDED', error: 'Substituída.' };
    }

    if (streamResult.refreshOperationId) logEvent('REFRESH', 'URL renovada carregada pelo player de áudio', { level: 'success', detail: { operationId: streamResult.refreshOperationId, type: 'audio', stage: 'used' } });
    currentSound = sound;
    // Identity is the original song even when the sounding
    // source is its instrumental version: detached/now-playing/
    // reattach must never adopt the fan upload as the track.
    currentTrack = diagnosticOptions.identityTrack || track;
    currentMediaType = 'audio';
    playbackStatus = { ...playbackStatus, isLoaded: true, isPlaying: diagnosticOptions.shouldPlay !== false, didJustFinish: false, error: null, errorCode: null, diagnostic: null };
    statusCallbacks.forEach(cb => cb(playbackStatus));

    return { success: true, sound, source: streamResult.source || 'youtube-innertube' };
  } catch (error) {
    const diagnostic = createStreamDiagnostic(error, { stage: 'PLAYER_LOAD', source: 'EXOPLAYER_OKHTTP', mediaType: 'audio', streamDiagnostics: currentStreamDiagnostics, retryAttempt, retryPerformed: retryAttempt > 1 });
    return { success: false, code: diagnostic.code || 'PLAYER_ERROR', error: diagnostic.message || error.message, diagnostic, nativeLog: error.nativeLog || diagnostic.nativeLog || '' };
  }
}

export async function startDownload(url, formatId = '', type = 'audio') {
  if (!useLocalInnerTube) return { success: false, error: 'Indisponível' };
  try {
    const result = await YtDlpBridge.download(url, formatId, type);
    return result.success ? { success: true, downloadId: result.downloadId, outputPath: result.outputPath } : { success: false, error: result.error };
  } catch (error) { return { success: false, error: error.message }; }
}

export async function cancelDownload(downloadId) {
  if (!useLocalInnerTube) return { success: false, error: 'Indisponível' };
  try { const result = await YtDlpBridge.cancelDownload(downloadId); return { success: true, cancelled: result.cancelled }; } catch (error) { return { success: false, error: error.message }; }
}
export async function getDownloadProgress(downloadId) { return useLocalInnerTube ? YtDlpBridge.getProgress(downloadId) : { success: false, error: 'Indisponível' }; }
export async function getDownloadPath() { return useLocalInnerTube ? YtDlpBridge.getDownloadPath() : null; }
export function onDownloadEvent(eventType, callback) { return useLocalInnerTube ? YtDlpBridge.onDownloadEvent(eventType, callback) : () => {}; }
export function onDownloadProgress(callback) { return onDownloadEvent('downloadProgress', callback); }
export function onDownloadComplete(callback) { return onDownloadEvent('downloadComplete', callback); }
export function onDownloadError(callback) { return onDownloadEvent('downloadError', callback); }

export async function pauseAudio() {
  try {
    if (!currentSound) return { success: true };
    await currentSound.pauseAsync();
    playbackStatus = { ...playbackStatus, didJustFinish: false, isPlaying: false, error: null, errorCode: null, diagnostic: null }; statusCallbacks.forEach(cb => cb(playbackStatus));
    return { success: true };
  } catch (error) { return { success: false, error: error.message }; }
}

export async function resumeAudio(diagnosticOptions = {}) {
  try {
    if (!currentSound) return { success: false, error: 'Nenhum áudio carregado.' };
    lastStreamRequestType = 'resume';
    await currentSound.playAsync();
    playbackStatus = { ...playbackStatus, didJustFinish: false, isPlaying: true, error: null, errorCode: null, diagnostic: null }; statusCallbacks.forEach(cb => cb(playbackStatus));
    return { success: true };
  } catch (error) { return { success: false, error: error.message }; }
}

async function unloadCurrentSound() {
  try {
    if (activeAudioFilePath) { cacheReleaseInUse({ filePath: activeAudioFilePath }).catch(() => {}); activeAudioFilePath = null; }
    activeAudioStream = null;
    if (currentSound) { await currentSound.stopAsync(); await currentSound.unloadAsync(); }
  } catch (error) {
  } finally {
    // Identity clears even if the native stop/unload rejects, so an
    // explicit stop or profile switch can never leave the previous
    // profile's song in the now-playing bar.
    currentSound = null;
    currentTrack = null; currentMediaType = 'audio';
    playbackStatus = { ...playbackStatus, isLoaded: false, isPlaying: false, position: 0, didJustFinish: false, error: null, errorCode: null, diagnostic: null };
    statusCallbacks.forEach(cb => cb(playbackStatus));
  }
}

export async function stopAudio() {
  playGeneration += 1;
  // Explicit stop (profile switch, remote stop) ends the now-playing
  // identity too; internal mode switches re-remember the track
  // after a successful load, so the bar never leaks across profiles.
  lastPlaybackTrack = null;
  await unloadCurrentSound();
}
export async function seekTo(positionMs) {
  try {
    if (!currentSound) return { success: false, error: 'Nenhum áudio carregado.' };
    lastStreamRequestType = 'seek';
    const sound = currentSound;
    const status = await sound.setPositionAsync(positionMs);
    // A load/unload during the async seek supersedes it: never
    // broadcast the old seek position over the new track.
    if (currentSound !== sound) return { success: false, code: 'SUPERSEDED', error: 'Substituída.' };
    if (status?.error) return { success: false, error: status.error, diagnostic: status.diagnostic || null };
    const realPosition = Number.isFinite(status?.positionMillis)
      ? status.positionMillis : positionMs;
    playbackStatus = { ...playbackStatus, didJustFinish: false, error: null, errorCode: null, diagnostic: null, position: realPosition, transition: status?.transition || playbackStatus.transition || null, transitionState: status?.transitionState || null, transitionEvent: status?.transitionEvent || null };
    statusCallbacks.forEach(cb => cb(playbackStatus));
    return { success: true, positionMs: realPosition, status };
  } catch (error) { return { success: false, error: error.message }; }
}
export async function setVolume(volume) {
  try {
    if (currentSound) {
      const clampedVolume = Math.max(0, Math.min(1, volume));
      await currentSound.setVolumeAsync(clampedVolume);
      playbackStatus.volume = clampedVolume; statusCallbacks.forEach(cb => cb(playbackStatus));
    }
  } catch (error) {}
}
export async function toggleMute() {
  try {
    if (currentSound) {
      const newMuted = !playbackStatus.isMuted;
      await currentSound.setIsMutedAsync(newMuted);
      playbackStatus.isMuted = newMuted; statusCallbacks.forEach(cb => cb(playbackStatus));
    }
  } catch (error) {}
}
export async function setPlaybackRate(rate) {
  try {
    if (currentSound) {
      await currentSound.setRateAsync(rate, playbackStatus.shouldCorrectPitch);
      playbackStatus.rate = rate; statusCallbacks.forEach(cb => cb(playbackStatus));
    }
  } catch (error) {}
}

export function onPlaybackStatusChange(callback) { statusCallbacks.push(callback); return () => { statusCallbacks = statusCallbacks.filter(cb => cb !== callback); }; }
export function getActiveAudioSource(track) {
  return !track || currentTrack?.uri === track.uri ? activeAudioStream?.resolvedSource || null : null;
}
export function getActiveMediaFilePath() { return activeAudioFilePath || null; }
export function getPlaybackStatus() { return { ...playbackStatus }; }
export function getCurrentSound() { return currentSound; }
export function getCurrentTrack() { return currentTrack; }
export function getCurrentMediaType() { return currentMediaType; }
export function getCurrentStreamDiagnostics() { return currentStreamDiagnostics ? { ...currentStreamDiagnostics } : null; }

export default { isLocalInnerTubeAvailable, setupAudioMode, getStreamUrl, getCachedStreamEntry, invalidateStreamCache, invalidateActiveStream, clearStreamCache, getVideoFile, getAudioFile, playAudio, startDownload, cancelDownload, getDownloadProgress, getDownloadPath, onDownloadEvent, onDownloadProgress, onDownloadComplete, onDownloadError, pauseAudio, resumeAudio, stopAudio, seekTo, setVolume, toggleMute, setPlaybackRate, onPlaybackStatusChange, getPlaybackStatus, getActiveMediaFilePath, getCurrentSound, getCurrentTrack, getNowPlayingTrack, getCurrentMediaType, getCurrentStreamDiagnostics };
