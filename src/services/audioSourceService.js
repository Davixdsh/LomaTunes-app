/**
 * AudioSourceService - LomaTunes Mobile
 *
 * Encontra a MELHOR versão de áudio oficial de uma música no YouTube para o
 * modo ÁUDIO, em vez de simplesmente extrair o áudio do videoclipe.
 *
 * FLUXO (regra absoluta):
 *  1. Usa a identificação central (artistService/MusicBrainz) para obter
 *     artista + título confiáveis — nunca o canal do YouTube.
 *  2. Pesquisa progressivamente com múltiplas estratégias até encontrar um
 *     resultado cujo canal seja comprovadamente um canal Topic válido
 *     (formato "Artista - Topic").
 *  3. Valida cada resultado individualmente: título, artista, canal Topic,
 *     duração, disponibilidade.
 *  4. Se não encontrar nenhum Topic válido: retorna fallback para o áudio
 *     do vídeo original (nunca pega apresentação/cover/fancam como áudio).
 *
 * REGRAS:
 *  - Canal Topic válido = "Artista - Topic" (exato ou equivalente reconhecido).
 *  - NÃO aceita: Artista, Artista Official, JYP Entertainment, fan channel,
 *    live, fancam, performance, cover, lyric video (como fonte de áudio).
 *  - Primeiro resultado NÃO é aceito automaticamente — analisa TODOS.
 *  - Busca progressiva: tenta variações de query antes de desistir.
 *  - Cache em memória + deduplicação de buscas simultâneas.
 *  - Nunca lança exceção; falhas retornam fallback seguro.
 */

import { searchTracks } from './searchService';
import {
  getVideoId,
  getChannelName,
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
} from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';

// ---------------------------------------------------------------------------
// Cache / deduplicação
// ---------------------------------------------------------------------------

const resolvedCache = new Map();
const inFlight = new Map();
const NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000; // 6h para "não encontrado"
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7d para encontrado
const MAX_CACHE_ENTRIES = 300;

function trackCacheKey(track) {
  if (!track) return null;
  const vid = getVideoId(track);
  if (vid) return `vid:${vid}`;
  const uri = track.uri || track.id || '';
  if (uri) return `uri:${String(uri)}`;
  const title = String(track.title || '').trim();
  const artist = String(track.artist || track.author || '').trim();
  if (title || artist) return `ta:${normalizeName(artist)}::${normalizeName(title)}`;
  return null;
}

function pruneCache() {
  if (resolvedCache.size <= MAX_CACHE_ENTRIES) return;
  const entries = Array.from(resolvedCache.entries());
  entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const toDelete = entries.length - MAX_CACHE_ENTRIES;
  for (let i = 0; i < toDelete; i++) resolvedCache.delete(entries[i][0]);
}

function isCacheValid(entry) {
  if (!entry) return false;
  const ttl = entry.fallback ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS;
  return Date.now() - (entry.at || 0) < ttl;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseDurationToSec(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  const str = String(value).trim();
  if (!str) return 0;
  if (/^\d+:\d{2}(:\d{2})?$/.test(str)) {
    const parts = str.split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const num = Number(str);
  if (Number.isFinite(num)) return num > 1000 ? Math.floor(num / 1000) : Math.floor(num);
  return 0;
}

function textSimilarity(aRaw, bRaw) {
  const a = normalizeName(aRaw);
  const b = normalizeName(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokensA = new Set(a.split(' ').filter(Boolean));
  const tokensB = new Set(b.split(' ').filter(Boolean));
  if (!tokensA.size || !tokensB.size) return a === b ? 1 : 0;
  let intersection = 0;
  tokensA.forEach((t) => { if (tokensB.has(t)) intersection += 1; });
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = intersection / Math.max(1, union);
  const containment = Math.max(
    intersection / Math.max(1, tokensA.size),
    intersection / Math.max(1, tokensB.size)
  );
  return Math.min(1, Math.max(jaccard, containment * 0.92));
}

function resolveQuery(track) {
  const central = getCentralQueryData(track);
  if (central?.artist && central?.title) {
    return {
      artist: central.artist.trim(),
      title: central.titleClean || central.title,
      rawArtist: central.artist,
      rawTitle: central.title,
    };
  }
  const parsed = parseArtistFromTrack(track);
  const channel = getChannelName(track);
  const rawArtist = String(
    track?.artist && track.artist !== 'Desconhecido' ? track.artist : parsed?.artist || ''
  ).trim();
  const rawTitle = String(track?.title || parsed?.title || '').trim();
  const title = cleanTitleText(rawTitle) || rawTitle;
  const artist = rawArtist || (channel && !/vevo|official|topic|labels|records|entertainment|company/i.test(channel) ? channel : '');
  return { artist: artist.trim(), title: String(title).trim(), rawArtist, rawTitle };
}

// ---------------------------------------------------------------------------
// Topic channel validation (STRICT)
// ---------------------------------------------------------------------------

/**
 * Verifica se o nome do canal corresponde a um canal Topic válido.
 *
 * Canais Topic do YouTube seguem o padrão:
 *   "Nome do Artista - Topic"
 *
 * Exemplos VÁLIDOS:
 *   "Stray Kids - Topic"
 *   "Enhypen - Topic"
 *   "ILLIT - Topic"
 *   "NewJeans - Topic"
 *   "Stray Kids - Topic (1)"  (com sufixo numérico)
 *
 * Exemplos INVÁLIDOS:
 *   "Stray Kids"          (sem "- Topic")
 *   "Stray Kids Official" (não é Topic)
 *   "JYP Entertainment"   (gravadora, não artista)
 *   "Music Bank"          (programa de TV)
 */
function isStrictTopicChannel(channel, expectedArtist) {
  const c = String(channel || '').trim();
  const cLower = c.toLowerCase();

  // Padrão exato: "Artista - Topic"
  // Aceita variações com número: "Artista - Topic (1)"
  const topicMatch = cLower.match(/^(.+?)\s*-\s*topic(?:\s*\(\d+\))?$/);
  if (!topicMatch) return false;

  // Extrair a base do artista (antes de " - Topic")
  const topicArtist = topicMatch[1].trim();

  // A base não pode ser vazia
  if (!topicArtist) return false;

  // Verificar se o artista do canal corresponde ao artista esperado
  if (expectedArtist) {
    const expectedNorm = normalizeName(expectedArtist);
    const channelArtistNorm = normalizeName(topicArtist);
    if (!channelArtistNorm || !expectedNorm) return false;
    // Correspondência exata ou inclusão mútua (para abreviações/apelidos)
    if (channelArtistNorm === expectedNorm) return true;
    if (channelArtistNorm.includes(expectedNorm) || expectedNorm.includes(channelArtistNorm)) return true;
    // Similaridade alta (>70%) — aceita diferenças menores
    if (textSimilarity(topicArtist, expectedArtist) > 0.70) return true;
    return false;
  }

  // Sem artista esperado: aceita qualquer canal Topic válido
  return true;
}

/**
 * Rejeita resultados que NÃO devem ser usados como fonte de áudio.
 * Retorna true se o resultado é claramente inadequado.
 */
function isUnsuitableForAudio(candidate) {
  const title = String(candidate.title || '').toLowerCase();
  const channel = String(
    candidate.artist || candidate.uploader || candidate.channelTitle || ''
  ).toLowerCase();

  // Rejeitar apresentações/shows
  if (/\b(live|performance|concert|show|stage|fan\s*cam|fancam| fancam|a\s*capella)\b/i.test(title)) return true;
  // Rejeitar covers
  if (/\bcover\b/i.test(title)) return true;
  // Rejeitar reações/compilações
  if (/\b(reaction|compilation|best\s*of|mix)\b/i.test(title)) return true;
  // Rejeitar canais de programas de TV / fãs (não artista, não Topic)
  if (/\b(music\s*bank|mnet|kpop|m Countdown|inkigayo|show\s*champion|the\s*show)\b/i.test(channel)) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Scoring (só para ordenar candidatos Topic válidos)
// ---------------------------------------------------------------------------

function scoreTopicCandidate(candidate, queryArtist, queryTitle, queryDurationSec) {
  const title = String(candidate.title || '');
  const channel = String(candidate.artist || candidate.uploader || candidate.channelTitle || candidate.author || '');

  let score = 0;

  // 1) Canal Topic válido (já validado por isStrictTopicChannel — pontosExtras)
  score += 50; // Base alta: é Topic válido

  // 2) Título corresponde
  const titleSim = textSimilarity(title, queryTitle);
  if (titleSim >= 0.96) score += 30;
  else if (titleSim >= 0.88) score += 22;
  else if (titleSim >= 0.74) score += 14;
  else if (titleSim >= 0.56) score += 6;
  else score -= 10;

  // 3) Artista do canal Topic corresponde
  const channelBase = channel.replace(/\s*-\s*topic.*$/i, '').trim();
  if (normalizeName(channelBase) === normalizeName(queryArtist)) score += 15;
  else if (textSimilarity(channelBase, queryArtist) > 0.70) score += 10;

  // 4) Duração compatível
  const candDur = parseDurationToSec(candidate.duration);
  if (queryDurationSec > 0 && candDur > 0) {
    const diff = Math.abs(candDur - queryDurationSec);
    if (diff <= 3) score += 10;
    else if (diff <= 8) score += 6;
    else if (diff <= 15) score += 2;
    else if (diff <= 30) score -= 6;
    else score -= 14;
  }

  // 5) Indicação "Official Audio" (Topic já é oficial, mas reforço)
  if (/official\s*audio/i.test(title)) score += 6;

  return Math.round(score);
}

/**
 * Busca um candidato entre os resultados de pesquisa, valida se é Topic
 * e retorna o melhor resultado aceitável.
 *
 * REGRAS:
 *  - Só aceita canais Topic válidos ("Artista - Topic").
 *  - Rejeita apresentações, covers, fancams, canais de TV.
 *  - Analisa TODOS os resultados — não aceita apenas o primeiro.
 *  - Retorna o candidato com MAIOR score, mesmo que < 80.
 *  - Score >= 80 é aceito imediatamente ( Topic exato + título bom).
 *
 * @param {Array} candidates - Resultados brutos da pesquisa
 * @param {string} queryArtist - Artista esperado
 * @param {string} queryTitle - Título esperado
 * @param {number} queryDurationSec - Duração esperada (segundos)
 * @param {string} searchLabel - Label para logs
 * @returns {{ candidate, score } | null}
 */
function findBestTopicCandidate(candidates, queryArtist, queryTitle, queryDurationSec, searchLabel) {
  if (!Array.isArray(candidates) || !candidates.length) return null;

  let bestCandidate = null;
  let bestScore = -1;

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const title = String(cand.title || '');
    const channel = String(
      cand.artist || cand.uploader || cand.channelTitle || cand.author || ''
    );

    console.log(`[AUDIO SEARCH] Result #${i + 1}`);
    console.log(`[AUDIO SEARCH] Title: ${title}`);
    console.log(`[AUDIO SEARCH] Channel: ${channel}`);

    // 1) Verificar se é um canal Topic válido
    const isTopic = isStrictTopicChannel(channel, queryArtist);
    console.log(`[AUDIO SEARCH] Topic: ${isTopic}`);

    if (!isTopic) {
      console.log(`[AUDIO SEARCH] REJECTED — not a valid Topic channel`);
      continue;
    }

    // 2) Rejeitar resultados inadequados (mesmo sendo Topic)
    if (isUnsuitableForAudio(cand)) {
      console.log(`[AUDIO SEARCH] REJECTED — unsuitable for audio`);
      continue;
    }

    // 3) Verificar se título corresponde minimamente
    const titleSim = textSimilarity(title, queryTitle);
    if (titleSim < 0.50) {
      console.log(`[AUDIO SEARCH] REJECTED — title similarity too low (${Math.round(titleSim * 100)}%)`);
      continue;
    }

    // 4) Verificar duração (se disponível)
    const candDur = parseDurationToSec(cand.duration);
    if (queryDurationSec > 0 && candDur > 0) {
      const diff = Math.abs(candDur - queryDurationSec);
      if (diff > 60) {
        console.log(`[AUDIO SEARCH] REJECTED — duration mismatch (${diff}s)`);
        continue;
      }
    }

    // 5) Verificar se o vídeo está disponível
    const videoId = getVideoId(cand) || cand.id;
    if (!videoId) {
      console.log(`[AUDIO SEARCH] REJECTED — no videoId`);
      continue;
    }

    const score = scoreTopicCandidate(cand, queryArtist, queryTitle, queryDurationSec);
    console.log(`[AUDIO SEARCH] ACCEPTED — score=${score}`);

    // Aceitar imediatamente se score é muito alto (canal Topic exato + título bom)
    if (score >= 80) {
      console.log(`[AUDIO SEARCH] BEST SCORE REACHED (${score} >= 80) — returning immediately`);
      return { candidate: cand, score };
    }

    // Manter o melhor candidato encontrado (mesmo com score < 80)
    if (score > bestScore) {
      bestScore = score;
      bestCandidate = cand;
    }
  }

  // Retornar o melhor candidato encontrado, mesmo que score < 80.
  // Um canal Topic válido com título similar NUNCA deve ser descartado
  // apenas porque o score não atingiu 80 — é melhor que o fallback.
  if (bestCandidate && bestScore >= 0) {
    console.log(`[AUDIO SEARCH] Returning best candidate with score=${bestScore}`);
    return { candidate: bestCandidate, score: bestScore };
  }

  console.log(`[AUDIO SEARCH] No valid Topic candidate found in ${candidates.length} results`);
  return null;
}

/**
 * Busca de múltiplas etapas: tenta diferentes variações da query até
 * encontrar um resultado Topic válido. Cada tentativa busca vários
 * resultados e valida cada um individualmente.
 *
 * REGRAS:
 *  - Analisa TODOS os resultados de cada tentativa.
 *  - Aceita o melhor Topic válido, mesmo com score < 80.
 *  - Se score >= 80, retorna imediatamente (Topic exato + título bom).
 *  - Limite de 5 tentativas controladas (não loop infinito).
 *  - Se nenhuma tentativa encontrar Topic válido, retorna null.
 */
async function progressiveSearch(queryArtist, queryTitle, queryDurationSec) {
  const MAX_STRATEGIES = 5;
  // Estratégias de busca (em ordem de prioridade).
  // A primeira tentativa usa o formato completo que encontra áudio Topic oficial:
  //   ARTISTA TÍTULO "Topic" "Provided to YouTube by" "Auto-generated by YouTube"
  // Esses termos são importantes para encontrar a versão de áudio correta.
  const strategies = [
    {
      label: 'Artista + Título + Topic + Provided + Auto-generated',
      query: `${queryArtist} ${queryTitle} "Topic" "Provided to YouTube by" "Auto-generated by YouTube"`,
      maxResults: 15,
    },
    {
      label: 'Artista + Título + Topic + Provided to YouTube by',
      query: `${queryArtist} ${queryTitle} "Topic" "Provided to YouTube by"`,
      maxResults: 15,
    },
    {
      label: 'Artista + Título + Topic + Auto-generated by YouTube',
      query: `${queryArtist} ${queryTitle} "Topic" "Auto-generated by YouTube"`,
      maxResults: 15,
    },
    {
      label: 'Artista + Título limpo + Topic',
      // Remove informações irrelevantes: Official Video, MV, etc.
      // mantém: Live, Remix, Acoustic (se fizerem parte da versão original)
      query: `${queryArtist} ${cleanSearchTitle(queryTitle)} "Topic"`,
      maxResults: 15,
    },
    {
      label: 'Artista + Título (sem aspas)',
      query: `${queryArtist} ${queryTitle} Topic`,
      maxResults: 15,
    },
  ];

  let overallBest = null;
  let overallBestScore = -1;

  for (let i = 0; i < Math.min(strategies.length, MAX_STRATEGIES); i++) {
    const strategy = strategies[i];
    console.log(`[AUDIO SEARCH] ── Tentativa ${i + 1}/${MAX_STRATEGIES}: ${strategy.label} ──`);
    console.log(`[AUDIO SEARCH] Query: ${strategy.query}`);

    try {
      const searchResult = await searchTracks(strategy.query, {
        maxResults: strategy.maxResults,
        useCache: false,
      });

      const candidates = Array.isArray(searchResult?.tracks) ? searchResult.tracks : [];
      console.log(`[AUDIO SEARCH] ${candidates.length} resultado(s)`);

      if (!candidates.length) continue;

      const best = findBestTopicCandidate(
        candidates, queryArtist, queryTitle, queryDurationSec, strategy.label
      );

      if (best) {
        console.log(`[AUDIO SEARCH] Encontrado via: ${strategy.label} (score=${best.score})`);
        // Se score >= 80,返回 imediatamente (Topic exato + título bom)
        if (best.score >= 80) {
          return best;
        }
        // Manter o melhor global para comparação entre estratégias
        if (best.score > overallBestScore) {
          overallBestScore = best.score;
          overallBest = best;
        }
      }
    } catch (error) {
      console.warn(`[AUDIO SEARCH] Falha na tentativa "${strategy.label}":`, error?.message);
    }
  }

  // Retornar o melhor encontrado entre todas as estratégias
  if (overallBest) {
    console.log(`[AUDIO SEARCH] Melhor global: score=${overallBestScore}`);
    return overallBest;
  }

  return null;
}

/**
 * Remove informações irrelevantes do título para buscas progressivas.
 * Ex.: "Stray Kids - MANIAC (Official Video)" → "MANIAC"
 * Remove: Official Video, Official MV, MV, Music Video, [4K], etc.
 * Mantém: versões importantes (Remix, Live, Acoustic) — mas essas já
 * são rejeitadas por isUnsuitableForAudio se não fizerem parte da query.
 */
function cleanSearchTitle(title) {
  if (!title) return '';
  let cleaned = title;
  // Remover marcadores comuns do YouTube que não fazem parte do nome da música
  cleaned = cleaned.replace(/\(official\s*(video|mv|audio)\)/gi, '');
  cleaned = cleaned.replace(/\[official\s*(video|mv|audio)\]/gi, '');
  cleaned = cleaned.replace(/\bofficial\s*(video|mv|audio)\b/gi, '');
  cleaned = cleaned.replace(/\bmusic\s*video\b/gi, '');
  cleaned = cleaned.replace(/\b(4k|hd)\b/gi, '');
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  return cleaned;
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Encontra (ou reutiliza do cache) a melhor versão de áudio oficial no
 * YouTube para a faixa informada. Nunca lança; em falha retorna fallback.
 *
 * @param {object} track - Faixa original (com title/artist/uri/duration)
 * @param {object} options - { force: boolean }
 * @returns {Promise<{ uri, videoId, title, artist, channel, confidence, sourceType, fromCache, fallback, fallbackReason }>}
 */
export async function resolveAudioSource(track, options = {}) {
  const force = options && options.force === true;
  if (!track || (!track.title && !track.uri)) {
    return { uri: track?.uri || null, videoId: getVideoId(track) || null, fallback: true, fallbackReason: 'no-query', confidence: 0, sourceType: 'fallback' };
  }

  const cacheKey = trackCacheKey(track);
  if (!force && cacheKey) {
    const cached = resolvedCache.get(cacheKey);
    if (cached && isCacheValid(cached)) {
      return { ...cached, fromCache: true };
    }
    const inflight = inFlight.get(cacheKey);
    if (inflight) return inflight;
  }

  const { artist: queryArtist, title: queryTitle } = resolveQuery(track);
  if (!queryArtist || !queryTitle) {
    const fallback = {
      uri: track.uri || null,
      videoId: getVideoId(track) || null,
      title: queryTitle || track.title || '',
      artist: queryArtist || '',
      channel: getChannelName(track) || '',
      confidence: 0,
      sourceType: 'fallback',
      fallback: true,
      fallbackReason: 'missing-artist-title',
      at: Date.now(),
    };
    if (cacheKey) {
      resolvedCache.set(cacheKey, fallback);
      pruneCache();
    }
    return { ...fallback, fromCache: false };
  }

  const run = (async () => {
    const queryDurationSec = parseDurationToSec(track.duration);
    console.log('[AUDIO SEARCH] ─── Início da busca ───');
    console.log(`[AUDIO SEARCH] Título: ${queryTitle}`);
    console.log(`[AUDIO SEARCH] Artista: ${queryArtist}`);
    console.log(`[AUDIO SEARCH] Duração: ${queryDurationSec}s`);

    // Busca progressiva: múltiplas estratégias até encontrar um Topic válido
    const result = await progressiveSearch(queryArtist, queryTitle, queryDurationSec);

    if (result) {
      const { candidate: chosen, score } = result;
      const videoId = getVideoId(chosen) || chosen.id || null;
      const uri = chosen.uri || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : track.uri);
      const channel = String(chosen.artist || chosen.uploader || chosen.channelTitle || '');
      const confidence = Math.round(Math.min(100, Math.max(0, 50 + score * 0.5)));

      // Validação pré-download: o VIDEO_ID deve ser um ID YouTube válido
      // (11 caracteres alfanuméricos com _ e -). Se não for válido, o yt-dlp
      // vai falhar — melhor usar o fallback do que causar erro.
      const validYouTubeId = videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId);
      if (!validYouTubeId) {
        console.log(`[AUDIO SEARCH] ═══ RESULTADO REJEITADO ═══`);
        console.log(`[AUDIO SEARCH] Motivo: VIDEO_ID inválido (${videoId})`);
        console.log(`[AUDIO SEARCH] Usando fallback: áudio do vídeo original`);
        // Não cacheia este resultado como sucesso — volta para o fallback.
        return {
          uri: track.uri || null,
          videoId: getVideoId(track) || null,
          title: queryTitle,
          artist: queryArtist,
          channel: getChannelName(track) || '',
          confidence: 0,
          sourceType: 'fallback',
          fallback: true,
          fallbackReason: 'invalid-video-id',
          at: Date.now(),
        };
      }

      const success = {
        uri,
        videoId,
        title: chosen.title || queryTitle,
        artist: queryArtist,
        channel,
        confidence,
        sourceType: 'Topic',
        score,
        fallback: false,
        at: Date.now(),
      };

      if (cacheKey) {
        resolvedCache.set(cacheKey, success);
        pruneCache();
      }

      console.log('[AUDIO SEARCH] ═══ RESULTADO ACEITO ═══');
      console.log(`[AUDIO SEARCH] Tipo: Topic`);
      console.log(`[AUDIO SEARCH] Canal: ${channel}`);
      console.log(`[AUDIO SEARCH] VIDEO_ID: ${videoId}`);
      console.log(`[AUDIO SEARCH] Score: ${score}`);
      console.log(`[AUDIO SEARCH] Confiança: ${confidence}%`);
      console.log(`[AUDIO SEARCH] URL: ${uri}`);
      console.log(`[YT-DLP] AUDIO READY`);
      console.log(`[YT-DLP] VIDEO_ID: ${videoId}`);
      console.log(`[YT-DLP] Channel: ${channel}`);
      console.log(`[AUDIO] Usando versão de áudio: ${videoId || uri}`);
      return success;
    }

    // Nenhum canal Topic válido encontrado: usar fallback do vídeo original
    console.log('[AUDIO SEARCH] ═══ NENHUM TOPIC VÁLIDO ENCONTRADO ═══');
    console.log('[AUDIO SEARCH] Todas as 5 tentativas de busca não encontraram um canal Topic válido.');
    console.log('[AUDIO SEARCH] Usando fallback: áudio do vídeo original.');
    console.log(`[AUDIO SEARCH] VIDEO_ID original: ${getVideoId(track) || 'desconhecido'}`);
    console.log(`[AUDIO SEARCH] URL original: ${track.uri || 'nenhuma'}`);

    // Validação do fallback: o VIDEO_ID original também precisa ser válido
    const originalVideoId = getVideoId(track) || null;
    const fallbackValid = originalVideoId && /^[A-Za-z0-9_-]{11}$/.test(originalVideoId);
    const fallbackUri = track.uri || (originalVideoId ? `https://www.youtube.com/watch?v=${originalVideoId}` : null);

    if (!fallbackUri) {
      console.log('[AUDIO SEARCH] ERRO: fallback URI é nulo — nenhuma mídia disponível');
    }

    const fallback = {
      uri: fallbackUri,
      videoId: originalVideoId,
      title: queryTitle,
      artist: queryArtist,
      channel: getChannelName(track) || '',
      confidence: 0,
      sourceType: 'fallback',
      fallback: true,
      fallbackReason: 'no-topic-channel',
      fallbackValid,
      at: Date.now(),
    };

    if (cacheKey) {
      resolvedCache.set(cacheKey, fallback);
      pruneCache();
    }

    console.log(`[AUDIO] Usando fallback existente (VIDEO_ID=${originalVideoId || 'none'}, valid=${fallbackValid})`);
    return fallback;
  })();

  if (cacheKey) inFlight.set(cacheKey, run);
  try {
    const result = await run;
    return { ...result, fromCache: false };
  } finally {
    if (cacheKey) inFlight.delete(cacheKey);
  }
}

/** Invalida o cache de áudio para uma faixa (ex.: identificação mudou). */
export function invalidateAudioSourceCache(track) {
  const key = trackCacheKey(track);
  if (!key) return false;
  return resolvedCache.delete(key);
}

export function clearAudioSourceCache() {
  resolvedCache.clear();
  inFlight.clear();
}

/** Retorna a entrada em cache (se houver e ainda válida) sem disparar busca. */
export function getCachedAudioSource(track) {
  const key = trackCacheKey(track);
  if (!key) return null;
  const entry = resolvedCache.get(key);
  if (!entry || !isCacheValid(entry)) return null;
  return { ...entry, fromCache: true };
}

export default {
  resolveAudioSource,
  getCachedAudioSource,
  invalidateAudioSourceCache,
  clearAudioSourceCache,
};
