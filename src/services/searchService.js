/**
 * SearchService - LomaTunes Mobile
 * 
 * Serviço de busca musical com suporte a:
 * 1. yt-dlp local via módulo nativo Android (preferido)
 * 2. Servidor remoto como fallback
 * 
 * Fluxo de busca:
 * 1. Tenta busca local via yt-dlp (offline/Android)
 * 2. Se falhar, usa servidor remoto (online)
 * 3. Cache em memória para otimizar performance
 */

import * as YtDlpBridge from '../native/YtDlpBridge';

// URL base do servidor backend (busca/health).
const SERVER_URL = process.env.EXPO_PUBLIC_API_URL || 'https://lavalink-do-bot-discord-crbo.onrender.com';
const YTDLP_SERVER_URL = process.env.EXPO_PUBLIC_YTDLP_API_URL || 'https://servidor-ytdpl-do-lomatunes.onrender.com';

// Cache simples em memória (TTL: 10 minutos)
const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

// Flag para usar modo local
const useLocalYtDlp = YtDlpBridge.isAvailable();

/**
 * Verifica se o yt-dlp local está disponível
 */
export function isLocalYtDlpAvailable() {
  return useLocalYtDlp;
}

/**
 * Verifica se o servidor remoto está online
 */
export async function checkServerHealth() {
  try {
    const response = await fetch(`${SERVER_URL}/api/health`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      throw new Error(`Servidor retornou status ${response.status}`);
    }

    const data = await response.json();
    return {
      online: true,
      status: data.status,
      ytdlpServer: data.ytdlp_server || 'NÃO CONFIGURADO',
    };
  } catch (error) {
    console.error('Erro ao verificar saúde do servidor:', error.message);
    return {
      online: false,
      status: 'OFFLINE',
      ytdlpServer: 'NÃO CONFIGURADO',
    };
  }
}

/**
 * Busca músicas usando yt-dlp local
 * 
 * @param {string} query - Termo de busca
 * @param {number} maxResults - Máximo de resultados
 * @returns {Promise<object>} Resultado da busca
 */
async function searchLocal(query, maxResults) {
  try {
    console.log('🔍 Busca local via yt-dlp:', query);
    const result = await YtDlpBridge.search(query, maxResults);
    
    if (result.success && result.tracks && result.tracks.length > 0) {
      return {
        tracks: result.tracks,
        count: result.count,
        query: result.query,
        source: 'local-ytdlp',
      };
    }
    
    return null;
  } catch (error) {
    console.error('❌ Erro na busca local:', error.message);
    return null;
  }
}

/**
 * Busca músicas usando servidor remoto (fallback)
 * 
 * @param {string} query - Termo de busca
 * @param {number} maxResults - Máximo de resultados
 * @returns {Promise<object>} Resultado da busca
 */
async function searchRemote(query, maxResults) {
  try {
    console.log('🌐 Busca remota via servidor:', query);
    
    const response = await fetch(
      `${SERVER_URL}/api/search?q=${encodeURIComponent(query)}`,
      {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
      }
    );

    if (!response.ok) {
      throw new Error(`Erro na busca: ${response.status}`);
    }

    const data = await response.json();

    // Normalizar resultados
    const tracks = (data.tracks || []).slice(0, maxResults).map((track) => ({
      id: track.encoded || track.id,
      title: track.title || 'Sem título',
      artist: track.author || track.uploader || 'Desconhecido',
      duration: track.duration || 0,
      uri: track.uri || `https://www.youtube.com/watch?v=${track.encoded || track.id}`,
      artworkUrl: track.artworkUrl || track.thumbnail || null,
      sourceName: track.sourceName || 'youtube',
    }));

    return {
      tracks,
      count: tracks.length,
      query,
      source: data.source || 'remote-server',
    };
  } catch (error) {
    console.error('❌ Erro na busca remota:', error.message);
    return null;
  }
}

/**
 * Busca músicas no YouTube
 * 
 * Estratégia:
 * 1. Verifica cache
 * 2. Tenta busca local (se disponível)
 * 3. Usa servidor remoto como fallback
 * 
 * @param {string} query - Termo de busca
 * @param {object} options - Opções adicionais
 * @param {number} options.maxResults - Máximo de resultados (padrão: 15)
 * @param {boolean} options.useCache - Usar cache (padrão: true)
 * @param {boolean} options.forceLocal - Forçar busca local (padrão: false)
 *   forceLocal=true: Tenta busca local, retorna erro se falhar
 *   forceLocal=false (padrão): Tenta local primeiro, fallback para remoto
 * @returns {Promise<object>} Resultado da busca
 */
export async function searchTracks(query, options = {}) {
  const { maxResults = 15, useCache = true, forceLocal = false } = options;

  if (!query || query.trim().length === 0) {
    return { tracks: [], count: 0, query: '', error: 'Query vazia' };
  }

  const trimmedQuery = query.trim();

  // Verificar cache
  if (useCache) {
    const cacheKey = `search:${trimmedQuery.toLowerCase()}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      console.log('📦 Usando cache para:', trimmedQuery);
      return cached.data;
    }
  }

  console.log('🔍 Buscando:', trimmedQuery);

  let result = null;

  // Estratégia de busca: local primeiro, depois remoto
  if (isLocalYtDlpAvailable() && !forceLocal) {
    // Tentar busca local
    result = await searchLocal(trimmedQuery, maxResults);
    
    if (!result) {
      // Fallback para busca remota
      console.log('⚠️ Busca local falhou, tentando remota...');
      result = await searchRemote(trimmedQuery, maxResults);
    }
  } else if (forceLocal) {
    // Forçar busca local
    result = await searchLocal(trimmedQuery, maxResults);
    
    if (!result) {
      return {
        tracks: [],
        count: 0,
        query: trimmedQuery,
        error: 'Busca local falhou',
        source: 'local-ytdlp',
      };
    }
  } else {
    // Apenas busca remota
    result = await searchRemote(trimmedQuery, maxResults);
  }

  // Se não obteve resultado
  if (!result) {
    return {
      tracks: [],
      count: 0,
      query: trimmedQuery,
      error: 'Falha na busca',
    };
  }

  // Salvar no cache
  if (useCache && result.tracks && result.tracks.length > 0) {
    const cacheKey = `search:${trimmedQuery.toLowerCase()}`;
    cache.set(cacheKey, { data: result, timestamp: Date.now() });

    // Limpar cache expirado
    setTimeout(() => {
      const item = cache.get(cacheKey);
      if (item && Date.now() - item.timestamp >= CACHE_TTL) {
        cache.delete(cacheKey);
      }
    }, CACHE_TTL);
  }

  return result;
}

/**
 * Obtém informações detalhadas de um vídeo
 * 
 * @param {string} url - URL do vídeo
 * @returns {Promise<object>} Informações do vídeo
 */
export async function getVideoInfo(url) {
  if (!url) {
    return { success: false, error: 'URL não fornecida' };
  }

  // Tentar local primeiro
  if (isLocalYtDlpAvailable()) {
    try {
      const result = await YtDlpBridge.extractInfo(url);
      if (result.success) {
        return { success: true, info: result.info, source: 'local-ytdlp' };
      }
    } catch (error) {
      console.warn('⚠️ Erro na extração local:', error.message);
    }
  }

  // Fallback de informações usa o mesmo endpoint POST funcional do yt-dlp,
  // nunca o proxy /api/stream que responde 500.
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
    return { success: true, info: data, source: 'remote-ytdlp-server' };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Limpa o cache de busca
 */
export function clearSearchCache() {
  cache.clear();
  console.log('🗑️ Cache de busca limpo');
}

/**
 * Retorna estatísticas do cache
 */
export function getCacheStats() {
  return {
    size: cache.size,
    keys: Array.from(cache.keys()),
  };
}

export default {
  isLocalYtDlpAvailable,
  checkServerHealth,
  searchTracks,
  getVideoInfo,
  clearSearchCache,
  getCacheStats,
};
