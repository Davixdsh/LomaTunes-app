/**
 * DownloadService - LomaTunes Mobile
 * 
 * Serviço de downloads com suporte a:
 * 1. yt-dlp local via módulo nativo Android (preferido)
 * 2. Downloads em segundo plano
 * 3. Progresso em tempo real
 * 
 * Funcionalidades:
 * - Download de áudio/vídeo
 * - Controle de progresso
 * - Cancelamento de downloads
 * - Gerenciamento de arquivos locais
 */

import * as YtDlpBridge from '../native/YtDlpBridge';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { resolveAudioSource } from './AudioSourceService'; // <- ADICIONE ESTA LINHA

// O bridge atual mantém a API de download por compatibilidade e informa quando
// o recurso não está disponível. O objetivo desta integração é streaming local.
const isNativeAvailable = YtDlpBridge.isAvailable();

// Storage key para downloads
const DOWNLOADS_STORAGE_KEY = '@lomatunes_downloads';

/**
 * Verifica se o download local está disponível
 * @returns {boolean} True se o módulo nativo está disponível
 */
export function isLocalDownloadAvailable() {
  return isNativeAvailable;
}

/**
 * Inicia download de áudio
 * 
 * @param {string} url - URL do vídeo
 * @param {object} options - Opções adicionais
 * @param {string} options.formatId - ID do formato específico (opcional)
 * @param {string} options.filename - Nome do arquivo (opcional)
 * @returns {Promise<object>} ID do download
 */
export async function downloadAudio(url, options = {}) {
  const { formatId = '', filename = '', trackMeta = null } = options;

  if (!isNativeAvailable) {
    return {
      success: false,
      code: 'DOWNLOAD_UNAVAILABLE',
      error: 'Download local ainda não está habilitado; streaming local está disponível.',
    };
  }

  if (!url) {
    return { success: false, error: 'URL não fornecida' };
  }

  try {
    // Intercepta e pega a URL da versão de estúdio antes de baixar
    const cleanAudioUrl = await resolveAudioSource(url, trackMeta);

    // Iniciando download de áudio com a URL limpa
    const result = await YtDlpBridge.downloadAudio(cleanAudioUrl, formatId);
    
    if (result && result.downloadId) {
      console.log('✅ Download iniciado:', result.downloadId);
      
      // Salvar informações do download
      await saveDownloadInfo({
        downloadId: result.downloadId,
        url: cleanAudioUrl, // Salva a URL real que está sendo baixada
        type: 'audio',
        formatId,
        filename: filename || result.downloadId,
        outputPath: result.outputPath,
        status: 'starting',
        progress: 0,
        createdAt: Date.now(),
      });
      
      return {
        success: true,
        downloadId: result.downloadId,
        outputPath: result.outputPath,
      };
    }
    
    return { success: false, error: 'Falha ao iniciar download' };
  } catch (error) {
    console.error('[DownloadService] Erro ao iniciar download de áudio:', error.message);
    return { success: false, error: error.message };
  }
}


/**
 * Inicia download de vídeo
 * 
 * @param {string} url - URL do vídeo
 * @param {object} options - Opções adicionais
 * @param {string} options.formatId - ID do formato específico (opcional)
 * @param {string} options.filename - Nome do arquivo (opcional)
 * @returns {Promise<object>} ID do download
 */
export async function downloadVideo(url, options = {}) {
  const { formatId = '', filename = '' } = options;

  if (!isNativeAvailable) {
    return {
      success: false,
      code: 'DOWNLOAD_UNAVAILABLE',
      error: 'Download local ainda não está habilitado; streaming local está disponível.',
    };
  }

  if (!url) {
    return { success: false, error: 'URL não fornecida' };
  }

  try {
    // Iniciando download de vídeo
    const result = await YtDlpBridge.downloadVideo(url, formatId);
    
    if (result && result.downloadId) {
      console.log('✅ Download iniciado:', result.downloadId);
      
      // Salvar informações do download
      await saveDownloadInfo({
        downloadId: result.downloadId,
        url,
        type: 'video',
        formatId,
        filename: filename || result.downloadId,
        outputPath: result.outputPath,
        status: 'starting',
        progress: 0,
        createdAt: Date.now(),
      });
      
      return {
        success: true,
        downloadId: result.downloadId,
        outputPath: result.outputPath,
      };
    }
    
    return { success: false, error: 'Falha ao iniciar download' };
  } catch (error) {
    console.error('[DownloadService] Erro ao iniciar download de vídeo:', error.message);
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
    return { success: false, error: 'Módulo local não disponível' };
  }

  try {
    const result = await YtDlpBridge.cancelDownload(downloadId);
    // Download cancelado
    
    // Atualizar informações do download
    await updateDownloadInfo(downloadId, { status: 'cancelled' });
    
    return { success: true, cancelled: result.cancelled };
  } catch (error) {
    console.error('[DownloadService] Erro ao cancelar download:', error.message);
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
  if (!isNativeAvailable) {
    return { success: false, error: 'Módulo local não disponível' };
  }

  try {
    return await YtDlpBridge.getProgress(downloadId);
  } catch (error) {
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
    return { success: false, error: 'Módulo local não disponível', downloads: [] };
  }

  try {
    return await YtDlpBridge.getActiveDownloads();
  } catch (error) {
    return { success: false, error: error.message, downloads: [] };
  }
}

/**
 * Retorna o caminho de downloads do app
 * 
 * @returns {Promise<string>} Caminho do diretório
 */
export async function getDownloadPath() {
  if (!isNativeAvailable) {
    return null;
  }

  try {
    return await YtDlpBridge.getDownloadPath();
  } catch (error) {
    console.error('[DownloadService] Erro ao obter caminho:', error.message);
    return null;
  }
}

/**
 * Salva informações de um download no AsyncStorage
 */
async function saveDownloadInfo(downloadInfo) {
  try {
    const downloads = await getStoredDownloads();
    downloads[downloadInfo.downloadId] = downloadInfo;
    await AsyncStorage.setItem(DOWNLOADS_STORAGE_KEY, JSON.stringify(downloads));
  } catch (error) {
    console.error('[DownloadService] Erro ao salvar info do download:', error);
  }
}

/**
 * Atualiza informações de um download no AsyncStorage
 */
async function updateDownloadInfo(downloadId, updates) {
  try {
    const downloads = await getStoredDownloads();
    if (downloads[downloadId]) {
      downloads[downloadId] = { ...downloads[downloadId], ...updates };
      await AsyncStorage.setItem(DOWNLOADS_STORAGE_KEY, JSON.stringify(downloads));
    }
  } catch (error) {
    console.error('[DownloadService] Erro ao atualizar info do download:', error);
  }
}

/**
 * Retorna downloads armazenados
 */
async function getStoredDownloads() {
  try {
    const data = await AsyncStorage.getItem(DOWNLOADS_STORAGE_KEY);
    return data ? JSON.parse(data) : {};
  } catch (error) {
    console.error('[DownloadService] Erro ao ler downloads:', error);
    return {};
  }
}

/**
 * Retorna histórico de downloads
 * 
 * @returns {Promise<object>} Lista de downloads anteriores
 */
export async function getDownloadHistory() {
  try {
    const downloads = await getStoredDownloads();
    return {
      success: true,
      downloads: Object.values(downloads),
      count: Object.keys(downloads).length,
    };
  } catch (error) {
    return { success: false, error: error.message, downloads: [] };
  }
}

/**
 * Limpa histórico de downloads
 */
export async function clearDownloadHistory() {
  try {
    await AsyncStorage.removeItem(DOWNLOADS_STORAGE_KEY);
    // Histórico de downloads limpo
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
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
  if (!isNativeAvailable) {
    return () => {};
  }
  return YtDlpBridge.onDownloadEvent(eventType, callback);
}

/**
 * Escuta progresso de downloads
 * 
 * @param {function} callback - Callback(progress)
 * @returns {function} Função para cancelar a escuta
 */
export function onDownloadProgress(callback) {
  return onDownloadEvent('downloadProgress', async (progress) => {
    // Atualizar info local
    await updateDownloadInfo(progress.downloadId, {
      progress: progress.progress,
      status: progress.status,
      filename: progress.filename,
    });
    
    callback(progress);
  });
}

/**
 * Escuta conclusão de downloads
 * 
 * @param {function} callback - Callback(complete)
 * @returns {function} Função para cancelar a escuta
 */
export function onDownloadComplete(callback) {
  return onDownloadEvent('downloadComplete', async (complete) => {
    // Atualizar info local
    await updateDownloadInfo(complete.downloadId, {
      status: 'completed',
      progress: 100,
      filePath: complete.filePath,
      completedAt: Date.now(),
    });
    
    callback(complete);
  });
}

/**
 * Escuta erros de downloads
 * 
 * @param {function} callback - Callback(error)
 * @returns {function} Função para cancelar a escuta
 */
export function onDownloadError(callback) {
  return onDownloadEvent('downloadError', async (error) => {
    // Atualizar info local
    await updateDownloadInfo(error.downloadId, {
      status: 'error',
      error: error.error,
    });
    
    callback(error);
  });
}

export default {
  isLocalDownloadAvailable,
  downloadAudio,
  downloadVideo,
  cancelDownload,
  getDownloadProgress,
  getActiveDownloads,
  getDownloadPath,
  getDownloadHistory,
  clearDownloadHistory,
  onDownloadEvent,
  onDownloadProgress,
  onDownloadComplete,
  onDownloadError,
};
