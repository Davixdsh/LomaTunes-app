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
import * as YtDlpBridge from '../native/YtDlpBridge';

// URL base do servidor backend (fallback)
const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REMOTE_REQUEST_TIMEOUT_MS = 30000;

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
      error.body = text.slice(0, 500);
      throw error;
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error(`Servidor de stream excedeu ${REMOTE_REQUEST_TIMEOUT_MS / 1000} segundos.`);
      timeoutError.code = 'TIMEOUT';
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

function logStreamDiagnostics(event, extra) {
  const entry = {
    ts: new Date().toISOString(),
    event,
    ...extra,
  };
  console.log(`[StreamDiagnostics] ${JSON.stringify(entry)}`);
}

function getStatusCode(error) {
  const match = String(error?.message || error || '').match(/\b(401|403|416|5\d{2})\b/);
  return match ? Number(match[1]) : null;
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
  return {
    domain: urlDomain(url),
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
    playerHeaderNames: getHeaderNames(normalizePlayerHeaders(sourceHeaders)),
    hasExpiry: hasExpiryParams(url),
    maskedUrl: maskUrl(url),
    fromCache: result?.fromCache ?? false,
    streamAgeSec: result?.streamAgeSec ?? 0,
  };
}

/**
 * Verifica se o yt-dlp local está disponível
 */
export function isLocalYtDlpAvailable() {
  return useLocalYtDlp;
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
  if (!item) return null;
  const now = Date.now();
  const ttlExpired = now - item.timestamp >= STREAM_CACHE_TTL_MS;
  const urlExpired = item.expiresAt && now + STREAM_EXPIRY_SAFETY_MS >= item.expiresAt;
  if (ttlExpired || urlExpired) {
    streamCache.delete(key);
    return null;
  }
  return item;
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
    return { success: false, code: 'INVALID_URL', error: 'URL da música inválida.' };
  }

  const quality = options.quality || (type === 'audio' ? 'high' : '1080p');
  const bypassCache = options.bypassCache === true;
  const cacheKey = `${type}:${mediaUrl}:${quality}`;

  if (!bypassCache) {
    const cachedEntry = getCachedStream(cacheKey);
    if (cachedEntry) {
      const cached = {
        ...cachedEntry.data,
        fromCache: true,
        streamAgeSec: Math.floor((Date.now() - cachedEntry.timestamp) / 1000),
      };
      logStreamDiagnostics('stream-cache-hit', {
        type,
        quality,
        ...describeStreamResult(cached.url, cached),
      });
      return cached;
    }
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
        return cacheStream(cacheKey, {
          success: true,
          url: result.url,
          // Não enviar User-Agent/Accept-Encoding do yt-dlp: o ExoPlayer
          // adiciona esses headers em todas as requisições que faz.
          headers: normalizePlayerHeaders(result.http_headers),
          format: result,
          source: 'local-ytdlp',
          fromCache: false,
          streamAgeSec: 0,
        });
      }
      localFailure = {
        code: result?.code || 'STREAM_ERROR',
        error: result?.error || 'O yt-dlp local não retornou uma URL de stream.',
      };
    } catch (error) {
      localFailure = { code: error.code || 'STREAM_ERROR', error: error.message };
      console.error('[MediaService] Extração local falhou:', localFailure.code, localFailure.error);
    }

    // Não iniciar uma segunda extração quando a solicitação foi substituída
    // por outra faixa; isso evita corrida entre músicas no player.
    if (localFailure?.code === 'CANCELLED') return { success: false, ...localFailure };
  }

  // Compatibilidade para Expo Go e fallback único quando o yt-dlp local falhar.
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

    return cacheStream(cacheKey, {
      success: true,
      url: streamUrl,
      urls: data.urls || [streamUrl],
      headers: normalizePlayerHeaders(data.headers || data.http_headers),
      source: 'remote-server',
      fallbackFrom: localFailure?.code || null,
      fromCache: false,
      streamAgeSec: 0,
    });
  } catch (error) {
    const remoteFailure = { code: error.code || 'REMOTE_STREAM_ERROR', error: error.message };
    console.error('[MediaService] Stream remoto falhou:', remoteFailure.code, remoteFailure.error);
    const detail = localFailure
      ? `Local (${localFailure.code}): ${localFailure.error}; remoto (${remoteFailure.code}): ${remoteFailure.error}`
      : `Remoto (${remoteFailure.code}): ${remoteFailure.error}`;
    return {
      success: false,
      code: remoteFailure.code === 'REMOTE_HTTP_ERROR' ? 'STREAM_PROVIDER_ERROR' : remoteFailure.code,
      error: detail,
      details: { local: localFailure, remote: remoteFailure },
    };
  }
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
export async function playAudio(track, onStatusChange = null, requestType = 'initial') {
  const generation = ++playGeneration;
  lastStreamRequestType = requestType;
  try {
    // Descarregar a reprodução atual sem invalidar esta geração.
    await unloadCurrentSound();

    // Configurar modo de áudio
    await setupAudioMode();

    // Obter URL de stream
    const streamResult = await getStreamUrl(track.uri, 'audio');

    // Uma nova faixa foi solicitada enquanto esta extraía o stream.
    if (generation !== playGeneration) {
      return { success: false, code: 'SUPERSEDED', error: 'Substituída por outra faixa.' };
    }

    if (!streamResult.success) {
      throw new Error(streamResult.error || 'Falha ao obter stream');
    }

    // Carregar e reproduzir áudio. Os headers são reaplicados em cada
    // requisição pelo ExoPlayer; os headers que ele gerencia foram removidos
    // acima para não gerar User-Agent/Accept-Encoding duplicados.
    const playerHeaders = normalizePlayerHeaders(streamResult.headers);
    currentStreamDiagnostics = describeStreamResult(streamResult.url, streamResult);
    logStreamDiagnostics('STREAM_PLAYER_REQUEST', {
      ...currentStreamDiagnostics,
      method: 'GET',
      requestType,
      // A nova fonte começa na posição zero; Range posterior é decidido pelo
      // DataSource nativo durante buffering/seek.
      hasRange: false,
      rangeLength: 0,
      playerHeaderNames: getHeaderNames(playerHeaders),
    });
    const source = {
      uri: streamResult.url,
      ...(playerHeaders ? { headers: playerHeaders } : {}),
    };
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

    // Reproduzindo áudio
    return { success: true, sound, source: streamResult.source };
  } catch (error) {
    const statusCode = getStatusCode(error);
    logStreamHttpError(statusCode, lastStreamRequestType, {
      hasRange: lastStreamRequestType === 'initial' || lastStreamRequestType === 'initial-retry' ? false : null,
    });
    console.error('[MediaService] Erro ao reproduzir áudio:', statusCode || 'unknown');
    return { success: false, code: statusCode ? `HTTP_${statusCode}` : 'STREAM_ERROR', error: error.message };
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
    if (currentSound) {
      await currentSound.pauseAsync();
      playbackStatus.isPlaying = false;
      statusCallbacks.forEach(cb => cb(playbackStatus));
      // Áudio pausado
    }
  } catch (error) {
    console.error('[MediaService] Erro ao pausar:', error);
  }
}

/**
 * Continua a reprodução
 */
export async function resumeAudio() {
  try {
    if (!currentSound) return { success: false, code: 'NO_SOUND', error: 'Nenhum áudio carregado.' };
    lastStreamRequestType = 'resume';
    await currentSound.playAsync();
    playbackStatus.isPlaying = true;
    statusCallbacks.forEach(cb => cb(playbackStatus));
    // Áudio retomado
    return { success: true };
  } catch (error) {
    const statusCode = getStatusCode(error);
    logStreamHttpError(statusCode, 'resume');
    console.error('[MediaService] Erro ao retomar:', statusCode || 'unknown');
    return { success: false, code: statusCode ? `HTTP_${statusCode}` : 'RESUME_ERROR', error: error.message || String(error) };
  }
}

/**
 * Descarrega o som atual sem invalidar uma reprodução em andamento.
 * Usado internamente por playAudio (que já incrementou a geração).
 */
async function unloadCurrentSound() {
  try {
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
    if (currentSound) {
      lastStreamRequestType = 'seek';
      await currentSound.setPositionAsync(positionMs);
      playbackStatus.position = positionMs;
      statusCallbacks.forEach(cb => cb(playbackStatus));
      // Buscando para posição
    }
  } catch (error) {
    const statusCode = getStatusCode(error);
    logStreamHttpError(statusCode, 'seek');
    console.error('[MediaService] Erro ao buscar posição:', statusCode || 'unknown');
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

export default {
  isLocalYtDlpAvailable,
  setupAudioMode,
  getStreamUrl,
  invalidateStreamCache,
  clearStreamCache,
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
  getCurrentSound,
  getCurrentTrack,
  getCurrentMediaType,
};
