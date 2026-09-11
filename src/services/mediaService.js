/**
 * MediaService - LomaTunes Mobile
 * 
 * Serviço de mídia e streaming com suporte a:
 * 1. yt-dlp local via módulo nativo Android (preferido)
 * 2. Servidor remoto como fallback
 * 
 * Funcionalidades:
 * - Streaming de áudio/vídeo
 * - Reprodução centralizada em UMA instância global de áudio (sobrevive à
 *   desmontagem da tela Player)
 * - Cache curto de URLs de stream para reduzir re-extrações no YouTube
 * - Downloads com progresso
 * - Gerenciamento de arquivo local
 * - Controles de reprodução
 */

import { Audio } from 'expo-av';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as YtDlpBridge from '../native/YtDlpBridge';
import {
  registerDownloadedFile as cacheRegisterFile,
  markMediaUsed as cacheMarkMediaUsed,
  releaseInUse as cacheReleaseInUse,
} from './cacheMaintenanceService';
import {
  createStreamDiagnostic,
  getHeaderPresence,
  getHttpStatus,
  safeUrlParts,
  withRetryContext,
} from '../utils/errors';

// URL base do servidor backend (fallback)
const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REMOTE_REQUEST_TIMEOUT_MS = 30000;

// Última escolha do usuário entre reproduzir em ÁUDIO ou VÍDEO. Persistida no
// AsyncStorage para que a próxima música (inclusive as da fila automática)
// carregue automaticamente no mesmo modo, sem perguntar de novo.
const MEDIA_TYPE_PREF_KEY = '@loma_media_type_preference_v1';

// URLs assinadas do googlevideo valem ~6h, mas são mantidas em cache por um
// período bem menor. Isso evita re-executar o yt-dlp (e re-bater no YouTube)
// a cada replay da mesma faixa, reduzindo bloqueios por volume de requisições,
// sem correr o risco de reutilizar uma URL expirada.
const STREAM_CACHE_TTL_MS = 8 * 60 * 1000;
const STREAM_EXPIRY_SAFETY_MS = 60 * 1000;

async function fetchRemoteJson(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REMOTE_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = { error: text.slice(0, 500) };
    }
    if (!response.ok) {
      const detail = data.error || data.message || 'sem detalhes do servidor';
      const error = new Error(`HTTP ${response.status}: ${detail}`);
      error.code = 'REMOTE_HTTP_ERROR';
      error.status = response.status;
      error.stage = 'HTTP_RESPONSE';
      error.source = 'BACKEND';
      error.providerError = detail;
      error.body = text.slice(0, 500);
      throw error;
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error(`Servidor de stream excedeu ${REMOTE_REQUEST_TIMEOUT_MS / 1000} segundos.`);
      timeoutError.code = 'STREAM_TIMEOUT';
      timeoutError.stage = 'HTTP_REQUEST';
      timeoutError.source = 'BACKEND';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Estado global do player
// ---------------------------------------------------------------------------

// A reprodução de áudio vive aqui, fora da árvore React. A tela Player pode
// desmontar sem interromper o som; ao voltar, ela reanexa a este estado.
let currentSound = null;
let currentTrack = null;
let currentMediaType = 'audio';
let playbackStatus = {
  isLoaded: false,
  isPlaying: false,
  position: 0,
  duration: 0,
  rate: 1.0,
  shouldCorrectPitch: true,
  volume: 1.0,
  isMuted: false,
  didJustFinish: false,
  error: null,
  diagnostic: null,
};

// Callbacks de status
let statusCallbacks = [];

// Cache de URLs de stream (chave -> { data, timestamp, expiresAt })
const streamCache = new Map();

// Contexto seguro do último stream/player para correlacionar um erro do
// ExoPlayer sem registrar a URL ou valores de headers.
let currentStreamDiagnostics = null;
let lastStreamRequestType = 'initial';

// Geração de reprodução: invalida playAudio em andamento quando outra faixa é
// solicitada, evitando duas músicas tocando ao mesmo tempo (race condition).
let playGeneration = 0;

// Caminho do arquivo de áudio atualmente carregado na instância global. Protege
// o arquivo da limpeza de cache enquanto o som estiver em reprodução/pausado.
let activeAudioFilePath = null;

// Deduplicação de requisições de arquivo (audio_cache / video_cache): se a
// mesma mídia já está sendo baixada (ex.: prefetch em andamento), reutiliza
// a mesma Promise em vez de disparar outra requisição nativa que cancelaria
// a anterior (o executor nativo é único).
const pendingFileRequests = new Map(); // key -> Promise

function fileRequestKey(mediaUrl, type) {
  if (!mediaUrl || typeof mediaUrl !== 'string') return `${type}:${String(mediaUrl)}`;
  const match = String(mediaUrl).match(/[?&]v=([A-Za-z0-9_-]{6,})/);
  if (match) return `${type}:${match[1]}`;
  // Fallback hash curto determinístico para URLs sem videoId
  let h = 0x811c9dc5;
  const s = String(mediaUrl);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${type}:url_${(h >>> 0).toString(36)}`;
}

// Flag para usar modo local
const useLocalYtDlp = YtDlpBridge.isAvailable();

// ExoPlayer/OkHttpDataSource acrescenta estes headers por conta própria em
// cada requisição (inclusive nas requisições Range). Repassá-los vindos do
// yt-dlp cria valores duplicados e pode fazer o googlevideo rejeitar a URL.
const EXOPLAYER_MANAGED_HEADERS = new Set(['user-agent', 'accept-encoding']);

function normalizeHeaders(headers, { forPlayer = false } = {}) {
  if (!headers || typeof headers !== 'object') return undefined;
  const normalized = Object.fromEntries(
    Object.entries(headers)
      .filter(([key]) => !forPlayer || !EXOPLAYER_MANAGED_HEADERS.has(String(key).toLowerCase()))
      .map(([key, value]) => [key, String(value)])
  );
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizePlayerHeaders(headers) {
  return normalizeHeaders(headers, { forPlayer: true });
}

function getHeaderNames(headers) {
  return Object.keys(headers && typeof headers === 'object' ? headers : {})
    .map(String)
    .sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// Diagnóstico seguro (mascarado) para comparar reproduções que funcionam e
// as que retornam 403, sem expor tokens/assinaturas/cookies.
// ---------------------------------------------------------------------------

function maskUrl(url) {
  if (!url) return '';
  const value = String(url);
  const queryStart = value.search(/[?#]/);
  // Não preservar nenhum valor de query: URLs do googlevideo carregam
  // assinatura, expiração e outros parâmetros sensíveis além de sig/n/token.
  return queryStart >= 0 ? `${value.slice(0, queryStart)}?...REDACTED` : value;
}

function urlDomain(url) {
  if (!url) return '';
  const match = String(url).match(/^https?:\/\/([^/?#]+)/i);
  return match ? match[1] : '';
}

function hasExpiryParams(url) {
  if (!url) return false;
  return /[?&](expire|exp|expires|deadline)=/i.test(String(url));
}

function logStreamDiagnostics(event, extra = {}) {
  const entry = {
    ts: new Date().toISOString(),
    event,
    ...extra,
  };
  console.log(`[StreamDiagnostics] ${JSON.stringify(entry)}`);

  const nativeStage = event === 'ytdlp-result'
    ? 'YTDLP_EXTRACTION'
    : event === 'STREAM_HTTP_ERROR'
      ? (extra.requestType === 'resume' ? 'PLAYER_RESUME' : extra.requestType === 'seek' ? 'PLAYER_SEEK' : 'PLAYER_LOAD')
      : event === 'STREAM_PLAYER_REQUEST' ? 'PLAYER_LOAD' : 'STREAM';
  YtDlpBridge.logStreamEvent({
    stage: nativeStage,
    status: extra.status || 0,
    domain: extra.domain || '',
    format: extra.ext || extra.format || '',
    protocol: extra.protocol || '',
    fromCache: extra.fromCache === true,
    retryAttempt: extra.retryAttempt || (extra.requestType === 'initial-retry' ? 2 : 1),
    range: extra.hasRange === true ? 'confirmed' : extra.hasRange === false ? 'false' : 'unknown',
  });
}

function getStatusCode(error) {
  return getHttpStatus(error);
}

function logStreamHttpError(status, requestType, extra = {}) {
  if (!status) return;
  logStreamDiagnostics('STREAM_HTTP_ERROR', {
    status,
    method: 'GET',
    requestType,
    // null significa que somente o DataSource nativo pode confirmar o Range.
    hasRange: extra.hasRange ?? null,
    rangeLength: extra.rangeLength ?? null,
    ...currentStreamDiagnostics,
  });
}

function describeStreamResult(url, result) {
  const metadata = result?.format || result || {};
  const sourceHeaders = result?.http_headers || result?.headers || metadata.http_headers || metadata.headers;
  const safeUrl = safeUrlParts(url);
  return {
    domain: safeUrl.domain || urlDomain(url),
    path: safeUrl.path,
    formatId: metadata.format_id || metadata.formatId || '',
    ext: metadata.ext || '',
    container: metadata.container || '',
    mimeType: metadata.mime_type || metadata.mimeType || '',
    abr: metadata.abr ?? null,
    acodec: metadata.acodec || '',
    vcodec: metadata.vcodec || '',
    height: metadata.height ?? null,
    width: metadata.width ?? null,
    fps: metadata.fps ?? null,
    protocol: metadata.protocol || '',
    headerNames: getHeaderNames(sourceHeaders),
    headerPresence: getHeaderPresence(sourceHeaders),
    playerHeaderNames: getHeaderNames(normalizePlayerHeaders(sourceHeaders)),
    hasExpiry: hasExpiryParams(url),
    maskedUrl: maskUrl(url),
    fromCache: result?.fromCache ?? false,
    streamAgeSec: result?.streamAgeSec ?? 0,
    cacheHit: result?.cacheHit,
    cacheExpired: result?.cacheExpired,
    cacheInvalidated: result?.cacheInvalidated,
    urlFresh: result?.urlFresh,
  };
}

function makeStreamFailure(error, context = {}) {
  const diagnostic = createStreamDiagnostic(error, context);
  return {
    success: false,
    code: diagnostic.code,
    error: diagnostic.message,
    diagnostic,
  };
}

/**
 * Verifica se o yt-dlp local está disponível
 */
export function isLocalYtDlpAvailable() {
  return useLocalYtDlp;
}

/** Retorna o último modo de reprodução escolhido pelo usuário ('audio'|'video'). */
export async function getLastMediaTypePreference() {
  try {
    const stored = await AsyncStorage.getItem(MEDIA_TYPE_PREF_KEY);
    return stored === 'video' ? 'video' : 'audio';
  } catch (error) {
    console.warn('[MediaService] Falha ao ler preferência de mídia:', error?.message);
    return 'audio';
  }
}

/** Grava a última escolha do usuário entre áudio e vídeo. */
export async function saveMediaTypePreference(type) {
  try {
    await AsyncStorage.setItem(MEDIA_TYPE_PREF_KEY, type === 'video' ? 'video' : 'audio');
  } catch (error) {
    console.warn('[MediaService] Falha ao salvar preferência de mídia:', error?.message);
  }
}

/**
 * Configura o modo de áudio para funcionar em background
 */
export async function setupAudioMode() {
  try {
    await Audio.setAudioModeAsync({
      allowsRecordingIOS: false,
      staysActiveInBackground: true,
      playsInSilentModeIOS: true,
      shouldDuckAndroid: true,
      playThroughEarpieceAndroid: false,
    });
    // Modo de áudio configurado com sucesso
  } catch (error) {
    console.error('[MediaService] Erro ao configurar modo de áudio:', error);
  }
}

function getUrlExpiryMs(url) {
  if (!url) return null;
  const match = String(url).match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return value < 1e12 ? value * 1000 : value;
}

function getCachedStream(key) {
  const item = streamCache.get(key);
  if (!item) return { item: null, cacheHit: false, cacheExpired: false, cacheAge: null };
  const now = Date.now();
  const cacheAge = Math.floor((now - item.timestamp) / 1000);
  const ttlExpired = now - item.timestamp >= STREAM_CACHE_TTL_MS;
  const urlExpired = item.expiresAt && now + STREAM_EXPIRY_SAFETY_MS >= item.expiresAt;
  if (ttlExpired || urlExpired) {
    streamCache.delete(key);
    return { item: null, cacheHit: false, cacheExpired: true, cacheAge };
  }
  return { item, cacheHit: true, cacheExpired: false, cacheAge };
}

function cacheStream(key, data) {
  if (data?.success && data?.url) {
    streamCache.set(key, {
      data,
      timestamp: Date.now(),
      expiresAt: getUrlExpiryMs(data.url),
    });
  }
  return data;
}

/**
 * Obtém a URL de stream de uma música/video
 *
 * Estratégia:
 * 1. Usa cache de curta duração (evita re-extração desnecessária)
 * 2. Tenta obter stream local via yt-dlp
 * 3. Usa servidor remoto como fallback
 *
 * @param {string} mediaUrl - URL original do YouTube
 * @param {string} type - Tipo: 'audio' ou 'video'
 * @param {object} options - { quality, bypassCache }
 * @returns {Promise<object>} URL do stream
 */
export async function getStreamUrl(mediaUrl, type = 'audio', options = {}) {
  if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) {
    return makeStreamFailure(
      { code: 'STREAM_URL_ERROR', message: 'URL da música inválida.', exceptionClass: 'InvalidUrlError' },
      { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: type, method: 'GET' }
    );
  }

  const quality = options.quality || (type === 'audio' ? 'high' : '1080p');
  const bypassCache = options.bypassCache === true;
  const cacheKey = `${type}:${mediaUrl}:${quality}`;

  const cacheLookup = bypassCache
    ? { item: null, cacheHit: false, cacheExpired: false, cacheAge: null }
    : getCachedStream(cacheKey);
  if (cacheLookup.item) {
    const cached = {
      ...cacheLookup.item.data,
      fromCache: true,
      cacheHit: true,
      cacheExpired: false,
      urlFresh: false,
      streamAgeSec: cacheLookup.cacheAge,
    };
    currentStreamDiagnostics = describeStreamResult(cached.url, cached);
    logStreamDiagnostics('stream-cache-hit', {
      type,
      quality,
      ...currentStreamDiagnostics,
    });
    return cached;
  }

  let localFailure = null;
  if (useLocalYtDlp) {
    try {
      const startedAt = Date.now();
      const result = type === 'audio'
        ? await YtDlpBridge.getAudioStream(mediaUrl, quality)
        : await YtDlpBridge.getVideoStream(mediaUrl, quality);

      logStreamDiagnostics('ytdlp-result', {
        type,
        quality,
        elapsedMs: Date.now() - startedAt,
        success: !!result?.success,
        code: result?.code || '',
        ...describeStreamResult(result?.url || '', result || {}),
      });

      if (result?.success && result.url) {
        const streamData = {
          success: true,
          url: result.url,
          // Não enviar User-Agent/Accept-Encoding do yt-dlp: o ExoPlayer
          // adiciona esses headers em todas as requisições que faz.
          headers: normalizePlayerHeaders(result.http_headers),
          format: result,
          source: 'local-ytdlp',
          fromCache: false,
          cacheHit: false,
          cacheExpired: cacheLookup.cacheExpired,
          urlFresh: true,
          streamAgeSec: 0,
        };
        currentStreamDiagnostics = describeStreamResult(streamData.url, streamData);
        return cacheStream(cacheKey, streamData);
      }
      if (result?.code === 'CANCELLED') {
        const diagnostic = createStreamDiagnostic(result, { stage: 'NATIVE_MODULE', source: 'NATIVE_MODULE', mediaType: type, url: mediaUrl });
        return { success: false, code: 'CANCELLED', error: diagnostic.message, diagnostic };
      }
      localFailure = makeStreamFailure(result || {
        code: 'YTDLP_EXTRACTION_ERROR',
        error: 'O yt-dlp local não retornou uma URL de stream.',
      }, {
        stage: 'YTDLP_EXTRACTION',
        source: 'YTDLP',
        mediaType: type,
        url: mediaUrl,
        method: 'GET',
        cacheHit: false,
        cacheExpired: cacheLookup.cacheExpired,
        urlFresh: false,
      });
      console.error('[MediaService] Extração local falhou:', localFailure.code);
    } catch (error) {
      if (error?.code === 'CANCELLED') return { success: false, code: 'CANCELLED', error: 'Operação cancelada.', diagnostic: createStreamDiagnostic(error, { stage: 'NATIVE_MODULE', source: 'NATIVE_MODULE', mediaType: type, url: mediaUrl }) };
      localFailure = makeStreamFailure(error, {
        stage: 'YTDLP_EXTRACTION',
        source: 'YTDLP',
        mediaType: type,
        url: mediaUrl,
        method: 'GET',
        cacheHit: false,
        cacheExpired: cacheLookup.cacheExpired,
        urlFresh: false,
      });
      console.error('[MediaService] Extração local falhou:', localFailure.code);
    }

    // Não iniciar uma segunda extração quando a solicitação foi substituída
    // por outra faixa; isso evita corrida entre músicas no player.
    if (localFailure?.code === 'CANCELLED') return { success: false, ...localFailure };

    // Em builds com o módulo local (Chaquopy), a falha local é definitiva: o
    // endpoint remoto externo historicamente responde HTTP 500 e apenas
    // mascara a causa real do processamento local. O fallback remoto fica
    // reservado exclusivamente para builds sem Chaquopy (Expo Go/não-Android),
    // onde não existe yt-dlp local para consultar.
    if (localFailure) {
      return { ...localFailure, remoteFallback: 'SKIPPED' };
    }
  }

  // Compatibilidade para Expo Go / builds sem o módulo nativo local.
  try {
    const data = await fetchRemoteJson(
      `${SERVER_URL}/api/stream?url=${encodeURIComponent(mediaUrl)}&type=${encodeURIComponent(type)}&quality=${encodeURIComponent(quality)}`
    );
    const streamUrl = data.url || data.streamUrl;
    if (!streamUrl) {
      const error = new Error('Servidor não retornou URL de stream.');
      error.code = 'INVALID_STREAM_RESPONSE';
      throw error;
    }

    logStreamDiagnostics('remote-result', {
      type,
      quality,
      ...describeStreamResult(streamUrl, data),
    });

    const streamData = {
      success: true,
      url: streamUrl,
      urls: data.urls || [streamUrl],
      headers: normalizePlayerHeaders(data.headers || data.http_headers),
      source: 'remote-server',
      fallbackFrom: localFailure?.code || null,
      fromCache: false,
      cacheHit: false,
      cacheExpired: cacheLookup.cacheExpired,
      urlFresh: true,
      streamAgeSec: 0,
    };
    currentStreamDiagnostics = describeStreamResult(streamData.url, streamData);
    return cacheStream(cacheKey, streamData);
  } catch (error) {
    const remoteFailure = makeStreamFailure(error, {
      stage: error.stage || 'HTTP_RESPONSE',
      source: 'BACKEND',
      mediaType: type,
      url: mediaUrl,
      method: 'GET',
      cacheHit: false,
      cacheExpired: cacheLookup.cacheExpired,
      urlFresh: false,
      causes: localFailure?.diagnostic ? [localFailure.diagnostic] : undefined,
    });
    console.error('[MediaService] Stream remoto falhou:', remoteFailure.code);
    return {
      ...remoteFailure,
      details: { local: localFailure?.diagnostic || localFailure, remote: remoteFailure.diagnostic },
    };
  }
}

/**
 * Prepara um arquivo de vídeo MP4 local (yt-dlp + ffmpeg fazem o merge de
 * bestvideo+bestaudio dentro do próprio APK). O player toca o arquivo pronto,
 * codificado h264/aac e compatível com o ExoPlayer de qualquer TV Box.
 *
 * Deduplicação: se a mesma mídia já está sendo baixada (prefetch / Player
 * concorrente), a mesma Promise é reutilizada — nunca duas tarefas paralelas
 * para o mesmo arquivo e nunca cancelamento do download já em andamento.
 */
export async function getVideoFile(mediaUrl, quality = '720p') {
  if (!useLocalYtDlp) {
    return makeStreamFailure(
      { code: 'NATIVE_MODULE_ERROR', message: 'Processamento local indisponível neste build.', exceptionClass: 'NativeModuleUnavailableError' },
      { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: 'video', method: 'GET' }
    );
  }
  const dedupKey = fileRequestKey(mediaUrl, `video:${quality}`);
  if (pendingFileRequests.has(dedupKey)) {
    console.log(`[MEDIA] VIDEO já em download → reutilizando: ${mediaUrl.slice(0, 60)}`);
    console.log(`[MEDIA] VIDEO → DOWNLOAD IN FLIGHT`);
    console.log(`[MEDIA] VIDEO → WAITING EXISTING TASK`);
    return pendingFileRequests.get(dedupKey);
  }
  const task = (async () => {
    try {
      const result = await YtDlpBridge.getVideoFile(mediaUrl, quality);
      if (result?.success && result.filePath) {
        if (result.fromCache === true) {
          console.log(`[CACHE] VIDEO → FOUND — ${mediaUrl.slice(0, 50)}`);
          console.log(`[PLAYER] VIDEO → CACHE HIT — ${mediaUrl.slice(0, 50)}`);
          console.log(`[PLAYER] VIDEO → USING PREFETCHED MEDIA`);
        } else {
          console.log(`[CACHE] VIDEO → DOWNLOADED — ${mediaUrl.slice(0, 50)}`);
          console.log(`[PLAYER] VIDEO → CACHE MISS`);
          console.log(`[PLAYER] VIDEO → DOWNLOAD START`);
        }
        // Registra no gerenciador de cache (limpeza por 3 dias sem uso / versão
        // não utilizada). Nunca bloqueia a reprodução.
        cacheRegisterFile({
          url: mediaUrl,
          type: 'video',
          filePath: result.filePath,
          fileSize: result.fileSize,
        }).catch(() => {});
        return {
          ...result,
          source: 'local-ytdlp-file',
          fromCache: result.fromCache === true,
        };
      }
      if (result?.code === 'CANCELLED') {
        return { success: false, code: 'CANCELLED', error: 'Operação cancelada.' };
      }
      return makeStreamFailure(result || {
        code: 'YTDLP_EXTRACTION_ERROR',
        error: 'Falha ao preparar o vídeo local.',
      }, {
        stage: 'YTDLP_EXTRACTION',
        source: 'YTDLP',
        mediaType: 'video',
        url: mediaUrl,
        method: 'GET',
        cacheHit: false,
        urlFresh: false,
      });
    } catch (error) {
      return makeStreamFailure(error, {
        stage: 'YTDLP_EXTRACTION',
        source: 'YTDLP',
        mediaType: 'video',
        url: mediaUrl,
        method: 'GET',
        cacheHit: false,
        urlFresh: false,
      });
    } finally {
      pendingFileRequests.delete(dedupKey);
    }
  })();
  pendingFileRequests.set(dedupKey, task);
  return task;
}

/**
 * Prepara um arquivo de áudio local (yt-dlp baixa a stream m4a/AAC com os
 * headers corretos do cliente). O player toca o arquivo pronto, eliminando o
 * HTTP 403 que o ExoPlayer recebe ao buscar a URL assinada do googlevideo com
 * um User-Agent genérico.
 *
 * Deduplicação idêntica à de vídeo: mesma mídia nunca é baixada duas vezes
 * em paralelo.
 */
export async function getAudioFile(mediaUrl, quality = 'high') {
  if (!useLocalYtDlp) {
    return makeStreamFailure(
      { code: 'NATIVE_MODULE_ERROR', message: 'Processamento local indisponível neste build.', exceptionClass: 'NativeModuleUnavailableError' },
      { stage: 'STREAM_URL', source: 'MEDIA_SERVICE', mediaType: 'audio', method: 'GET' }
    );
  }
  const dedupKey = fileRequestKey(mediaUrl, `audio:${quality}`);
  if (pendingFileRequests.has(dedupKey)) {
    console.log(`[MEDIA] AUDIO já em download → reutilizando: ${mediaUrl.slice(0, 60)}`);
    console.log(`[MEDIA] AUDIO → DOWNLOAD IN FLIGHT`);
    console.log(`[MEDIA] AUDIO → WAITING EXISTING TASK`);
    return pendingFileRequests.get(dedupKey);
  }
  const task = (async () => {
    try {
      const result = await YtDlpBridge.getAudioFile(mediaUrl, quality);
      if (result?.success && result.filePath) {
        if (result.fromCache === true) {
          console.log(`[CACHE] AUDIO → FOUND — ${mediaUrl.slice(0, 50)}`);
          console.log(`[PLAYER] AUDIO → CACHE HIT — ${mediaUrl.slice(0, 50)}`);
          console.log(`[PLAYER] AUDIO → USING PREFETCHED MEDIA`);
        } else {
          console.log(`[CACHE] AUDIO → DOWNLOADED — ${mediaUrl.slice(0, 50)}`);
          console.log(`[PLAYER] AUDIO → CACHE MISS`);
          console.log(`[PLAYER] AUDIO → DOWNLOAD START`);
        }
        // Registra no gerenciador de cache (limpeza por 3 dias sem uso / versão
        // não utilizada). Nunca bloqueia a reprodução.
        cacheRegisterFile({
          url: mediaUrl,
          type: 'audio',
          filePath: result.filePath,
          fileSize: result.fileSize,
        }).catch(() => {});
        return {
          ...result,
          source: 'local-ytdlp-file',
          fromCache: result.fromCache === true,
        };
      }
      if (result?.code === 'CANCELLED') {
        return { success: false, code: 'CANCELLED', error: 'Operação cancelada.' };
      }
      return makeStreamFailure(result || {
        code: 'YTDLP_EXTRACTION_ERROR',
        error: 'Falha ao preparar o áudio local.',
      }, {
        stage: 'YTDLP_EXTRACTION',
        source: 'YTDLP',
        mediaType: 'audio',
        url: mediaUrl,
        method: 'GET',
        cacheHit: false,
        urlFresh: false,
      });
    } catch (error) {
      return makeStreamFailure(error, {
        stage: 'YTDLP_EXTRACTION',
        source: 'YTDLP',
        mediaType: 'audio',
        url: mediaUrl,
        method: 'GET',
        cacheHit: false,
        urlFresh: false,
      });
    } finally {
      pendingFileRequests.delete(dedupKey);
    }
  })();
  pendingFileRequests.set(dedupKey, task);
  return task;
}

/**
 * Invalida a URL de stream em cache para um mediaUrl/type específico.
 * Usado quando o ExoPlayer reporta 403 para forçar uma nova extração.
 */
export function invalidateStreamCache(mediaUrl, type = 'audio') {
  let removed = false;
  for (const key of Array.from(streamCache.keys())) {
    if (key.startsWith(`${type}:${mediaUrl}:`)) {
      streamCache.delete(key);
      removed = true;
    }
  }
  return removed;
}

/**
 * Limpa todo o cache de URLs de stream.
 */
export function clearStreamCache() {
  streamCache.clear();
}

/**
 * Reproduz uma música (áudio) usando a instância global de áudio.
 *
 * @param {object} track - Dados da música
 * @param {function} onStatusChange - Callback de mudança de status
 */
export async function playAudio(track, onStatusChange = null, requestType = 'initial', diagnosticOptions = {}) {
  const generation = ++playGeneration;
  const retryAttempt = diagnosticOptions.retryAttempt || (requestType === 'initial-retry' ? 2 : 1);
  lastStreamRequestType = requestType;
  try {
    // Descarregar a reprodução atual sem invalidar esta geração.
    await unloadCurrentSound();

    // Configurar modo de áudio
    await setupAudioMode();

    // No modo ÁUDIO, usar a versão oficial (Topic/Official Audio) quando
    // disponível — nunca simplesmente extrair o áudio do videoclipe.
    let effectiveUri = track?.uri || null;
    let resolvedAudio = null;
    try {
      const { resolveAudioSource } = await import('./audioSourceService');
      resolvedAudio = await resolveAudioSource(track);
      if (resolvedAudio?.uri) {
        effectiveUri = resolvedAudio.uri;
        if (!resolvedAudio.fallback) {
          console.log(`[PLAYER] AUDIO → USING PREFETCHED MEDIA (${resolvedAudio.sourceType} ${resolvedAudio.confidence}%)`);
        } else {
          console.log(`[PLAYER] AUDIO → CACHE MISS (${resolvedAudio.fallbackReason})`);
          console.log(`[PLAYER] AUDIO → DOWNLOAD START (fallback para áudio do vídeo original)`);
        }
      }
    } catch (error) {
      console.warn('[PLAYER] AUDIO resolve falhou, usando fallback:', error?.message);
    }
    // Obter o arquivo de áudio local (yt-dlp baixa com os headers corretos). Já
    // deduplicado em getAudioFile: se o prefetch dessa mídia está em download,
    // a mesma Promise é reutilizada (CACHE HIT / WAITING EXISTING TASK).
    // No modo ÁUDIO a URI pode ser a versão oficial resolvida (Topic etc.).
    // O ExoPlayer do expo-av força um User-Agent genérico ao buscar a URL
    // assinada do googlevideo, que o CDN rejeita com 403 em várias redes;
    // reproduzir o arquivo local elimina essa dependência de rede.
    const fileResult = await getAudioFile(effectiveUri);

    // Uma nova faixa foi solicitada enquanto esta baixava o áudio.
    if (generation !== playGeneration) {
      return { success: false, code: 'SUPERSEDED', error: 'Substituída por outra faixa.' };
    }

    if (!fileResult.success) {
      const diagnostic = fileResult.diagnostic
        ? withRetryContext(fileResult.diagnostic, {
          retryAttempt,
          retryPerformed: retryAttempt > 1,
          cacheInvalidated: diagnosticOptions.cacheInvalidated,
          attempts: diagnosticOptions.attempts,
        })
        : createStreamDiagnostic(fileResult, {
          stage: 'YTDLP_EXTRACTION',
          source: 'MEDIA_SERVICE',
          mediaType: 'audio',
          retryAttempt,
          retryPerformed: retryAttempt > 1,
          cacheInvalidated: diagnosticOptions.cacheInvalidated,
        });
      return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
    }

    currentStreamDiagnostics = {
      domain: 'local-file',
      path: fileResult.filePath || '',
      ext: fileResult.ext || 'm4a',
      container: fileResult.container || 'm4a',
      protocol: 'local-file',
      fromCache: fileResult.fromCache === true,
      cacheHit: fileResult.fromCache === true,
    };
    logStreamDiagnostics('STREAM_PLAYER_REQUEST', {
      ...currentStreamDiagnostics,
      method: 'GET',
      requestType,
      hasRange: false,
      rangeLength: 0,
      playerHeaderNames: [],
    });
    const source = { uri: `file://${fileResult.filePath}` };
    const { sound } = await Audio.Sound.createAsync(
      source,
      {
        shouldPlay: true,
        rate: playbackStatus.rate,
        shouldCorrectPitch: playbackStatus.shouldCorrectPitch,
        volume: playbackStatus.volume,
      },
      (status) => {
        // Não associar um callback tardio da faixa anterior ao stream atual.
        if (generation !== playGeneration) return;
        const statusCode = getStatusCode(status.error);
        const statusDiagnostic = statusCode || status.error
          ? createStreamDiagnostic(status.error || { code: 'PLAYER_LOAD_ERROR' }, {
            stage: 'PLAYER_LOAD',
            source: 'EXOPLAYER_OKHTTP',
            mediaType: 'audio',
            streamDiagnostics: currentStreamDiagnostics,
            method: 'GET',
            range: lastStreamRequestType === 'initial' || lastStreamRequestType === 'initial-retry' ? false : null,
            retryAttempt,
            retryPerformed: retryAttempt > 1,
            cacheInvalidated: diagnosticOptions.cacheInvalidated,
          })
          : null;
        if (statusCode) {
          logStreamHttpError(statusCode, lastStreamRequestType, {
            hasRange: lastStreamRequestType === 'initial' || lastStreamRequestType === 'initial-retry' ? false : null,
          });
        }
        playbackStatus = {
          ...playbackStatus,
          isLoaded: status.isLoaded,
          isPlaying: status.isPlaying,
          position: status.positionMillis || 0,
          duration: status.durationMillis || 0,
          didJustFinish: !!status.didJustFinish,
          error: status.error || null,
          diagnostic: statusDiagnostic,
        };

        // Notificar callbacks
        statusCallbacks.forEach(cb => cb(playbackStatus));

        // Chamar callback específico
        if (onStatusChange) {
          onStatusChange(playbackStatus);
        }
      }
    );

    // A faixa foi substituída durante o carregamento; descartar esta instância.
    if (generation !== playGeneration) {
      await sound.unloadAsync().catch(() => {});
      return { success: false, code: 'SUPERSEDED', error: 'Substituída por outra faixa.' };
    }

    currentSound = sound;
    currentTrack = track;
    currentMediaType = 'audio';
    playbackStatus = {
      ...playbackStatus,
      isLoaded: true,
      isPlaying: true,
      error: null,
    };
    statusCallbacks.forEach(cb => cb(playbackStatus));

    // Arquivo em uso agora: marca como utilizado e protege da limpeza de cache.
    if (fileResult.filePath) {
      activeAudioFilePath = fileResult.filePath;
      cacheMarkMediaUsed({ filePath: fileResult.filePath }).catch(() => {});
    }

    // Reproduzindo áudio
    return { success: true, sound, source: fileResult.source };
  } catch (error) {
    const statusCode = getStatusCode(error);
    const diagnostic = createStreamDiagnostic(error, {
      stage: 'PLAYER_LOAD',
      source: 'EXOPLAYER_OKHTTP',
      mediaType: 'audio',
      streamDiagnostics: currentStreamDiagnostics,
      method: 'GET',
      range: requestType === 'initial' || requestType === 'initial-retry' ? false : null,
      retryAttempt,
      retryPerformed: retryAttempt > 1,
      cacheInvalidated: diagnosticOptions.cacheInvalidated,
    });
    logStreamHttpError(statusCode, lastStreamRequestType, {
      hasRange: lastStreamRequestType === 'initial' || lastStreamRequestType === 'initial-retry' ? false : null,
    });
    console.error('[MediaService] Erro ao reproduzir áudio:', diagnostic.code);
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
}

/**
 * Inicia um download de áudio/vídeo
 *
 * @param {string} url - URL do YouTube
 * @param {string} formatId - ID do formato (opcional)
 * @param {string} type - Tipo: 'audio' ou 'video'
 * @returns {Promise<object>} ID do download
 */
export async function startDownload(url, formatId = '', type = 'audio') {
  if (!useLocalYtDlp) {
    return {
      success: false,
      error: 'Download local não disponível. Use Expo Prebuild.',
    };
  }

  try {
    const result = await YtDlpBridge.download(url, formatId, type);

    if (result.success) {
      // Download iniciado
      return {
        success: true,
        downloadId: result.downloadId,
        outputPath: result.outputPath,
      };
    }

    return { success: false, error: result.error };
  } catch (error) {
    console.error('[MediaService] Erro ao iniciar download:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Cancela um download em andamento
 *
 * @param {string} downloadId - ID do download
 * @returns {Promise<object>} Resultado do cancelamento
 */
export async function cancelDownload(downloadId) {
  if (!useLocalYtDlp) {
    return { success: false, error: 'Módulo local não disponível' };
  }

  try {
    const result = await YtDlpBridge.cancelDownload(downloadId);
    // Download cancelado
    return { success: true, cancelled: result.cancelled };
  } catch (error) {
    console.error('[MediaService] Erro ao cancelar download:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Retorna o progresso de um download
 *
 * @param {string} downloadId - ID do download
 * @returns {Promise<object>} Informações de progresso
 */
export async function getDownloadProgress(downloadId) {
  if (!useLocalYtDlp) {
    return { success: false, error: 'Módulo local não disponível' };
  }

  try {
    return await YtDlpBridge.getProgress(downloadId);
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Retorna o caminho de downloads do app
 *
 * @returns {Promise<string>} Caminho do diretório
 */
export async function getDownloadPath() {
  if (!useLocalYtDlp) {
    return null;
  }

  try {
    return await YtDlpBridge.getDownloadPath();
  } catch (error) {
    console.error('[MediaService] Erro ao obter caminho:', error.message);
    return null;
  }
}

/**
 * Escuta eventos de download
 *
 * @param {string} eventType - Tipo de evento
 * @param {function} callback - Callback para o evento
 * @returns {function} Função para cancelar a escuta
 */
export function onDownloadEvent(eventType, callback) {
  if (!useLocalYtDlp) {
    return () => {};
  }
  return YtDlpBridge.onDownloadEvent(eventType, callback);
}

/**
 * Escuta progresso de downloads
 */
export function onDownloadProgress(callback) {
  return onDownloadEvent('downloadProgress', callback);
}

/**
 * Escuta conclusão de downloads
 */
export function onDownloadComplete(callback) {
  return onDownloadEvent('downloadComplete', callback);
}

/**
 * Escuta erros de downloads
 */
export function onDownloadError(callback) {
  return onDownloadEvent('downloadError', callback);
}

/**
 * Pausa a reprodução atual
 */
export async function pauseAudio() {
  try {
    if (!currentSound) return { success: true };
    await currentSound.pauseAsync();
    playbackStatus.isPlaying = false;
    statusCallbacks.forEach(cb => cb(playbackStatus));
    return { success: true };
  } catch (error) {
    const diagnostic = createStreamDiagnostic(error, {
      stage: 'PLAYER_PLAY',
      source: 'EXOPLAYER_OKHTTP',
      mediaType: 'audio',
      streamDiagnostics: currentStreamDiagnostics,
      method: 'GET',
      range: null,
    });
    console.error('[MediaService] Erro ao pausar:', diagnostic.code);
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
}

/**
 * Continua a reprodução
 */
export async function resumeAudio(diagnosticOptions = {}) {
  try {
    if (!currentSound) {
      const diagnostic = createStreamDiagnostic(
        { code: 'PLAYER_RESUME_ERROR', message: 'Nenhum áudio carregado.', exceptionClass: 'NoSoundError' },
        { stage: 'PLAYER_RESUME', source: 'EXOPLAYER_OKHTTP', mediaType: 'audio', retryAttempt: diagnosticOptions.retryAttempt || 1 }
      );
      return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
    }
    lastStreamRequestType = 'resume';
    await currentSound.playAsync();
    playbackStatus.isPlaying = true;
    statusCallbacks.forEach(cb => cb(playbackStatus));
    return { success: true };
  } catch (error) {
    const statusCode = getStatusCode(error);
    const diagnostic = createStreamDiagnostic(error, {
      stage: 'PLAYER_RESUME',
      source: 'EXOPLAYER_OKHTTP',
      mediaType: 'audio',
      streamDiagnostics: currentStreamDiagnostics,
      method: 'GET',
      range: null,
      retryAttempt: diagnosticOptions.retryAttempt || 1,
      retryPerformed: diagnosticOptions.retryPerformed,
      cacheInvalidated: diagnosticOptions.cacheInvalidated,
    });
    logStreamHttpError(statusCode, 'resume');
    console.error('[MediaService] Erro ao retomar:', diagnostic.code);
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
}

/**
 * Descarrega o som atual sem invalidar uma reprodução em andamento.
 * Usado internamente por playAudio (que já incrementou a geração).
 */
async function unloadCurrentSound() {
  try {
    // O arquivo deixa de estar em reprodução: libera a proteção da limpeza.
    if (activeAudioFilePath) {
      cacheReleaseInUse({ filePath: activeAudioFilePath }).catch(() => {});
      activeAudioFilePath = null;
    }
    if (currentSound) {
      await currentSound.stopAsync();
      await currentSound.unloadAsync();
      currentSound = null;
    }
    currentTrack = null;
    currentMediaType = 'audio';
    playbackStatus = {
      ...playbackStatus,
      isLoaded: false,
      isPlaying: false,
      position: 0,
      didJustFinish: false,
      error: null,
      diagnostic: null,
    };
    statusCallbacks.forEach(cb => cb(playbackStatus));
  } catch (error) {
    console.error('[MediaService] Erro ao descarregar áudio:', error);
  }
}

/**
 * Para a reprodução atual e descarrega.
 * Incrementa a geração para cancelar qualquer playAudio em andamento.
 */
export async function stopAudio() {
  playGeneration += 1;
  await unloadCurrentSound();
}

/**
 * Busca para uma posição específica (em milissegundos)
 */
export async function seekTo(positionMs) {
  try {
    if (!currentSound) {
      const diagnostic = createStreamDiagnostic(
        { code: 'PLAYER_SEEK_ERROR', message: 'Nenhum áudio carregado.', exceptionClass: 'NoSoundError' },
        { stage: 'PLAYER_SEEK', source: 'EXOPLAYER_OKHTTP', mediaType: 'audio' }
      );
      return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
    }
    lastStreamRequestType = 'seek';
    await currentSound.setPositionAsync(positionMs);
    playbackStatus.position = positionMs;
    statusCallbacks.forEach(cb => cb(playbackStatus));
    return { success: true };
  } catch (error) {
    const statusCode = getStatusCode(error);
    const diagnostic = createStreamDiagnostic(error, {
      stage: 'PLAYER_SEEK',
      source: 'EXOPLAYER_OKHTTP',
      mediaType: 'audio',
      streamDiagnostics: currentStreamDiagnostics,
      method: 'GET',
      range: null,
    });
    logStreamHttpError(statusCode, 'seek');
    console.error('[MediaService] Erro ao buscar posição:', diagnostic.code);
    return { success: false, code: diagnostic.code, error: diagnostic.message, diagnostic };
  }
}

/**
 * Define o volume (0.0 a 1.0)
 */
export async function setVolume(volume) {
  try {
    if (currentSound) {
      const clampedVolume = Math.max(0, Math.min(1, volume));
      await currentSound.setVolumeAsync(clampedVolume);
      playbackStatus.volume = clampedVolume;
      statusCallbacks.forEach(cb => cb(playbackStatus));
    }
  } catch (error) {
    console.error('❌ Erro ao definir volume:', error);
  }
}

/**
 * Ativa/desativa mute
 */
export async function toggleMute() {
  try {
    if (currentSound) {
      const newMuted = !playbackStatus.isMuted;
      await currentSound.setIsMutedAsync(newMuted);
      playbackStatus.isMuted = newMuted;
      statusCallbacks.forEach(cb => cb(playbackStatus));
    }
  } catch (error) {
    console.error('[MediaService] Erro ao toggle mute:', error);
  }
}

/**
 * Define a velocidade de reprodução
 */
export async function setPlaybackRate(rate) {
  try {
    if (currentSound) {
      await currentSound.setRateAsync(rate, playbackStatus.shouldCorrectPitch);
      playbackStatus.rate = rate;
      statusCallbacks.forEach(cb => cb(playbackStatus));
    }
  } catch (error) {
    console.error('[MediaService] Erro ao definir velocidade:', error);
  }
}

/**
 * Registra um callback para mudanças de status
 */
export function onPlaybackStatusChange(callback) {
  statusCallbacks.push(callback);

  // Retorna função para cancelar
  return () => {
    statusCallbacks = statusCallbacks.filter(cb => cb !== callback);
  };
}

/**
 * Obtém o status atual da reprodução
 */
/** Retorna o caminho do arquivo de áudio atualmente carregado (ou null). */
export function getActiveMediaFilePath() {
  return activeAudioFilePath || null;
}

export function getPlaybackStatus() {
  return { ...playbackStatus };
}

/**
 * Obtém a instância atual do som
 */
export function getCurrentSound() {
  return currentSound;
}

/**
 * Obtém a música atualmente em reprodução (áudio)
 */
export function getCurrentTrack() {
  return currentTrack;
}

/**
 * Obtém o tipo de mídia atualmente em reprodução
 */
export function getCurrentMediaType() {
  return currentMediaType;
}

export function getCurrentStreamDiagnostics() {
  return currentStreamDiagnostics ? { ...currentStreamDiagnostics } : null;
}

export default {
  isLocalYtDlpAvailable,
  getLastMediaTypePreference,
  saveMediaTypePreference,
  setupAudioMode,
  getStreamUrl,
  invalidateStreamCache,
  clearStreamCache,
  getVideoFile,
  getAudioFile,
  playAudio,
  startDownload,
  cancelDownload,
  getDownloadProgress,
  getDownloadPath,
  onDownloadEvent,
  onDownloadProgress,
  onDownloadComplete,
  onDownloadError,
  pauseAudio,
  resumeAudio,
  stopAudio,
  seekTo,
  setVolume,
  toggleMute,
  setPlaybackRate,
  onPlaybackStatusChange,
  getPlaybackStatus,
  getActiveMediaFilePath,
  getCurrentSound,
  getCurrentTrack,
  getCurrentMediaType,
  getCurrentStreamDiagnostics,
};
