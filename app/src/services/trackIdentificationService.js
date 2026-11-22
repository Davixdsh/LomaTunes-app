/**
 * TrackIdentificationService - LomaTunes Mobile
 *
 * Identificação centralizada da música: UMA única consulta define artista +
 * título, e o resultado é compartilhado entre áudio, vídeo, letras,
 * pré-carregamento e Player.
 *
 * Fluxo:
 *  1. Player/prefetch chama identify(track).
 *  2. Serviço faz parse local imediato (palpite rápido para a UI).
 *  3. Em background, consulta MusicBrainz para confirmar.
 *  4. Resultado confirmado → armazenado em cache (memória + AsyncStorage
 *     via artistService).
 *  5. Qualquer consumidor (audioSource, lyrics, prefetch) obtém o resultado
 *     com getIdentification(track) — nunca re-parseia o título por conta
 *     própria.
 *
 * Regra principal:
 *  - Artista + título vêm de UMA identificação.
 *  - O áudio usa a gravação escolhida no catálogo.
 *  - Vídeo usa o resultado para pesquisar a versão de vídeo.
 *  - Letras usam o resultado para pesquisar no LRCLIB.
 *  - Nenhum serviço deve chamar parseArtistFromTrack() independentemente.
 */

import {
  identifyTrack,
  parseArtistFromTrack,
  getTrackKey,
  cleanTitleText,
  getChannelName,
  getVideoId,
} from './artistService';

// ---------------------------------------------------------------------------
// Cache em memória: trackKey -> { artist, title, confidence, verified, ... }
// ---------------------------------------------------------------------------

const identificationCache = new Map();
const inFlight = new Map(); // trackKey -> Promise

// TTL do cache em memória (30 min; persistência fica no artistService)
const MEMORY_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isCacheValid(entry) {
  if (!entry) return false;
  return Date.now() - (entry.timestamp || 0) < MEMORY_TTL_MS;
}

function cacheKey(track) {
  return getTrackKey(track) || null;
}

// ---------------------------------------------------------------------------
// Identificação
// ---------------------------------------------------------------------------

/**
 * Identifica uma música (parse + MusicBrainz) e armazena o resultado.
 * Deduplica chamadas simultâneas para a mesma faixa.
 *
 * Retorna o resultado da identificação (nunca lança).
 * O resultado é o MESMO objeto usado por áudio, vídeo e letras.
 */
export async function identify(track) {
  if (!track) {
    return { artist: null, title: null, confidence: 0, verified: false };
  }

  const key = cacheKey(track);
  if (!key) {
    // Sem chave estável: retorna parse local imediato.
    const parsed = parseArtistFromTrack(track);
    return {
      artist: parsed.artist,
      artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
      title: parsed.title || track.title || '',
      confidence: parsed.confidence || 20,
      verified: false,
      source: 'title-parse',
    };
  }

  // Cache hit válido?
  const cached = identificationCache.get(key);
  if (cached && isCacheValid(cached)) {
    console.log(`[TrackId] CACHE HIT → ${cached.artist || '?'} - ${cached.title || '?'} (${cached.confidence}%)`);
    return cached.identification;
  }

  // Já em andamento? Reutilizar.
  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    try {
      // 1) Parse local imediato (palpite rápido).
      const parsed = parseArtistFromTrack(track);
      const provisional = {
        artist: parsed.artist,
        artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
        title: parsed.title || track.title || '',
        confidence: parsed.confidence || 20,
        verified: false,
        source: 'title-parse',
      };

      // 2) MusicBrainz em background.
      const result = await identifyTrack(track);
      const identification = {
        artist: result?.artist || provisional.artist,
        artists: result?.artists?.length ? result.artists : provisional.artists,
        title: result?.title || provisional.title,
        confidence: result?.confidence || provisional.confidence,
        verified: !!result?.verified,
        source: result?.source || 'title-parse',
        musicbrainzId: result?.musicbrainzId || null,
      };

      // Armazenar em cache.
      identificationCache.set(key, {
        timestamp: Date.now(),
        identification,
      });

      console.log(`[TrackId] IDENTIFIED → ${identification.artist || '?'} - ${identification.title || '?'} (${identification.confidence}%, verified=${identification.verified})`);

      return identification;
    } catch (error) {
      console.warn('[TrackId] Erro na identificação:', error?.message);
      // Fallback: parse local.
      const parsed = parseArtistFromTrack(track);
      return {
        artist: parsed.artist,
        artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
        title: parsed.title || track.title || '',
        confidence: parsed.confidence || 20,
        verified: false,
        source: 'title-parse',
      };
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, promise);
  return promise;
}

/**
 * Retorna a melhor identificação disponível para uma faixa.
 * Se já houver cache (memória ou artistService), retorna imediatamente.
 * Caso contrário, retorna o parse local síncrono (palpite rápido).
 *
 * NÃO dispara MusicBrainz — use identify() para isso.
 * Esta função é síncrona e segura para uso em hot paths.
 */
export function getIdentification(track) {
  if (!track) return null;

  const key = cacheKey(track);
  if (key) {
    // Cache em memória.
    const cached = identificationCache.get(key);
    if (cached && isCacheValid(cached)) {
      return cached.identification;
    }

    // Cache persistido (artistService).
    // Não await — retorna null se não estiver pronto, e o consumidor
    // deve usar o parse local como fallback.
  }

  // Parse local síncrono (palpite rápido).
  const parsed = parseArtistFromTrack(track);
  return {
    artist: parsed.artist,
    artists: parsed.artists || (parsed.artist ? [parsed.artist] : []),
    title: parsed.title || track.title || '',
    confidence: parsed.confidence || 20,
    verified: false,
    source: 'title-parse',
  };
}

// ---------------------------------------------------------------------------
// Normalização de consulta (para áudio, vídeo, letras)
// ---------------------------------------------------------------------------

/**
 * Retorna os dados normalizados de consulta a partir da identificação central.
 * Todos os serviços devem usar esta função em vez de parseArtistFromTrack.
 *
 * @returns {{ artist, title, artistVideo, titleClean, channel, videoId, duration }}
 */
export function getQueryData(track) {
  const id = getIdentification(track);
  const channel = getChannelName(track);
  const videoId = getVideoId(track);
  const duration = track?.duration || 0;

  const artist = id?.artist || '';
  const title = id?.title || track?.title || '';
  const titleClean = cleanTitleText(title) || title;

  // Para busca de vídeo: "Artista Música"
  const artistVideo = artist ? `${artist} ${titleClean}` : titleClean;

  return {
    artist,
    artists: id?.artists || (artist ? [artist] : []),
    title,
    titleClean,
    artistVideo,
    confidence: id?.confidence || 0,
    verified: !!id?.verified,
    channel,
    videoId,
    duration,
    identificationSource: id?.source || 'unknown',
  };
}
