/**
 * YtDlpBridge.js - Ponte JavaScript para módulos nativos yt-dlp Android
 * 
 * Este módulo fornece uma API JavaScript amigável para se comunicar
 * com os módulos nativos Android que executam yt-dlp via Chaquopy.
 * 
 * API Interna:
 * - search(query, maxResults): Busca músicas
 * - getVideoInfo(url): Extrai informações de um vídeo
 * - getAudioStream(url, quality): Obtém URL de stream de áudio
 * - getVideoStream(url, quality): Obtém URL de stream de vídeo
 * - downloadAudio(url, options): Baixa áudio
 * - downloadVideo(url, options): Baixa vídeo
 * - cancelDownload(id): Cancela um download
 * - getProgress(id): Retorna progresso
 * - getDownloadPath(): Retorna caminho de downloads
 * 
 * IMPORTANTE: Este módulo só funciona em Android com Expo Prebuild.
 * Para uso no Expo Go, use as versões remotas dos serviços.
 */

import { NativeModules, NativeEventEmitter, Platform } from 'react-native';

const { 
  YtDlpModule, 
  SearchModule, 
  StreamModule, 
  DownloadModule,
  PythonBridge 
} = NativeModules;

// Criar event emitters para cada módulo apenas se disponíveis
const searchEmitter = SearchModule ? new NativeEventEmitter(SearchModule) : null;
const streamEmitter = StreamModule ? new NativeEventEmitter(StreamModule) : null;
const downloadEmitter = DownloadModule ? new NativeEventEmitter(DownloadModule) : null;

// Verificar se os módulos nativos estão disponíveis
const isNativeAvailable = Platform.OS === 'android' && SearchModule && StreamModule && DownloadModule;

/**
 * Verifica se o módulo nativo está disponível
 * @returns {boolean} True se os módulos nativos estão disponíveis
 */
export function isAvailable() {
  return isNativeAvailable;
}

/**
 * Verifica status do Python/Chaquopy
 * @returns {Promise<object>} Status do Python
 */
export async function getPythonStatus() {
  if (!PythonBridge) {
    return { initialized: false, version: 'N/A' };
  }

  try {
    return await PythonBridge.isInitialized();
  } catch (error) {
    return { initialized: false, version: 'N/A', error: error.message };
  }
}

// ==================== SEARCH API ====================

/**
 * Busca músicas no YouTube usando yt-dlp local
 * 
 * @param {string} query - Termo de busca
 * @param {number} maxResults - Máximo de resultados (padrão: 15)
 * @returns {Promise<object>} Resultado da busca
 */
export async function search(query, maxResults = 15) {
  if (!isNativeAvailable) {
    throw new Error('Módulos yt-dlp nativos não disponíveis. Use Expo Prebuild.');
  }

  try {
    console.log('🔍 Buscando localmente:', query);
    const result = await SearchModule.search(query, maxResults);
    
    return {
      success: true,
      tracks: result.results || [],
      count: result.count || 0,
      query: result.query || query,
      source: 'local-ytdlp',
    };
  } catch (error) {
    console.error('❌ Erro na busca local:', error.message);
    return {
      success: false,
      tracks: [],
      count: 0,
      query,
      error: error.message,
    };
  }
}

/**
 * Extrai informações detalhadas de um vídeo
 * 
 * @param {string} url - URL do vídeo
 * @returns {Promise<object>} Informações do vídeo
 */
export async function getVideoInfo(url) {
  if (!isNativeAvailable) {
    throw new Error('Módulos yt-dlp nativos não disponíveis.');
  }

  try {
    console.log('ℹ️ Extraindo informações:', url);
    const info = await SearchModule.extractInfo(url);
    return { success: true, info };
  } catch (error) {
    console.error('❌ Erro ao extrair info:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Lista formatos de áudio disponíveis
 * 
 * @param {string} url - URL do vídeo
 * @returns {Promise<object>} Lista de formatos
 */
export async function getAudioFormats(url) {
  if (!isNativeAvailable) {
    throw new Error('Módulos yt-dlp nativos não disponíveis.');
  }

  try {
    const result = await SearchModule.getAudioFormats(url);
    return {
      success: true,
      formats: result.formats || [],
      count: result.count || 0,
    };
  } catch (error) {
    console.error('❌ Erro ao obter formatos de áudio:', error.message);
    return { success: false, formats: [], error: error.message };
  }
}

/**
 * Lista formatos de vídeo disponíveis
 * 
 * @param {string} url - URL do vídeo
 * @returns {Promise<object>} Lista de formatos
 */
export async function getVideoFormats(url) {
  if (!isNativeAvailable) {
    throw new Error('Módulos yt-dlp nativos não disponíveis.');
  }

  try {
    const result = await SearchModule.getVideoFormats(url);
    return {
      success: true,
      formats: result.formats || [],
      count: result.count || 0,
    };
  } catch (error) {
    console.error('❌ Erro ao obter formatos de vídeo:', error.message);
    return { success: false, formats: [], error: error.message };
  }
}

/**
 * Obtém URL de stream direta
 * 
 * @param {string} url - URL do vídeo
 * @param {string} formatId - ID do formato (opcional)
 * @returns {Promise<object>} URL do stream
 */
export async function getStreamUrl(url, formatId = '') {
  if (!isNativeAvailable) {
    throw new Error('Módulos yt-dlp nativos não disponíveis.');
  }

  try {
    const result = await SearchModule.getStreamUrl(url, formatId);
    return {
      success: result.success,
      url: result.url || '',
    };
  } catch (error) {
    console.error('❌ Erro ao obter URL de stream:', error.message);
    return { success: false, error: error.message };
  }
}

// ==================== STREAM API ====================

/**
 * Obtém URL de stream de áudio
 * 
 * @param {string} url - URL do vídeo
 * @param {string} quality - Qualidade: 'low', 'medium', 'high', 'best' (padrão: 'high')
 * @returns {Promise<object>} URL do stream
 */
export async function getAudioStream(url, quality = 'high') {
  if (!isNativeAvailable) {
    throw new Error('Módulos de streaming nativos não disponíveis.');
  }

  try {
    console.log('🎧 Obtendo stream de áudio:', quality);
    const result = await StreamModule.getAudioStream(url, quality);
    return {
      success: result.success,
      url: result.url || '',
      title: result.title || '',
      duration: result.duration || 0,
      format: result.format || '',
      ext: result.ext || 'mp3',
      abr: result.abr || 0,
    };
  } catch (error) {
    console.error('❌ Erro ao obter stream de áudio:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Obtém URL de stream de vídeo
 * 
 * @param {string} url - URL do vídeo
 * @param {string} quality - Qualidade: '360p', '480p', '720p', '1080p', 'best' (padrão: '720p')
 * @returns {Promise<object>} URL do stream
 */
export async function getVideoStream(url, quality = '720p') {
  if (!isNativeAvailable) {
    throw new Error('Módulos de streaming nativos não disponíveis.');
  }

  try {
    console.log('🎬 Obtendo stream de vídeo:', quality);
    const result = await StreamModule.getVideoStream(url, quality);
    return {
      success: result.success,
      url: result.url || '',
      title: result.title || '',
      duration: result.duration || 0,
      format: result.format || '',
      ext: result.ext || 'mp4',
      height: result.height || 0,
      width: result.width || 0,
      vcodec: result.vcodec || '',
      fps: result.fps || 0,
    };
  } catch (error) {
    console.error('❌ Erro ao obter stream de vídeo:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Obtém informações sobre formatos de stream disponíveis
 * 
 * @param {string} url - URL do vídeo
 * @returns {Promise<object>} Informações dos formatos
 */
export async function getStreamInfo(url) {
  if (!isNativeAvailable) {
    throw new Error('Módulos de streaming nativos não disponíveis.');
  }

  try {
    const result = await StreamModule.getStreamInfo(url);
    return {
      success: result.success,
      title: result.title || '',
      duration: result.duration || 0,
      thumbnail: result.thumbnail || '',
      audioFormats: result.audio_formats || [],
      videoFormats: result.video_formats || [],
      audioCount: result.audio_count || 0,
      videoCount: result.video_count || 0,
    };
  } catch (error) {
    console.error('❌ Erro ao obter informações de stream:', error.message);
    return { success: false, error: error.message };
  }
}

// ==================== DOWNLOAD API ====================

/**
 * Baixa áudio de um vídeo
 * 
 * @param {string} url - URL do vídeo
 * @param {object} options - Opções adicionais
 * @param {string} options.formatId - ID do formato (opcional)
 * @param {string} options.filename - Nome do arquivo (opcional)
 * @returns {Promise<object>} ID do download
 */
export async function downloadAudio(url, options = {}) {
  if (!isNativeAvailable) {
    throw new Error('Módulos de download nativos não disponíveis.');
  }

  const { formatId = '' } = options;

  try {
    console.log('📥 Iniciando download de áudio:', url);
    const result = await DownloadModule.downloadAudio(url, formatId);
    return {
      success: true,
      downloadId: result.downloadId,
      outputPath: result.outputPath,
      status: result.status || 'starting',
    };
  } catch (error) {
    console.error('❌ Erro ao iniciar download de áudio:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Baixa vídeo
 * 
 * @param {string} url - URL do vídeo
 * @param {object} options - Opções adicionais
 * @param {string} options.formatId - ID do formato (opcional)
 * @param {string} options.filename - Nome do arquivo (opcional)
 * @returns {Promise<object>} ID do download
 */
export async function downloadVideo(url, options = {}) {
  if (!isNativeAvailable) {
    throw new Error('Módulos de download nativos não disponíveis.');
  }

  const { formatId = '' } = options;

  try {
    console.log('📥 Iniciando download de vídeo:', url);
    const result = await DownloadModule.downloadVideo(url, formatId);
    return {
      success: true,
      downloadId: result.downloadId,
      outputPath: result.outputPath,
      status: result.status || 'starting',
    };
  } catch (error) {
    console.error('❌ Erro ao iniciar download de vídeo:', error.message);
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
  if (!isNativeAvailable) {
    throw new Error('Módulos de download nativos não disponíveis.');
  }

  try {
    const result = await DownloadModule.cancelDownload(downloadId);
    console.log('⚠️ Download cancelado:', downloadId);
    return { success: true, cancelled: result.cancelled };
  } catch (error) {
    console.error('❌ Erro ao cancelar download:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Retorna o progresso de um download
 * 
 * @param {string} downloadId - ID do download
 * @returns {Promise<object>} Informações de progresso
 */
export async function getProgress(downloadId) {
  if (!isNativeAvailable) {
    throw new Error('Módulos de download nativos não disponíveis.');
  }

  try {
    const result = await DownloadModule.getProgress(downloadId);
    return {
      success: true,
      downloadId: result.downloadId,
      progress: result.progress || 0,
      status: result.status || 'unknown',
      filename: result.filename || '',
    };
  } catch (error) {
    console.error('❌ Erro ao obter progresso:', error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Retorna lista de downloads ativos
 * 
 * @returns {Promise<object>} Lista de downloads
 */
export async function getActiveDownloads() {
  if (!isNativeAvailable) {
    throw new Error('Módulos de download nativos não disponíveis.');
  }

  try {
    return await DownloadModule.getActiveDownloads();
  } catch (error) {
    return { success: false, error: error.message, downloads: [] };
  }
}

/**
 * Retorna o caminho de downloads do app
 * 
 * @returns {Promise<string>} Caminho do diretório de downloads
 */
export async function getDownloadPath() {
  if (!isNativeAvailable) {
    throw new Error('Módulos de download nativos não disponíveis.');
  }

  try {
    return await DownloadModule.getDownloadPath();
  } catch (error) {
    console.error('❌ Erro ao obter caminho:', error.message);
    throw error;
  }
}

// ==================== EVENT LISTENERS ====================

/**
 * Escuta eventos de download (progresso, conclusão, erro)
 * 
 * @param {string} eventType - Tipo: 'downloadProgress', 'downloadComplete', 'downloadError'
 * @param {function} callback - Callback para o evento
 * @returns {function} Função para cancelar a escuta
 */
export function onDownloadEvent(eventType, callback) {
  if (!isNativeAvailable) {
    return () => {};
  }
  const subscription = downloadEmitter.addListener(eventType, callback);
  return () => subscription.remove();
}

/**
 * Escuta progresso de downloads
 * 
 * @param {function} callback - Callback(progress: {downloadId, progress, status, filename})
 * @returns {function} Função para cancelar a escuta
 */
export function onProgress(callback) {
  return onDownloadEvent('downloadProgress', callback);
}

/**
 * Escuta conclusão de downloads
 * 
 * @param {function} callback - Callback(complete: {downloadId, filePath, status})
 * @returns {function} Função para cancelar a escuta
 */
export function onComplete(callback) {
  return onDownloadEvent('downloadComplete', callback);
}

/**
 * Escuta erros de downloads
 * 
 * @param {function} callback - Callback(error: {downloadId, error, status})
 * @returns {function} Função para cancelar a escuta
 */
export function onError(callback) {
  return onDownloadEvent('downloadError', callback);
}

// ==================== DEFAULT EXPORT ====================

export default {
  // Status
  isAvailable,
  getPythonStatus,
  
  // Search API
  search,
  getVideoInfo,
  getAudioFormats,
  getVideoFormats,
  getStreamUrl,
  
  // Stream API
  getAudioStream,
  getVideoStream,
  getStreamInfo,
  
  // Download API
  downloadAudio,
  downloadVideo,
  cancelDownload,
  getProgress,
  getActiveDownloads,
  getDownloadPath,
  
  // Events
  onDownloadEvent,
  onProgress,
  onComplete,
  onError,
};
