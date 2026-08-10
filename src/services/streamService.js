/**
 * StreamService - LomaTunes Mobile
 * 
 * Serviço de streaming com suporte a:
 * 1. yt-dlp local via módulo nativo Android (preferido)
 * 2. Servidor remoto como fallback
 * 
 * Funcionalidades:
 * - Obter URLs de stream para reprodução
 * - Suporte a diferentes qualidades
 * - Cache de URLs de stream
 */

import { NativeModules, NativeEventEmitter, Platform } from 'react-native';
import * as YtDlpBridge from '../native/YtDlpBridge';

const { StreamModule } = NativeModules;
const eventEmitter = StreamModule ? new NativeEventEmitter(StreamModule) : null;

// Verificar se o módulo nativo está disponível
const isNativeAvailable = Platform.OS === 'android' && StreamModule;

// URL base do serviço dedicado de yt-dlp (POST /stream). O gateway antigo
// (/api/stream) responde 500 e não é mais usado por nenhum fluxo do app.
const YTDLP_SERVER_URL = process.env.EXPO_PUBLIC_YTDLP_API_URL || 'https://servidor-ytdpl-do-lomatunes.onrender.com';

// Cache de URLs de stream (TTL: 5 minutos)
const streamCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

/**
 * Verifica se o streaming local está disponível
 * @returns {boolean} True se o módulo nativo está disponível
 */
export function isLocalStreamAvailable() {
  return isNativeAvailable;
}

/**
 * Obtém URL de stream de áudio
 * 
 * Estratégia:
 * 1. Verifica cache
 * 2. Tenta obter stream local via yt-dlp
 * 3. Usa servidor remoto como fallback
 * 
 * @param {string} url - URL do vídeo
 * @param {object} options - Opções adicionais
 * @param {string} options.quality - Qualidade: 'low', 'medium', 'high', 'best' (padrão: 'high')
 * @param {boolean} options.useCache - Usar cache (padrão: true)
 * @returns {Promise<object>} URL do stream
 */
export async function getAudioStream(url, options = {}) {
  const { quality = 'high', useCache = true } = options;

  if (!url) {
    return { success: false, error: 'URL não fornecida' };
  }

  // Verificar cache
  const cacheKey = `audio:${url}:${quality}`;
  if (useCache) {
    const cached = streamCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      console.log('📦 Usando cache de stream para:', url);
      return cached.data;
    }
  }

  console.log('🎧 Obtendo stream de áudio:', quality, '→', url);

  // Tentar stream local primeiro
  if (isNativeAvailable) {
    try {
      const result = await StreamModule.getAudioStream(url, quality);
      
      if (result && result.success && result.url) {
        console.log('✅ Stream de áudio obtido (local)');
        const streamData = {
          success: true,
          url: result.url,
          title: result.title || '',
          duration: result.duration || 0,
          format: result.format || '',
          ext: result.ext || 'mp3',
          abr: result.abr || 0,
          source: 'local-ytdlp',
        };
        
        // Salvar no cache
        if (useCache) {
          streamCache.set(cacheKey, { data: streamData, timestamp: Date.now() });
        }
        
        return streamData;
      }
    } catch (error) {
      console.warn('⚠️ Erro no stream local:', error.message);
    }
  }

  // Fallback para o endpoint POST funcional do serviço yt-dlp.
  try {
    const response = await fetch(`${YTDLP_SERVER_URL}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ url, type: 'audio', quality }),
    });

    const responseText = await response.text();
    let data;
    try { data = JSON.parse(responseText); } catch (_) { data = null; }
    if (!response.ok) throw new Error(`Erro ao obter stream: ${response.status}${data?.error ? `: ${data.error}` : ''}`);

    if (!data.url) {
      throw new Error('Servidor não retornou URL de stream');
    }

    console.log('✅ Stream de áudio obtido (remoto)');
    const streamData = {
      success: true,
      url: data.url,
      title: data.title || '',
      duration: data.duration || 0,
      source: 'remote-server',
    };

    // Salvar no cache
    if (useCache) {
      streamCache.set(cacheKey, { data: streamData, timestamp: Date.now() });
    }

    return streamData;
  } catch (error) {
    console.error('❌ Erro ao obter stream de áudio:', error.message);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Obtém URL de stream de vídeo
 * 
 * @param {string} url - URL do vídeo
 * @param {object} options - Opções adicionais
 * @param {string} options.quality - Qualidade: '360p', '480p', '720p', '1080p', 'best' (padrão: '720p')
 * @param {boolean} options.useCache - Usar cache (padrão: true)
 * @returns {Promise<object>} URL do stream
 */
export async function getVideoStream(url, options = {}) {
  const { quality = '720p', useCache = true } = options;

  if (!url) {
    return { success: false, error: 'URL não fornecida' };
  }

  // Verificar cache
  const cacheKey = `video:${url}:${quality}`;
  if (useCache) {
    const cached = streamCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      console.log('📦 Usando cache de stream para:', url);
      return cached.data;
    }
  }

  console.log('🎬 Obtendo stream de vídeo:', quality, '→', url);

  // Tentar stream local primeiro
  if (isNativeAvailable) {
    try {
      const result = await StreamModule.getVideoStream(url, quality);
      
      if (result && result.success && result.url) {
        console.log('✅ Stream de vídeo obtido (local)');
        const streamData = {
          success: true,
          url: result.url,
          title: result.title || '',
          duration: result.duration || 0,
          format: result.format || '',
          ext: result.ext || 'mp4',
          height: result.height || 0,
          width: result.width || 0,
          vcodec: result.vcodec || '',
          fps: result.fps || 0,
          source: 'local-ytdlp',
        };
        
        // Salvar no cache
        if (useCache) {
          streamCache.set(cacheKey, { data: streamData, timestamp: Date.now() });
        }
        
        return streamData;
      }
    } catch (error) {
      console.warn('⚠️ Erro no stream local:', error.message);
    }
  }

  // Fallback para o endpoint POST funcional do serviço yt-dlp.
  try {
    const response = await fetch(`${YTDLP_SERVER_URL}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ url, type: 'video', quality }),
    });

    const responseText = await response.text();
    let data;
    try { data = JSON.parse(responseText); } catch (_) { data = null; }
    if (!response.ok) throw new Error(`Erro ao obter stream: ${response.status}${data?.error ? `: ${data.error}` : ''}`);

    if (!data.url) {
      throw new Error('Servidor não retornou URL de stream');
    }

    console.log('✅ Stream de vídeo obtido (remoto)');
    const streamData = {
      success: true,
      url: data.url,
      title: data.title || '',
      duration: data.duration || 0,
      source: 'remote-server',
    };

    // Salvar no cache
    if (useCache) {
      streamCache.set(cacheKey, { data: streamData, timestamp: Date.now() });
    }

    return streamData;
  } catch (error) {
    console.error('❌ Erro ao obter stream de vídeo:', error.message);
    return {
      success: false,
      error: error.message,
    };
  }
}

/**
 * Obtém informações sobre formatos de stream disponíveis
 * 
 * @param {string} url - URL do vídeo
 * @returns {Promise<object>} Informações dos formatos
 */
export async function getStreamInfo(url) {
  if (!url) {
    return { success: false, error: 'URL não fornecida' };
  }

  console.log('ℹ️ Obtendo informações de stream:', url);

  // Tentar local primeiro
  if (isNativeAvailable) {
    try {
      const result = await StreamModule.getStreamInfo(url);
      
      if (result && result.success) {
        console.log('✅ Informações de stream obtidas (local)');
        return {
          success: true,
          title: result.title || '',
          duration: result.duration || 0,
          thumbnail: result.thumbnail || '',
          audioFormats: result.audio_formats || [],
          videoFormats: result.video_formats || [],
          audioCount: result.audio_count || 0,
          videoCount: result.video_count || 0,
          source: 'local-ytdlp',
        };
      }
    } catch (error) {
      console.warn('⚠️ Erro ao obter info local:', error.message);
    }
  }

  // O gateway /api/stream retorna 500. Obter uma URL válida pelo endpoint
  // POST /stream; informações detalhadas ficam limitadas ao que o endpoint
  // realmente fornece, em vez de mascarar o erro.
  try {
    const response = await fetch(`${YTDLP_SERVER_URL}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ url, type: 'audio', quality: 'high' }),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = null; }
    if (!response.ok) throw new Error(`Erro: ${response.status}${data?.error ? `: ${data.error}` : ''}`);
    if (!data?.url) throw new Error('Servidor não retornou URL de stream');
    return {
      success: true,
      title: data.title || '',
      duration: data.duration || 0,
      thumbnail: data.thumbnail || '',
      audioFormats: [{ url: data.url, ext: data.ext || 'mp3', format: data.format || '' }],
      videoFormats: [],
      source: 'remote-ytdlp-server',
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Limpa o cache de streams
 */
export function clearStreamCache() {
  streamCache.clear();
  console.log('🗑️ Cache de stream limpo');
}

/**
 * Retorna estatísticas do cache
 */
export function getCacheStats() {
  return {
    size: streamCache.size,
    keys: Array.from(streamCache.keys()),
  };
}

export default {
  isLocalStreamAvailable,
  getAudioStream,
  getVideoStream,
  getStreamInfo,
  clearStreamCache,
  getCacheStats,
};
