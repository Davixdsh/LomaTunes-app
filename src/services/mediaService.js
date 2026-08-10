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

// The API gateway has the search route under /api but its stream proxy is
// currently broken (stream.body.pipe is not a function). The dedicated yt-dlp
// service exposes POST /stream and is the reliable fallback for this client.
const YTDLP_SERVER_URL = process.env.EXPO_PUBLIC_YTDLP_API_URL || 'https://servidor-ytdpl-do-lomatunes.onrender.com';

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
  // Obtendo stream

  // Tentar stream local primeiro
  if (useLocalYtDlp) {
    try {
      const localResult = type === 'audio'
        ? await YtDlpBridge.getAudioStream(mediaUrl, 'high')
        : await YtDlpBridge.getVideoStream(mediaUrl, '720p');

      if (localResult.success && localResult.url) {
        return {
          success: true,
          url: localResult.url,
          format: localResult.format,
          source: 'local-ytdlp',
        };
      }
    } catch (error) {
      // Erro no stream local, tentando remoto
    }
  }

  // Fallback remoto: POST /stream retorna JSON com a URL direta. Não usamos
  // mais o proxy /api/stream, que responde 500 por tentar pipe em um Web Stream.
  try {
    const streamResponse = await fetch(`${YTDLP_SERVER_URL}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ url: mediaUrl, type }),
    });

    const responseText = await streamResponse.text();
    let data;
    try {
      data = JSON.parse(responseText);
    } catch (_) {
      data = null;
    }

    if (!streamResponse.ok) {
      throw new Error(`Servidor de stream retornou HTTP ${streamResponse.status}${data?.error ? `: ${data.error}` : ''}`);
    }
    if (!data?.url || typeof data.url !== 'string') {
      throw new Error('Servidor de stream não retornou uma URL válida');
    }

    return {
      success: true,
      url: data.url,
      urls: data.urls || [data.url],
      source: 'remote-ytdlp-server',
      format: data.format,
      ext: data.ext,
    };
  } catch (error) {
    console.error('[MediaService] Erro ao obter stream:', error.message);
    return { success: false, error: error.message };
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
      { uri: streamResult.url },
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
