import { publisherEvidence, sameArtist } from '../utils/sourceIdentity';
import { getSongPreferences, getPreferenceScope, onMusicPreferencesChange } from './musicPreferencesService';
/**
 * AudioSourceService - LomaTunes Mobile
 *
 * Resolve QUAL versão do YouTube deve tocar, com regras diferentes para áudio
 * e vídeo (as duas nunca compartilham o resultado):
 *
 *  ÁUDIO (resolveAudioSource)
 *   - Prioriza a gravação de estúdio: canal "Artista - Topic" (YouTube Music).
 *   - Aceita como alternativa o canal OFICIAL do artista / VEVO e, por último,
 *     canal de gravadora com título fortemente correspondente.
 *   - Nunca escolhe apenas pelo título: valida canal/artista, variação
 *     (live/cover/remix/sped up/...) e duração.
 *   - Se nada confiável aparecer, permite o original sem chamá-lo de estúdio,
 *     desde que esse ID não tenha sido rejeitado explicitamente.
 *
 *  VÍDEO (resolveVideoSource)
 *   - Pesquisa no YouTube NORMAL (nunca reutiliza áudio do YouTube Music).
 *   - Prioriza o videoclipe oficial do canal do artista/VEVO.
 *   - Se a faixa atual já É um videoclipe oficial (vinda do YouTube normal),
 *     reutiliza a própria faixa; se veio de um canal Topic, busca o clipe.
 *
 * REGRAS:
 *  - Seleção DETERMINÍSTICA: avalia TODOS os candidatos de cada estratégia e
 *    escolhe o maior score (empate → primeiro na ordem), então a mesma música
 *    resolve para a mesma versão em buscas repetidas.
 *  - Cache positivo (7d) + deduplicação; falhas não viram cache negativo.
 *  - Nunca lança exceção; falhas retornam o fallback seguro.
 */

import { searchTracks, getVideoInfo, isLocalYtDlpAvailable } from './searchService';
import {
  getVideoId,
  getChannelName,
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
} from './artistService';
import { getQueryData as getCentralQueryData } from './trackIdentificationService';
import { startOperation, logEvent, monotonicNowMs, elapsedSince } from './diagnosticsService';

// ---------------------------------------------------------------------------
// Cache / deduplicação
// ---------------------------------------------------------------------------

const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7d para encontrado
const MAX_CACHE_ENTRIES = 300;
const TOPIC_CHANNEL_PATTERN = /^(.*?)\s*(?:[-–—−]\s*|\s+)topic(?:\s*\(\d+\))?\s*$/i;
const CLIP_TITLE = /\b(?:official\s*(?:music\s*)?video|official\s*m\/?v|v[ií]deo\s*oficial|clipe\s*oficial|videoclipe|music\s*video|m\/?v)\b/i;
const AUDIO_ONLY_TITLE = /\b(?:official\s*audio|[aá]udio\s*oficial|lyrics?|letra|visuali[sz]er|art\s*track|audio\s*only)\b/i;
const STUDIO_CREDITS = /provided\s*to\s*youtube\s*by|auto[-\s]?generated\s*by\s*youtube/i;

const audioCache = new Map();
const videoCache = new Map();
const audioInFlight = new Map();
const videoInFlight = new Map();

function trackCacheKey(track) {
  if (!track) return null;
  const vid = getVideoId(track);
  if (vid) return `${getPreferenceScope()}:vid:${vid}`;
  const uri = track.uri || track.id || '';
  if (uri) return `${getPreferenceScope()}:uri:${String(uri)}`;
  const title = String(track.title || '').trim();
  const artist = String(track.artist || track.author || '').trim();
  if (title || artist) return `${getPreferenceScope()}:ta:${normalizeName(artist)}::${normalizeName(title)}`;
  return null;
}

function pruneCache(cache) {
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  const entries = Array.from(cache.entries());
  entries.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const toDelete = entries.length - MAX_CACHE_ENTRIES;
  for (let i = 0; i < toDelete; i += 1) cache.delete(entries[i][0]);
}

function isCacheValid(entry) {
  if (!entry) return false;
  return Date.now() - (entry.at || 0) < POSITIVE_TTL_MS;
}

function readCache(cache, key, force, query = null) {
  if (force || !key) return null;
  const entry = cache.get(key);
  if (entry && query && ((query.artist && normalizeName(query.artist) !== normalizeName(entry.artist)) ||
      (query.title && normalizeName(query.title) !== normalizeName(entry.title)))) {
    cache.delete(key);
    return null;
  }
  return entry && isCacheValid(entry) ? entry : null;
}

function writeCache(cache, key, value) {
  if (!key || value.fallback) return;
  cache.set(key, { ...value, at: Date.now() });
  pruneCache(cache);
}

// ---------------------------------------------------------------------------
// Helpers de texto / duração
// ---------------------------------------------------------------------------

function parseDurationToSec(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value);
  }
  const str = String(value).trim();
  if (!str) return 0;
  if (/^\d+:\d{2}(:\d{2})?$/.test(str)) {
    const parts = str.split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const num = Number(str);
  if (Number.isFinite(num)) return Math.floor(num);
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
  tokensA.forEach((token) => {
    if (tokensB.has(token)) intersection += 1;
  });
  // Symmetric overlap avoids giving near-perfect scores to "Song" vs
  // "Song unrelated extra words" merely because one title contains the other.
  return 2 * intersection / (tokensA.size + tokensB.size);
}

function identificationTitle(raw) {
  return cleanTitleText(raw).replace(/\s*[([][^)\]]*\b(live|ao vivo|official video|music video|cover|remix|instrumental|acoustic)[^)\]]*[)\]]/gi, '').trim();
}

function resolveQuery(track) {
  const central = getCentralQueryData(track);
  if (central?.artist && central?.title) {
    return {
      artist: central.artist.trim().replace(TOPIC_CHANNEL_PATTERN, '$1').trim(),
      title: identificationTitle(central.titleClean || central.title),
      rawArtist: central.artist,
      rawTitle: central.title,
    };
  }
  const parsed = parseArtistFromTrack(track);
  const channel = getChannelName(track);
  let rawArtist = String(
    parsed?.artist || (track?.artist && track.artist !== 'Desconhecido' ? track.artist : '')
  ).trim();
  rawArtist = rawArtist.match(TOPIC_CHANNEL_PATTERN)?.[1]?.trim() || rawArtist;
  const rawTitle = String(parsed?.title || track?.title || '').trim();
  const title = identificationTitle(rawTitle) || rawTitle;
  const artist = rawArtist || (channel && !/vevo|official|topic|labels|records|entertainment|company/i.test(channel) ? channel : '');
  return { artist: artist.trim(), title: String(title).trim(), rawArtist, rawTitle };
}

// ---------------------------------------------------------------------------
// Variações indesejadas (live, cover, remix, sped up, ...)
// ---------------------------------------------------------------------------

const VARIANT_TERMS = [
  { key: 'live', pattern: /\b(live|ao\s*vivo|aovivo|in\s*concert|concert|fancam|performance|perfomance)\b/i },
  { key: 'cover', pattern: /\b(cover|covered\s*by|tribute|par[oó]dia)\b/i },
  { key: 'remix', pattern: /\b(remix|rmx|bootleg|mashup|medley|flip)\b/i },
  { key: 'sped', pattern: /\b(sped\s*up|speed\s*up|nightcore|daycore|chipmunk)\b/i },
  { key: 'slowed', pattern: /\b(slowed(\s*\+\s*reverb)?|reverb|8d(\s*audio)?)\b/i },
  { key: 'instrumental', pattern: /\b(instrumental|karaoke|backing\s*track|playback)\b/i },
  { key: 'acoustic', pattern: /\b(acoustic|unplugged|piano\s*version)\b/i },
  { key: 'practice', pattern: /\b(dance\s*practice|behind\s*the\s*scenes|making\s*of|reaction|tutorial|lesson)\b/i },
];

function requestedVariantKeys(text) {
  const keys = new Set();
  const value = String(text || '');
  VARIANT_TERMS.forEach(({ key, pattern }) => {
    if (pattern.test(value)) keys.add(key);
  });
  return keys;
}

/** Variações presentes no candidato que o usuário NÃO pediu na busca. */
function findBlockedVariants(candidateTitle, queryTitle) {
  const allowed = requestedVariantKeys(queryTitle);
  const blocked = [];
  const value = String(candidateTitle || '');
  VARIANT_TERMS.forEach(({ key, pattern }) => {
    if (allowed.has(key)) return;
    if (pattern.test(value)) blocked.push(key);
  });
  return blocked;
}

// ---------------------------------------------------------------------------
// Classificação de canal (Topic x oficial x gravadora)
// ---------------------------------------------------------------------------

/**
 * Canais Topic seguem "Artista - Topic". Canais oficiais do artista aparecem
 * como "Artista", "Artista Official", "ArtistaVEVO" etc. Tudo é comparado com
 * o artista esperado — nunca com o nome do canal do YouTube como fonte.
 */
function classifyChannel(candidate, expectedArtist) {
  return publisherEvidence(candidate, expectedArtist);
}

// ---------------------------------------------------------------------------
// Avaliação de candidato (áudio ou vídeo)
// ---------------------------------------------------------------------------

// Limiares por tipo de canal. Topic/oficial têm prioridade natural pelo
// bônus de canal; gravadora só vence quando título+artista+duração confirmam.
const AUDIO_THRESHOLDS = { topic: 66, catalog: 68, official: 70, vevo: 72, artist: 78, label: 66, unknown: 120 };
const VIDEO_THRESHOLDS = { topic: 70, vevo: 66, official: 68, artist: 76, label: 76, unknown: 120 };

function evaluateCandidate(candidate, context) {
  const {
    artist,
    title,
    durationSec = 0,
    purpose = 'audio',
  } = context;

  const videoId = getVideoId(candidate) || candidate?.id || null;
  if (purpose === 'audio' && context.rejectedIds?.has(videoId)) return { accepted: false, reason: 'rejeitada-pelo-usuario' };
  if (!videoId) return { accepted: false, reason: 'sem-video-id' };
  if (context.excludedVideoId === videoId) return { accepted: false, reason: 'clipe-indisponivel-nesta-tentativa' };

  const classification = classifyChannel(candidate, artist);
  const catalogArtist = [candidate.artist, ...(Array.isArray(candidate.artists) ? candidate.artists : [])].some(name => sameArtist(typeof name === 'string' ? name : name?.name, artist));
  const videoType = candidate.videoType || candidate.video_type;
  const catalogClip = videoType === 'MUSIC_VIDEO_TYPE_OMV';
  const audioEntry = videoType === 'MUSIC_VIDEO_TYPE_ATV' || (!catalogClip && String(candidate.resultType || candidate.result_type || '').toLowerCase() === 'song');
  const candidateTitle = String(candidate?.originalTitle || candidate?.rawTitle || candidate?.title || '');
  const clipMarked = catalogClip || CLIP_TITLE.test(candidateTitle);
  const audioMarked = audioEntry || AUDIO_ONLY_TITLE.test(candidateTitle);
  const studioCredits = STUDIO_CREDITS.test(candidate.description || '');
  const catalogAudio = (audioEntry || studioCredits) && catalogArtist;
  if (purpose === 'audio' && catalogAudio && ['unknown', 'artist', 'label'].includes(classification.kind)) Object.assign(classification, { kind: 'catalog', artistMatches: true });
  if (!['topic', 'catalog', 'official', 'vevo', 'artist', 'label'].includes(classification.kind)) {
    return { accepted: false, reason: `canal-${classification.kind}`, classification };
  }
  // No modo VÍDEO o canal Topic nunca serve: é o vídeo estático do áudio do
  // YouTube Music. O clipe tem de vir do canal oficial/VEVO do artista.
  if (purpose === 'video' && classification.kind === 'topic') {
    return { accepted: false, reason: 'canal-topic-nao-e-clipe', classification };
  }

  if (purpose === 'video' && (audioMarked || (!clipMarked && studioCredits))) return { accepted: false, reason: 'fonte-de-audio-nao-e-clipe', classification };
  // A song named "Live and Let Die" is not a live version merely because
  // its actual title contains "Live". Extra version qualifiers still block.
  const variantText = purpose === 'audio'
    ? normalizeName(candidateTitle).replace(normalizeName(cleanTitleText(title)), '') : candidateTitle;
  const blocked = findBlockedVariants(variantText, purpose === 'audio' ? '' : title);
  if (blocked.length) {
    return { accepted: false, reason: `variacao-${blocked.join('+')}`, classification };
  }

  if (candidate.is_live || ['is_live', 'is_upcoming', 'was_live'].includes(candidate.live_status)) return { accepted: false, reason: 'transmissao-ao-vivo', classification };
  if (purpose === 'audio' && clipMarked) return { accepted: false, reason: 'videoclipe-nao-e-audio-studio', classification };
  if (purpose === 'audio' && !['topic', 'catalog'].includes(classification.kind) &&
      !/official\s*audio|[aá]udio\s*oficial/i.test(candidateTitle) && !studioCredits &&
      !(candidate.track && candidate.album && catalogArtist)) {
    return { accepted: false, reason: 'studio-nao-comprovado', classification };
  }
  const parsedTitle = parseArtistFromTrack({ ...candidate, title: candidateTitle });
  const titleForMatch = sameArtist(parsedTitle?.artist, artist)
    ? parsedTitle.title : candidateTitle;
  let comparableTitle = cleanTitleText(titleForMatch.replace(CLIP_TITLE, '').replace(/\(\s*\)|\[\s*\]/g, ''));
  const artistPrefix = `${normalizeName(artist)} `;
  if (normalizeName(comparableTitle).startsWith(artistPrefix)) comparableTitle = normalizeName(comparableTitle).slice(artistPrefix.length);
  const alternatives = value => {
    const clean = cleanTitleText(value);
    return [clean, clean.replace(/\([^)]*\)/g, ' ').trim(), ...[...clean.matchAll(/\(([^)]+)\)/g)].map(match => match[1])].filter(Boolean);
  };
  const titleSim = Math.max(...alternatives(comparableTitle).flatMap(left => alternatives(title).map(right => textSimilarity(left, right))), 0);
  const metadataArtistMatches = Boolean(candidate.track &&
    sameArtist(candidate.artist, artist));
  const artistInTitle = Boolean(artist && normalizeName(candidateTitle).startsWith(artistPrefix));

  // O canal/artista precisa ser confirmado de alguma forma — nunca só o título.
  if (!classification.artistMatches && !metadataArtistMatches && !artistInTitle && !sameArtist(parsedTitle?.artist, artist)) {
    return { accepted: false, reason: 'artista-nao-confirmado', classification, titleSim };
  }
  if (titleSim < 0.80) {
    return { accepted: false, reason: 'titulo-distante', classification, titleSim };
  }

  const candidateDuration = parseDurationToSec(candidate?.duration);
  const durationDiff = durationSec > 0 && candidateDuration > 0
    ? Math.abs(candidateDuration - durationSec)
    : null;
  if (durationDiff != null && durationDiff > (purpose === 'audio' ? (['topic', 'catalog'].includes(classification.kind) && titleSim >= 0.95 ? 60 : 30) : 90)) {
    return { accepted: false, reason: `duracao-${durationDiff}s`, classification, titleSim };
  }
  const durationBonus = durationDiff == null
    ? 2
    : durationDiff <= 3 ? 10
      : durationDiff <= 8 ? 7
        : durationDiff <= 15 ? 3
          : durationDiff <= 45 ? 0
            : -18;

  const kindBonus = purpose === 'video'
    ? { vevo: 34, official: 31, artist: 26, topic: 20, label: 12 }[classification.kind]
    : { topic: 35, catalog: 32, vevo: 31, official: 29, artist: 22, label: 10 }[classification.kind];

  const artistBonus = (classification.artistMatches || metadataArtistMatches) ? 25 : 12;
  let score = titleSim * 40 + artistBonus + (kindBonus || 0) + durationBonus;

  if (purpose === 'audio') {
    if (/official\s*audio|audio\s*oficial|provided\s*to\s*youtube\s*by/i.test(candidateTitle)) score += 5;
    if (/\b(lyrics?|letra|visualizer|art\s*track)\b/i.test(candidateTitle)) score -= 3;
  } else {
    if (clipMarked) score += 12;
    if (/\b(audio|lyrics?|letra|visualizer)\b/i.test(candidateTitle)) score -= 8;
  }

  const threshold = (purpose === 'video' ? VIDEO_THRESHOLDS : AUDIO_THRESHOLDS)[classification.kind];
  if (score < threshold) {
    return {
      accepted: false,
      reason: `score-${Math.round(score)}<${threshold}`,
      classification,
      titleSim,
      score,
    };
  }

  return {
    accepted: true,
    score: Math.round(score),
    kind: classification.kind,
    channel: classification.channel,
    artistMatches: classification.artistMatches,
    clipMarked,
    titleSim,
    videoId,
    candidate,
  };
}

/**
 * Avalia TODOS os candidatos e devolve o melhor (determinístico: maior score,
 * empate resolvido pela ordem dos resultados).
 */
function evaluationKey(candidate) {
  return JSON.stringify([getVideoId(candidate), candidate.title, candidate.originalTitle || candidate.rawTitle, getChannelName(candidate), candidate.artist, candidate.artists, candidate.track, candidate.album, candidate.duration, candidate.resultType || candidate.result_type, candidate.videoType || candidate.video_type, candidate.is_live, candidate.live_status, STUDIO_CREDITS.test(candidate.description || '')]);
}

function betterCandidate(candidate, current, purpose) {
  if (!current) return true;
  const preferred = source => purpose === 'audio' ? source.kind === 'topic' : source.clipMarked;
  if (preferred(candidate) !== preferred(current)) return preferred(candidate);
  return candidate.score > current.score;
}

function selectBestCandidate(candidates, context, evaluations = new Map(), operationId) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best = null;
  const rejected = [];

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const key = evaluationKey(candidate);
    const startedAt = monotonicNowMs();
    let evaluation = evaluations.get(key);
    if (!evaluation) {
      evaluation = evaluateCandidate(candidate, context);
      evaluations.set(key, evaluation);
      logEvent('IDENTIFICATION', evaluation.accepted ? 'Candidato aprovado' : 'Candidato rejeitado', {
        level: evaluation.accepted ? 'success' : 'info', durationMs: elapsedSince(startedAt),
        detail: { operationId, videoId: getVideoId(candidate), channel: evaluation.classification?.channel || evaluation.channel,
          kind: evaluation.classification?.kind || evaluation.kind, artistMatches: evaluation.classification?.artistMatches ?? evaluation.artistMatches,
          titleSim: evaluation.titleSim, durationSec: parseDurationToSec(candidate.duration), expectedDuration: context.durationSec,
          score: evaluation.score, reason: evaluation.reason || 'criteria-met' },
      });
    }
    if (!evaluation.accepted) {
      if (rejected.length < 6) rejected.push(evaluation.reason);
      continue;
    }
    if (betterCandidate(evaluation, best, context.purpose)) {
      best = { ...evaluation, index };
    }
  }

  if (!best && rejected.length) {
    logEvent('IDENTIFICATION', 'Nenhum candidato aceito nesta busca', {
      detail: { motivos: rejected, total: candidates.length },
    });
  }
  return best;
}

// ---------------------------------------------------------------------------
// Busca progressiva (poucas tentativas, ordem determinística)
// ---------------------------------------------------------------------------

function cleanSearchTitle(title) {
  if (!title) return '';
  let cleaned = title;
  cleaned = cleaned.replace(/\((?:official\s*(?:video|mv|audio)|video\s*oficial|clipe\s*oficial)\)/gi, '');
  cleaned = cleaned.replace(/\[(?:official\s*(?:video|mv|audio))\]/gi, '');
  cleaned = cleaned.replace(/\bofficial\s*(?:video|mv|audio)\b/gi, '');
  cleaned = cleaned.replace(/\bmusic\s*video\b/gi, '');
  cleaned = cleaned.replace(/\b(4k|hd|hq)\b/gi, '');
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  return cleaned;
}

function buildAttempts(artist, title, purpose) {
  const cleanTitle = cleanSearchTitle(title);
  if (purpose === 'video') {
    return [
      {
        label: 'YouTube (clipe oficial)',
        type: 'video',
        query: `${artist} ${cleanTitle} official video`,
        maxResults: 12,
      },
      {
        label: 'YouTube (artista + título)',
        type: 'video',
        query: `${artist} ${cleanTitle}`,
        maxResults: 15,
      },
    ];
  }
  return [
    {
      label: 'YouTube Music',
      type: 'music',
      query: `${artist} ${cleanTitle}`,
      maxResults: 10,
    },
    {
      label: 'YouTube (Topic)',
      type: 'video',
      query: `${artist} ${cleanTitle} topic`,
      maxResults: 12,
    },
    {
      label: 'YouTube (oficial)',
      type: 'video',
      query: `${artist} ${cleanTitle}`,
      maxResults: 15,
    },
  ];
}

async function progressiveSearch(context) {
  const { artist, title, purpose = 'audio' } = context;
  const attempts = buildAttempts(artist, title, purpose);
  let best = context.originSelection || null;
  let remoteReturnedTracks = false;
  const evaluations = new Map();
  const probed = new Set();
  const searchStarted = monotonicNowMs();

  for (const attempt of attempts) {
    const remainingMs = (purpose === 'audio' ? 8000 : 12000) - elapsedSince(searchStarted);
    if (remainingMs < 1000) { logEvent('IDENTIFICATION', 'Orçamento de busca esgotado', { level: 'warn' }); break; }
    const operation = startOperation(
      'SEARCH',
      `Busca de fonte (${attempt.label}): ${artist} — ${title}`,
      { operationId: context.operationId, detail: { tipo: attempt.type, purpose } }
    );

    let candidates = [];
    try {
      const result = await searchTracks(attempt.query, {
        maxResults: attempt.maxResults,
        useCache: !context.force,
        operationId: operation.id,
        type: attempt.type,
        musicOnly: false,
        timeoutMs: Math.min(4500, remainingMs),
      });
      candidates = Array.isArray(result?.tracks) ? result.tracks : [];
      if (!result?.success && result?.error) {
        operation.fail(`${attempt.label} falhou: ${result.error}`);
      } else {
        operation.success(`${attempt.label}: ${candidates.length} resultado(s)`, {
          quantidade: candidates.length,
        });
      }
    } catch (error) {
      operation.fail(`${attempt.label} falhou`, { erro: error?.message || 'exceção' });
      continue;
    }

    if (!candidates.length) continue;
    remoteReturnedTracks = true;

    if (purpose === 'audio' && context.track) {
      const policy = await getSongPreferences(context.track, { cloud: false });
      const rejected = new Set(policy.rejectedAudioIds || []);
      if (rejected.size !== context.rejectedIds?.size || [...rejected].some(id => !context.rejectedIds?.has(id))) {
        context.rejectedIds = rejected;
        // Re-evaluate only when decisions changed during a remote search.
        evaluations.clear();
      }
    }
    let selection = selectBestCandidate(candidates, context, evaluations, operation.id);
    // Flat search data can omit Topic/recording metadata. Probe at most one
    // strong artist/title candidate, through the existing REMOTE info API;
    // never interrupt the native prefetch/extraction queue with local info.
    const metadataBudget = 8000 - elapsedSince(searchStarted);
    if (!selection && purpose === 'audio' && probed.size === 0 && metadataBudget >= 1500) {
      const candidate = candidates.find(item => evaluations.get(evaluationKey(item))?.reason === 'studio-nao-comprovado' &&
        textSimilarity(cleanTitleText(parseArtistFromTrack(item)?.title || item.title), cleanTitleText(title)) >= 0.8);
      if (candidate?.uri) {
        probed.add(getVideoId(candidate));
        const metadataStarted = monotonicNowMs();
        const info = await getVideoInfo(candidate.uri, { remoteOnly: true, timeoutMs: Math.min(2000, metadataBudget) });
        logEvent('IDENTIFICATION', info.success ? 'Metadados adicionais recebidos; validando gravação' : 'Metadados adicionais indisponíveis', { level: info.success ? 'info' : 'warn', durationMs: elapsedSince(metadataStarted), detail: { operationId: operation.id, videoId: getVideoId(candidate), code: info.code, source: 'remote-info' } });
        if (info.success && (!info.info.id || info.info.id === getVideoId(candidate))) {
          const enriched = { ...candidate, ...info.info, id: candidate.id, videoId: getVideoId(candidate), uri: candidate.uri, channel: getChannelName(info.info) || getChannelName(candidate) };
          selection = selectBestCandidate([enriched], context, evaluations, operation.id);
        }
      }
    }
    if (selection) {
      logEvent(
        'IDENTIFICATION',
        `Fonte aceita (${attempt.label}): canal ${selection.channel || '—'} (${selection.kind}), score ${selection.score}`,
        {
          level: 'success',
          detail: {
            operationId: operation.id,
            kind: selection.kind,
            score: selection.score,
            similaridadeTitulo: Math.round(selection.titleSim * 100) / 100,
          },
        }
      );
      if (betterCandidate(selection, best, purpose)) {
        best = { ...selection, attempt: attempt.label };
      }
      // Já é exatamente o canal de estúdio do artista com título praticamente
      // idêntico: nenhuma tentativa seguinte pode melhorar isso.
      if (selection.titleSim >= 0.90 && (purpose === 'audio'
        ? ['topic', 'catalog'].includes(selection.kind) : selection.clipMarked && selection.kind !== 'label')) {
        break;
      }
    }
  }

  if (!best && !remoteReturnedTracks && context.allowLocalSearch && isLocalYtDlpAvailable()) {
    const attempt = attempts[purpose === 'audio' ? 1 : 0];
    const result = await searchTracks(attempt.query, { ...attempt, useCache: !context.force, forceLocal: true, musicOnly: false, operationId: context.operationId });
    const selection = selectBestCandidate(result?.tracks, context, evaluations, context.operationId);
    if (selection) return { ...selection, attempt: 'Busca no aparelho' };
  }

  return best;
}

function buildSourceResult(selection, query) {
  const uri = selection?.candidate?.uri
    || (selection?.videoId ? `https://www.youtube.com/watch?v=${selection.videoId}` : null);
  return {
    uri,
    videoId: selection?.videoId || null,
    title: query.title,
    artist: query.artist,
    channel: selection?.channel || '',
    confidence: Math.min(100, selection?.score || 0),
    score: selection?.score || 0,
    sourceType: selection?.kind === 'topic' ? 'Topic' : selection?.kind === 'catalog' ? 'YouTube Music' : 'Official',
    kind: selection?.kind || 'fallback',
    searchAttempt: selection?.attempt || null,
    fallback: false,
    at: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// API pública — ÁUDIO
// ---------------------------------------------------------------------------

/**
 * Encontra (ou reutiliza do cache) a melhor gravação de estúdio no YouTube.
 * Nunca lança; em falha sinaliza uma fonte não confirmada, recusada pelo player.
 *
 * @param {object|string} track - Faixa (title/artist/uri/duration)
 * @param {object} options - { force: boolean }
 * @returns {Promise<{ uri, videoId, title, artist, channel, confidence, sourceType, fromCache, fallback, fallbackReason }>}
 */
export async function resolveAudioSource(track, options = {}) {
  const identificationStarted = monotonicNowMs();
  const force = options?.force === true;
  if (!track || typeof track !== 'object' || (!track.title && !track.uri)) {
    return {
      uri: typeof track === 'string' ? track : track?.uri || null,
      videoId: getVideoId(track) || null,
      fallback: true,
      fallbackReason: 'no-query',
      confidence: 0,
      sourceType: 'fallback',
    };
  }

  const preferences = await getSongPreferences(track);
  if (preferences.scope && preferences.scope !== getPreferenceScope()) return { uri: null, fallback: true, fallbackReason: 'account-changed' };
  const rejectedIds = new Set(preferences.rejectedAudioIds || []);
  const cacheKey = trackCacheKey(track);
  const query = resolveQuery(track);
  if (preferences.approved && !rejectedIds.has(preferences.approved.videoId)) {
    const approved = { ...preferences.approved, fallback: false, userApproved: true, at: Date.now() };
    writeCache(audioCache, cacheKey, approved);
    logEvent('IDENTIFICATION', 'Versão de estúdio aprovada pelo usuário reutilizada', { level: 'success', durationMs: elapsedSince(identificationStarted), detail: { performanceStage: 'audioIdentification' } });
    return approved;
  }
  if (rejectedIds.has(audioCache.get(cacheKey)?.videoId)) audioCache.delete(cacheKey);
  const cached = readCache(audioCache, cacheKey, force, query);
  if (cached) {
    logEvent('CACHE', 'Fonte identificada reutilizada', { level: 'success', durationMs: elapsedSince(identificationStarted), detail: { kind: cached.kind, performanceStage: 'audioIdentification' } });
    return { ...cached, fromCache: true };
  }
  const flightKey = cacheKey ? `${cacheKey}:${normalizeName(query.artist)}:${normalizeName(query.title)}:${options.allowLocalSearch === true}` : null;
  if (!force && flightKey && audioInFlight.has(flightKey)) return audioInFlight.get(flightKey);
  if (!query.artist || !query.title) {
    const fallback = {
      uri: track.uri || null,
      videoId: getVideoId(track) || null,
      title: query.title || track.title || '',
      artist: query.artist || '',
      channel: getChannelName(track) || '',
      confidence: 0,
      sourceType: 'fallback',
      fallback: true,
      fallbackReason: 'missing-artist-title',
      playableFallback: /^[A-Za-z0-9_-]{11}$/.test(getVideoId(track) || '') && !rejectedIds.has(getVideoId(track)),
    };
    writeCache(audioCache, cacheKey, fallback);
    return { ...fallback, fromCache: false };
  }

  const originalVideoId = getVideoId(track) || null;
  const originalChannel = getChannelName(track) || '';

  // Atalho: a própria faixa já é a versão de estúdio (canal Topic do artista,
  // normalmente vinda da busca do YouTube Music). Não gasta outra busca e
  // mantém a versão consistente.
  const originOperation = startOperation('IDENTIFICATION', 'Validando fonte original', { detail: { artist: query.artist, channel: originalChannel } });
  const ownEvaluation = evaluateCandidate(track, {
    artist: query.artist, title: query.title, durationSec: parseDurationToSec(track.duration), purpose: 'audio', rejectedIds,
  });
  if (ownEvaluation.accepted && ['topic', 'catalog'].includes(ownEvaluation.kind) && ownEvaluation.titleSim >= 0.90) {
    const direct = { ...buildSourceResult(ownEvaluation, query), verifiedOrigin: true };
    writeCache(audioCache, cacheKey, direct);
    originOperation.success('Versão de estúdio confirmada na origem', { kind: ownEvaluation.kind, score: ownEvaluation.score, titleSim: ownEvaluation.titleSim, performanceStage: 'audioIdentification', identificationMs: elapsedSince(identificationStarted) });
    return { ...direct, fromCache: false };
  }
  originOperation.warn('Origem requer busca de fonte', { reason: ownEvaluation.reason || 'not-topic' });

  const run = (async () => {
    const operation = startOperation(
      'IDENTIFICATION',
      `Identificando versão de estúdio: ${query.artist} — ${query.title}`,
      { detail: { duracaoSec: parseDurationToSec(track.duration) } }
    );

    try {
      const selection = await progressiveSearch({
        artist: query.artist,
        title: query.title,
        durationSec: parseDurationToSec(track.duration),
        originalVideoId,
        purpose: 'audio',
        rejectedIds,
        track,
        force,
        allowLocalSearch: options.allowLocalSearch === true,
        originSelection: ownEvaluation.accepted ? ownEvaluation : null,
        operationId: operation.id,
      });

      const latest = await getSongPreferences(track, { cloud: false });
      if (latest.scope && latest.scope !== preferences.scope) {
        operation.warn('Identificação descartada: conta alterada durante a busca');
        return { uri: null, fallback: true, fallbackReason: 'account-changed' };
      }
      if (latest.approved && !(latest.rejectedAudioIds || []).includes(latest.approved.videoId)) {
        const approved = { ...latest.approved, fallback: false, userApproved: true };
        writeCache(audioCache, cacheKey, approved);
        operation.success('Versão aprovada durante a busca reutilizada', { performanceStage: 'audioIdentification', identificationMs: elapsedSince(identificationStarted) });
        return approved;
      }
      if ((selection?.uri || selection?.videoId) && !(latest.rejectedAudioIds || []).includes(selection.videoId)) {
        const success = buildSourceResult(selection, query);
        if (selection === ownEvaluation) success.verifiedOrigin = true;
        writeCache(audioCache, cacheKey, success);
        operation.success(
          `Versão de estúdio: ${success.kind} (${success.videoId})`,
          { kind: success.kind, score: success.score, performanceStage: 'audioIdentification', identificationMs: elapsedSince(identificationStarted) }
        );
        return success;
      }

      const fallbackValid = Boolean(originalVideoId && /^[A-Za-z0-9_-]{11}$/.test(originalVideoId));
      const fallback = {
        uri: track.uri || (originalVideoId ? `https://www.youtube.com/watch?v=${originalVideoId}` : null),
        videoId: originalVideoId,
        title: query.title,
        artist: query.artist,
        channel: originalChannel,
        confidence: 0,
        sourceType: 'fallback',
        kind: 'fallback',
        fallback: true,
        playableFallback: fallbackValid && !(latest.rejectedAudioIds || []).includes(originalVideoId),
        fallbackReason: 'no-topic-channel',
        fallbackValid,
      };
      writeCache(audioCache, cacheKey, fallback);
      operation.warn(fallback.playableFallback ? 'Estúdio não confirmado; áudio original disponível' : 'Nenhuma fonte de áudio permitida', { playableFallback: fallback.playableFallback });
      return fallback;
    } catch (error) {
      operation.fail('Falha ao identificar versão de estúdio', { erro: error?.message || 'exceção' });
      const fallback = {
        uri: track.uri || null,
        videoId: originalVideoId,
        title: query.title,
        artist: query.artist,
        channel: originalChannel,
        confidence: 0,
        sourceType: 'fallback',
        kind: 'fallback',
        fallback: true,
        fallbackReason: 'identification-error',
        playableFallback: /^[A-Za-z0-9_-]{11}$/.test(originalVideoId || '') && !rejectedIds.has(originalVideoId),
      };
      writeCache(audioCache, cacheKey, fallback);
      return fallback;
    }
  })();

  if (flightKey) audioInFlight.set(flightKey, run);
  try {
    const result = await run;
    return { ...result, fromCache: false };
  } finally {
    if (flightKey && audioInFlight.get(flightKey) === run) audioInFlight.delete(flightKey);
  }
}

// ---------------------------------------------------------------------------
// API pública — VÍDEO
// ---------------------------------------------------------------------------

function isLikelyOfficialMusicVideo(track, artist) {
  const raw = { ...track, title: track.originalTitle || track.rawTitle || track.title };
  const evaluation = evaluateCandidate(raw, { artist, title: resolveQuery(track).title, purpose: 'video', durationSec: parseDurationToSec(track.duration) });
  return evaluation.accepted && evaluation.clipMarked;
}

/**
 * Resolve o VIDEOCLIPE oficial de uma faixa pesquisando no YouTube normal.
 * Nunca reutiliza o resultado do YouTube Music (canal Topic = vídeo estático).
 *
 * @param {object} track - Faixa em reprodução (mesmo que seja a versão Topic)
 * @param {object} options - { force: boolean }
 */
export async function resolveVideoSource(track, options = {}) {
  const excludedVideoId = options.excludedVideoId || null;
  const force = options.force === true || Boolean(excludedVideoId);
  if (!track || typeof track !== 'object') {
    return { uri: null, videoId: null, fallback: true, fallbackReason: 'no-track', sourceType: 'fallback' };
  }

  const cacheKey = trackCacheKey(track);
  const query = resolveQuery(track);
  const cached = readCache(videoCache, cacheKey, force, query);
  if (cached) {
    logEvent('CACHE', 'Fonte identificada reutilizada', { detail: { kind: cached.kind } });
    return { ...cached, fromCache: true };
  }
  const flightKey = cacheKey ? `${cacheKey}:${normalizeName(query.artist)}:${normalizeName(query.title)}:${options.allowLocalSearch === true}` : null;
  if (!force && flightKey && videoInFlight.has(flightKey)) return videoInFlight.get(flightKey);
  if (!query.artist || !query.title) {
    return {
      uri: null,
      videoId: null,
      fallback: true,
      fallbackReason: 'missing-artist-title',
      sourceType: 'fallback',
    };
  }

  const originalVideoId = getVideoId(track) || null;

  // A faixa JÁ é um videoclipe oficial vindo do YouTube normal: reutilizar
  // preserva a posição e evita uma extração extra. Faixas Topic nunca entram
  // aqui (seriam o vídeo estático do áudio).
  if (!force && isLikelyOfficialMusicVideo(track, query.artist)) {
    const direct = {
      uri: track.uri || (originalVideoId ? `https://www.youtube.com/watch?v=${originalVideoId}` : null),
      videoId: originalVideoId,
      title: query.title,
      artist: query.artist,
      channel: getChannelName(track) || '',
      confidence: 100,
      score: 100,
      kind: 'official',
      sourceType: 'YouTube',
      verifiedOrigin: true,
      fallback: false,
    };
    writeCache(videoCache, cacheKey, direct);
    logEvent('IDENTIFICATION', `Videoclipe oficial confirmado na origem: ${query.artist} — ${query.title}`, {
      detail: { videoId: originalVideoId },
    });
    return { ...direct, fromCache: false };
  }

  const run = (async () => {
    const operation = startOperation(
      'IDENTIFICATION',
      `Buscando videoclipe oficial: ${query.artist} — ${query.title}`
    );

    try {
      const selection = await progressiveSearch({
        artist: query.artist,
        title: query.title,
        durationSec: parseDurationToSec(track.duration),
        originalVideoId,
        purpose: 'video',
        force,
        excludedVideoId,
        allowLocalSearch: options.allowLocalSearch === true,
        operationId: operation.id,
      });

      if (selection?.uri || selection?.videoId) {
        const success = buildSourceResult(selection, query);
        writeCache(videoCache, cacheKey, success);
        operation.success(`Videoclipe: ${success.kind} (${success.videoId})`, {
          kind: success.kind,
          score: success.score,
        });
        return success;
      }

      const fallback = {
        uri: null,
        videoId: null,
        title: query.title,
        artist: query.artist,
        channel: getChannelName(track) || '',
        confidence: 0,
        sourceType: 'fallback',
        kind: 'fallback',
        fallback: true,
        fallbackReason: 'no-official-video',
      };
      operation.warn('Nenhum videoclipe confiável encontrado');
      return fallback;
    } catch (error) {
      operation.fail('Falha ao buscar videoclipe', { erro: error?.message || 'exceção' });
      return {
        uri: null,
        videoId: null,
        title: query.title,
        artist: query.artist,
        channel: getChannelName(track) || '',
        confidence: 0,
        sourceType: 'fallback',
        kind: 'fallback',
        fallback: true,
        fallbackReason: 'video-search-error',
      };
    }
  })();

  if (flightKey) videoInFlight.set(flightKey, run);
  try {
    const result = await run;
    return { ...result, fromCache: false };
  } finally {
    if (flightKey && videoInFlight.get(flightKey) === run) videoInFlight.delete(flightKey);
  }
}

/** Invalida o cache de áudio para uma faixa (ex.: identificação mudou). */
export function invalidateAudioSourceCache(track) {
  const key = trackCacheKey(track);
  if (!key) return false;
  const removedAudio = audioCache.delete(key);
  const removedVideo = videoCache.delete(key);
  return removedAudio || removedVideo;
}

export function clearAudioSourceCache() {
  audioCache.clear();
  videoCache.clear();
  audioInFlight.clear();
  videoInFlight.clear();
}

/** Retorna a entrada de áudio em cache (se houver e ainda válida). */
export function getCachedAudioSource(track) {
  const key = trackCacheKey(track);
  if (!key) return null;
  const entry = audioCache.get(key);
  if (!entry || !isCacheValid(entry)) return null;
  return { ...entry, fromCache: true };
}

export function getCachedVideoSource(track) {
  const key = trackCacheKey(track);
  if (!key) return null;
  const entry = videoCache.get(key);
  if (!entry || !isCacheValid(entry)) return null;
  return { ...entry, fromCache: true };
}

onMusicPreferencesChange(event => {
  if (event.sourceChanged) { audioCache.clear(); audioInFlight.clear(); }
});

export default {
  resolveAudioSource,
  resolveVideoSource,
  getCachedAudioSource,
  getCachedVideoSource,
  invalidateAudioSourceCache,
  clearAudioSourceCache,
};
