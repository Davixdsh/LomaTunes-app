/**
 * MediaService - LomaTunes Mobile
 * 
 * Serviço de mídia e streaming com suporte a:
 * 1. yt-dlp local via módulo nativo Android (preferido)
 * 2. Servidor remoto como fallback
 * 
 * Funcionalidades:
 * - Streaming de áudio/vídeo
 * - Downloads com progresso
 * - Gerenciamento de arquivo local
 * - Controles de reprodução
 */

import { Audio } from 'expo-av';
import * as YtDlpBridge from '../native/YtDlpBridge';

// URL base do servidor backend (fallback)
const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const REMOTE_REQUEST_TIMEOUT_MS = 30000;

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

// Estado global do player
let currentSound = null;
let playbackStatus = {
  isLoaded: false,
  isPlaying: false,
  position: 0,
  duration: 0,
  rate: 1.0,
  shouldCorrectPitch: true,
  volume: 1.0,
  isMuted: false,
};

// Callbacks de status
let statusCallbacks = [];

// Flag para usar modo local
const useLocalYtDlp = YtDlpBridge.isAvailable();

function normalizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, String(value)])
  );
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

/**
 * Obtém a URL de stream de uma música/video
 * 
 * Estratégia:
 * 1. Tenta obter stream local via yt-dlp
 * 2. Usa servidor remoto como fallback
 * 
 * @param {string} mediaUrl - URL original do YouTube
 * @param {string} type - Tipo: 'audio' ou 'video'
 * @returns {Promise<object>} URL do stream
 */
export async function getStreamUrl(mediaUrl, type = 'audio') {
  if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) {
    return { success: false, code: 'INVALID_URL', error: 'URL da música inválida.' };
  }

  let localFailure = null;
  if (useLocalYtDlp) {
    try {
      const result = type === 'audio'
        ? await YtDlpBridge.getAudioStream(mediaUrl, 'high')
        : await YtDlpBridge.getVideoStream(mediaUrl, '720p');

      if (result?.success && result.url) {
        return {
          success: true,
          url: result.url,
          headers: normalizeHeaders(result.http_headers),
          format: result,
          source: 'local-ytdlp',
        };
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
      `${SERVER_URL}/api/stream?url=${encodeURIComponent(mediaUrl)}&type=${encodeURIComponent(type)}`
    );
    const streamUrl = data.url || data.streamUrl;
    if (!streamUrl) {
      const error = new Error('Servidor não retornou URL de stream.');
      error.code = 'INVALID_STREAM_RESPONSE';
      throw error;
    }

    return {
      success: true,
      url: streamUrl,
      urls: data.urls || [streamUrl],
      headers: normalizeHeaders(data.headers || data.http_headers),
      source: 'remote-server',
      fallbackFrom: localFailure?.code || null,
    };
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
 * Reproduz uma música (áudio)
 * 
 * @param {object} track - Dados da música
 * @param {string} track.uri - URL do YouTube
 * @param {string} track.title - Título
 * @param {string} track.artist - Artista
 * @param {string} track.artworkUrl - URL da capa
 * @param {function} onStatusChange - Callback de mudança de status
 */
export async function playAudio(track, onStatusChange = null) {
  try {
    // Parar reprodução atual
    await stopAudio();

    // Configurar modo de áudio
    await setupAudioMode();

    // Obter URL de stream
    const streamResult = await getStreamUrl(track.uri, 'audio');
    
    if (!streamResult.success) {
      throw new Error(streamResult.error || 'Falha ao obter stream');
    }

    // Carregar e reproduzir áudio
    const { sound } = await Audio.Sound.createAsync(
      {
        uri: streamResult.url,
        ...(streamResult.headers ? { headers: normalizeHeaders(streamResult.headers) } : {}),
      },
      { 
        shouldPlay: true,
        rate: playbackStatus.rate,
        shouldCorrectPitch: playbackStatus.shouldCorrectPitch,
        volume: playbackStatus.volume,
      },
      (status) => {
        playbackStatus = {
          ...playbackStatus,
          isLoaded: status.isLoaded,
          isPlaying: status.isPlaying,
          position: status.positionMillis || 0,
          duration: status.durationMillis || 0,
          didJustFinish: status.didJustFinish,
        };

        // Notificar callbacks
        statusCallbacks.forEach(cb => cb(playbackStatus));

        // Chamar callback específico
        if (onStatusChange) {
          onStatusChange(playbackStatus);
        }

        // Auto-play próxima quando terminar
        if (status.didJustFinish) {
          // Reprodução finalizada
        }
      }
    );

    currentSound = sound;
    // Reproduzindo áudio
    
    return { success: true, sound, source: streamResult.source };
  } catch (error) {
    console.error('[MediaService] Erro ao reproduzir áudio:', error.message);
    return { success: false, error: error.message };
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
    if (currentSound) {
      await currentSound.playAsync();
      playbackStatus.isPlaying = true;
      statusCallbacks.forEach(cb => cb(playbackStatus));
      // Áudio retomado
    }
  } catch (error) {
    console.error('[MediaService] Erro ao retomar:', error);
  }
}

/**
 * Para a reprodução atual e descarrega
 */
export async function stopAudio() {
  try {
    if (currentSound) {
      await currentSound.stopAsync();
      await currentSound.unloadAsync();
      currentSound = null;
      playbackStatus = {
        ...playbackStatus,
        isLoaded: false,
        isPlaying: false,
        position: 0,
      };
      statusCallbacks.forEach(cb => cb(playbackStatus));
      // Áudio parado
    }
  } catch (error) {
    console.error('[MediaService] Erro ao parar:', error);
  }
}

/**
 * Busca para uma posição específica (em milissegundos)
 */
export async function seekTo(positionMs) {
  try {
    if (currentSound) {
      await currentSound.setPositionAsync(positionMs);
      playbackStatus.position = positionMs;
      statusCallbacks.forEach(cb => cb(playbackStatus));
      // Buscando para posição
    }
  } catch (error) {
    console.error('[MediaService] Erro ao buscar posição:', error);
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

export default {
  isLocalYtDlpAvailable,
  setupAudioMode,
  getStreamUrl,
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
};
