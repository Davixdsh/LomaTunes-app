/**
 * ArtistService - LomaTunes Mobile
 *
 * Identificação automática do artista de uma música, independentemente do
 * canal que publicou o vídeo no YouTube (gravadora, distribuidora, canal
 * oficial ou canal de terceiros).
 *
 * Fluxo:
 *  1. Parse local e síncrono do título (ARTISTA - MÚSICA, ARTISTA | MÚSICA,
 *     "ARTISTA 'Música' Official MV", feat./ft., etc.) para um palpite rápido.
 *  2. Consulta em segundo plano à API pública do MusicBrainz para confirmar.
 *  3. Resultado confirmado atualiza a interface (via eventos) e o cache.
 *  4. Se a API estiver indisponível, o cache persistido serve de fallback.
 *
 * O serviço nunca inventa um artista: sem evidência suficiente o artista
 * permanece nulo/desconhecido com verified=false.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

// Old parser results could contain truncated quoted titles or lose Hangul.
// Invalidate only inferred identities; explicit approvals use their own store.
const STORAGE_KEY = '@loma_artist_identification_v2';
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias como fallback offline
const MUSICBRAINZ_API = 'https://musicbrainz.org/ws/2';
const REQUEST_TIMEOUT_MS = 9000;

// Marcas típicas de canais que NÃO são o artista (gravadora/empresa/etc.).
const CHANNEL_ORGANIZATION_HINTS = /(labels?|records?|entertainment|company|distribut|network|productions?|studios?|corp|inc|tv|vevo|media|official)\b/i;

// Marcadores comuns presentes em títulos do YouTube que não fazem parte do
// nome da música.
const TITLE_ARTIFACTS = [
  'videoclipe oficial',
  'clipe oficial',
  'vídeo oficial',
  'video oficial',
  'áudio oficial',
  'audio oficial',
  'official music video',
  'official mv',
  'music video',
  'official video',
  'official audio',
  'lyric video',
  'lyrics video',
  'official lyric video',
  'audio only',
  'official 4k',
  '4k remaster',
  'hd video',
  'official hd',
];

const listeners = new Set();

// Cache em memória (chave -> resultado). Persistido de forma assíncrona.
let memoryCache = null;
let loadPromise = null;

// ---------------------------------------------------------------------------
// Helpers de normalização
// ---------------------------------------------------------------------------

/** Extrai o ID do vídeo (YouTube) de um objeto de faixa ou URL. */
export function getVideoId(trackOrUrl) {
  if (!trackOrUrl) return null;
  if (typeof trackOrUrl === 'string') {
    const match = String(trackOrUrl).match(/[?&]v=([A-Za-z0-9_-]{6,})/);
    return match ? match[1] : null;
  }
  const track = trackOrUrl;
  const rawId = track.id || track.videoId || track.video_id;
  if (rawId && typeof rawId === 'string' && /^[A-Za-z0-9_-]{6,}$/.test(rawId)) {
    // IDs do Lavalink (encoded) podem conter caracteres fora do padrão do
    // YouTube; nesse caso a URL é a fonte mais confiável.
    if (/^[A-Za-z0-9_-]{11}$/.test(rawId)) return rawId;
  }
  if (track.uri) {
    const fromUri = getVideoId(track.uri);
    if (fromUri) return fromUri;
  }
  return (rawId && typeof rawId === 'string') ? rawId : null;
}

/** Retorna uma chave estável para cachear a identificação de uma faixa. */
export function getTrackKey(track) {
  if (!track) return null;
  const videoId = getVideoId(track);
  if (videoId) return `vid:${videoId}`;
  if (track.uri) return `uri:${track.uri}`;
  return `id:${String(track.id || '')}:${String(track.title || '')}`;
}

export function getChannelName(track) {
  if (!track) return '';
  for (const value of [track.channel, track.channelTitle, track.uploader, track.author, track.artist]) {
    const name = typeof value === 'string' ? value : value?.name || value?.title || value?.text;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return '';
}

/** Compara nomes ignorando acentos/caixa/pontuação. */
export function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Remove marcadores comuns de vídeo (MV, Official, etc.) de um texto. */
export function cleanTitleText(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  // Remove anexos "[...]" e "(...)" que sejam apenas marcadores.
  text = text
    .replace(/\[(official\s*)?(music\s*video|mv|lyric\s*video|audio|video)\]/gi, '')
    .replace(/\((official\s*)?(music\s*video|mv|lyric\s*video|audio|video)\)/gi, '');
  TITLE_ARTIFACTS.forEach((artifact) => {
    text = text.replace(new RegExp(`\\s*${artifact.replace(/\s+/g, '\\s*')}\\s*`, 'gi'), ' ');
  });
  text = text
    .replace(/\b(m\/v|mv|4k|hd)\b/gi, ' ')
    .replace(/[|·•]\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
  return text.replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, '').trim();
}

function looksLikeOrganization(name) {
  const value = normalizeName(name);
  if (!value) return false;
  // Uma organização costuma ter nome curto demais para ser um artista real?
  // Aqui apenas usamos os marcadores conhecidos de selo/canal corporativo.
  if (CHANNEL_ORGANIZATION_HINTS.test(String(name || ''))) return true;
  return /^(vevo|official|topic|label)/i.test(String(name || '').trim());
}

function splitFeaturing(segment) {
  const parts = segment.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/i);
  return parts
    .map((part) => part.replace(/^\(|\)$/g, '').trim())
    .filter(Boolean);
}

/**
 * Parse local e síncrono do título do vídeo.
 *
 * Reconhece:
 *  - ARTISTA - MÚSICA / ARTISTA – MÚSICA / ARTISTA | MÚSICA
 *  - MÚSICA - ARTISTA (quando o sufixo coincide com o canal)
 *  - ARTISTA feat./ft. ARTISTA - MÚSICA
 *  - ARTISTA (apelido) 'Música' Official MV
 *
 * Retorna um resultado parcial (verified=false) usado para exibição imediata
 * e como ponto de partida para a consulta externa.
 */
export function parseArtistFromTrack(track) {
  const channel = getChannelName(track);
  const rawTitle = String(track.title || '').replace(/^\s*\[(?:mv|m\/v|official\s*(?:video|mv)|clipe\s*oficial)\]\s*/i, '').trim();
  const noResult = {
    artist: null,
    artists: [],
    title: rawTitle,
    confidence: 20,
    verified: false,
    source: 'title-parse',
  };
  if (!rawTitle) return noResult;

  const quoted = rawTitle.match(/^\s*(.+?)\s*["“]([^"”]+)["”]/)
    || rawTitle.match(/^\s*(.+?)\s*[「『]([^」』]+)[」』]/)
    || rawTitle.match(/^\s*(.+?)\s+'(.+)'/);
  const sepMatch = rawTitle.match(/^\s*(.+?)\s*(?:-\s|–\s|—\s|_\s|\|\s?)\s*(.+?)\s*$/);

  const build = (artistSegment, titleSegment) => {
    const artists = splitFeaturing(artistSegment);
    const artist = artists.length ? artists.join(' feat. ') : null;
    const title = cleanTitleText(titleSegment) || cleanTitleText(rawTitle);
    if (!artist) {
      return { ...noResult, title: title || rawTitle };
    }
    // Nome com apelido em parênteses, ex.: "ILLIT (아일릿)" -> "ILLIT".
    const mainArtist = artist.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    const artistList = artists.map((item) => item.replace(/\s*\([^)]*\)\s*/g, ' ').trim());
    const artistMain = mainArtist || artistList[0];
    const confidence = titleSegment ? 68 : 55;
    return {
      artist: artistMain,
      artists: artistList,
      title: title || rawTitle,
      confidence,
      verified: false,
      source: 'title-parse',
      channelName: channel,
    };
  };

  // Forma "ARTISTA (alias) 'MÚSICA' Official MV" — sem separador.
  if (quoted) {
    const artistPart = quoted[1].trim();
    // O artista não pode ser apenas o canal (ex.: "HYBE LABELS 'Magnetic'").
    const candidate = build(artistPart, quoted[2]);
    if (candidate.artist && !looksLikeOrganization(candidate.artist)) {
      return candidate;
    }
  }

  if (sepMatch) {
    const left = sepMatch[1].trim();
    const right = sepMatch[2].trim();
    const leftArtists = splitFeaturing(left);
    const leftIsArtist = leftArtists.length > 0 &&
      !looksLikeOrganization(leftArtists[0] || left);

    if (leftIsArtist) {
      return build(left, right);
    }

    // Forma invertida "MÚSICA - ARTISTA": o sufixo costuma coincidir com o
    // canal/uploader quando o vídeo é do artista ou o título vem primeiro.
    const rightClean = cleanTitleText(right);
    const rightArtists = splitFeaturing(rightClean);
    if (rightArtists.length && looksLikeOrganization(left)) {
      // Ex.: "New Song (Official Video) - ARTISTA Official"
      return build(right, left);
    }
    const leftClean = cleanTitleText(left);
    if (rightArtists.length && channel && normalizeName(rightArtists[0]) === normalizeName(channel)) {
      return build(right, leftClean || left);
    }
    // Fallback: manter a ordem usual artista - música.
    return build(left, right);
  }

  return noResult;
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

async function loadCache() {
  if (memoryCache) return memoryCache;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      memoryCache = raw ? JSON.parse(raw) : {};
    } catch (error) {
      console.warn('[ArtistService] Falha ao ler cache local:', error?.message);
      memoryCache = {};
    }
    return memoryCache;
  })();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persistCache() {
  try {
    if (memoryCache) {
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(memoryCache));
    }
  } catch (error) {
    // Cache nunca pode derrubar a reprodução.
    console.warn('[ArtistService] Falha ao gravar cache local:', error?.message);
  }
}

export async function getCachedIdentification(track) {
  const key = getTrackKey(track);
  if (!key) return null;
  await loadCache();
  const entry = memoryCache[key];
  if (!entry) return null;
  if (entry.timestamp && Date.now() - entry.timestamp > CACHE_TTL_MS) return null;
  return entry.result || null;
}

async function saveIdentification(track, result) {
  const key = getTrackKey(track);
  if (!key || !result) return;
  await loadCache();
  const previous = memoryCache[key];
  // Resultados confirmados (MusicBrainz) sempre substituem; resultados apenas
  // parciais só são gravados quando ainda não há nada melhor no cache.
  if (previous?.result?.verified && !result.verified) return;
  memoryCache[key] = {
    timestamp: Date.now(),
    result,
  };
  await persistCache();
}

// ---------------------------------------------------------------------------
// MusicBrainz
// ---------------------------------------------------------------------------

async function fetchMusicBrainz(query) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${MUSICBRAINZ_API}/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=10`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          // O MusicBrainz exige um User-Agent que identifique a aplicação.
          'User-Agent': 'LomaTunes/1.0 (https://github.com/lomatunes)',
        },
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      const error = new Error(`MusicBrainz HTTP ${response.status}`);
      error.code = 'MUSICBRAINZ_HTTP_ERROR';
      error.status = response.status;
      throw error;
    }
    const data = await response.json();
    return {
      success: true,
      recordings: Array.isArray(data.recordings) ? data.recordings : [],
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      error.code = 'MUSICBRAINZ_TIMEOUT';
    }
    return { success: false, error: error?.code || 'MUSICBRAINZ_ERROR' };
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeRecordingTitle(title) {
  return normalizeName(cleanTitleText(title));
}

function recordingArtistNames(recording) {
  const credits = Array.isArray(recording?.['artist-credit']) ? recording['artist-credit'] : [];
  const names = credits
    .map((credit) => (credit?.name || credit?.artist?.name || '').trim())
    .filter(Boolean);
  // Join com " / " para duplas tipo "A & B".
  return {
    joined: names.join(' / '),
    names,
  };
}

function nameMatches(candidate, referenceList) {
  const a = normalizeName(candidate);
  if (!a) return false;
  return referenceList.some((reference) => {
    const b = normalizeName(reference);
    if (!b) return false;
    if (a === b) return true;
    if (a.length >= 5 && (a.includes(b) || b.includes(a))) return true;
    return false;
  });
}

/**
 * Consulta o MusicBrainz tentando confirmar o artista.
 * Retorna null quando não há confiança suficiente (nunca inventa).
 */
export async function queryMusicBrainz({ title, artistHint, channelName }) {
  const cleanTitle = cleanTitleText(title);
  const candidates = [
    ...(artistHint ? [artistHint] : []),
    ...(channelName && !looksLikeOrganization(channelName) ? [channelName] : []),
  ].filter(Boolean);

  const titleTerm = cleanTitle ? `recording:"${cleanTitle}"` : '';
  const artistTerm = candidates.length ? `AND artist:"${candidates[0]}"` : '';
  const primaryQuery = [titleTerm, artistTerm].filter(Boolean).join(' ');

  const attempts = [];
  if (primaryQuery) attempts.push(primaryQuery);
  if (cleanTitle) attempts.push(`recording:"${cleanTitle}"`);

  const expectedTitle = normalizeRecordingTitle(cleanTitle);
  const expectedArtists = candidates.map(normalizeName).filter(Boolean);

  for (const query of attempts) {
    const response = await fetchMusicBrainz(query);
    if (!response.success) return { ...response, attempts };
    const recordings = response.recordings || [];
    if (!recordings.length) continue;

    const titleMatches = recordings.filter((recording) => {
      const recordingTitle = normalizeRecordingTitle(recording?.title);
      if (!recordingTitle || !expectedTitle) return false;
      return recordingTitle === expectedTitle ||
        (expectedTitle.length >= 6 &&
          (recordingTitle.includes(expectedTitle) || expectedTitle.includes(recordingTitle)));
    });

    // 1) Título E artista batem -> confiança alta.
    if (titleMatches.length) {
      const withArtist = titleMatches.find((recording) => {
        const { joined, names } = recordingArtistNames(recording);
        const refs = expectedArtists.length ? expectedArtists : [normalizeName(recording?.artist)];
        return nameMatches(joined || recording?.artist, candidates) || names.some((name) => nameMatches(name, candidates)) ||
          (refs.length === 1 && nameMatches(names[0] || recording?.artist, [candidates[0] || names[0] || '']));
      });
      const recording = withArtist || titleMatches[0];
      const { names } = recordingArtistNames(recording);
      const artist = (names[0] || recording?.artist || artistHint || null);
      const confidence = withArtist ? 98 : 92;
      return {
        success: true,
        artist,
        artists: names.length ? names : (artist ? [artist] : []),
        title: recording?.title || cleanTitle,
        confidence,
        verified: true,
        source: 'musicbrainz',
        musicbrainzId: recording?.id || null,
        artistConfirmed: !!withArtist,
      };
    }

    // 2) Sem match de título: não inventar.
    continue;
  }

  return { success: true, artist: null, recordings: null, attempts, noMatch: true };
}

// ---------------------------------------------------------------------------
// API principal
// ---------------------------------------------------------------------------

function emitIdentified(enrichedTrack) {
  listeners.forEach((listener) => {
    try {
      listener(enrichedTrack);
    } catch (error) {
      console.warn('[ArtistService] Erro em listener:', error?.message);
    }
  });
}

/**
 * Identificação completa (parse local + MusicBrainz + cache de fallback).
 * Nunca bloqueia a reprodução: use em segundo plano.
 */
export async function identifyTrack(track, options = {}) {
  const provisional = parseArtistFromTrack(track);
  const enrichedProvisional = enrichTrack(track, provisional);

  try {
    const mbResult = await queryMusicBrainz({
      title: provisional.title || track.title,
      artistHint: provisional.artist || null,
      channelName: getChannelName(track),
    });

    if (mbResult?.verified && mbResult.artist) {
      const result = {
        artist: mbResult.artist,
        artists: mbResult.artists?.length ? mbResult.artists : [mbResult.artist],
        title: mbResult.title || provisional.title || track.title,
        confidence: mbResult.confidence || 90,
        verified: true,
        source: 'musicbrainz',
        musicbrainzId: mbResult.musicbrainzId || null,
        originalChannel: getChannelName(track) || null,
      };
      await saveIdentification(track, result);
      const merged = enrichTrack(track, result);
      emitIdentified(merged);
      return result;
    }

    // MusicBrainz não confirmou (ou não há dados). O cache serve como fallback
    // apenas quando a consulta externa falhou/ficou indisponível.
    if (!mbResult.success && !mbResult.noMatch) {
      const cached = await getCachedIdentification(track);
      if (cached?.verified && cached.artist) {
        const merged = enrichTrack(track, cached);
        emitIdentified(merged);
        return { ...cached, fromCache: true };
      }
    }

    // Nada confirmado: persiste o palpite parcial como fallback futuro (somente
    // se não houver algo melhor já gravado).
    await saveIdentification(track, {
      artist: enrichedProvisional.artist,
      artists: enrichedProvisional.artists,
      title: enrichedProvisional.title,
      confidence: enrichedProvisional.confidence,
      verified: false,
      source: 'title-parse',
    });
    return { ...provisional, fromCache: false };
  } catch (error) {
    console.warn('[ArtistService] Identificação em segundo plano falhou:', error?.message);
    const cached = await getCachedIdentification(track).catch(() => null);
    if (cached?.artist) return { ...cached, fromCache: true };
    return { ...provisional, fromCache: false };
  }
}

/**
 * Normaliza um objeto de faixa com os campos padronizados de identificação.
 */
export function enrichTrack(track, identification = null) {
  const base = track && typeof track === 'object' ? { ...track } : { title: '' };
  const id = identification && typeof identification === 'object' ? identification : null;
  const hasArtistEvidence = !!(id?.artist);
  const originalArtist = base.artist || base.author || base.uploader || getChannelName(base) || '';
  const provisional = id?.artist ? parseArtistFromTrack(base) : null;

  return {
    ...base,
    originalTitle: base.originalTitle || base.title || '',
    channel: base.channel || base.channelTitle || base.uploader || base.author || originalArtist,
    title: (id?.title && id.title !== base.title) ? id.title : (base.title || ''),
    // Nunca substituir um canal confiável por nada; apenas aplicar artista com
    // evidência (parse ou MusicBrainz).
    artist: hasArtistEvidence ? id.artist : (provisional?.artist || originalArtist || 'Desconhecido'),
    artists: Array.isArray(id?.artists) && id.artists.length
      ? id.artists
      : (Array.isArray(base.artists) ? base.artists : []),
    confidence: typeof id?.confidence === 'number' ? id.confidence : (base.confidence || 0),
    verified: !!id?.verified || !!base.verified,
    artistSource: id?.source || base.artistSource || null,
    musicbrainzId: id?.musicbrainzId || base.musicbrainzId || null,
  };
}

/**
 * Identificação assíncrona completa usada pelo Player, sem bloquear a UI.
 * O callback é chamado quando o resultado (confirmado ou fallback) chega.
 * Retorna uma função de cancelamento da identificação.
 */
export function startTrackIdentification(track, onUpdate = null) {
  if (!track) return () => {};
  let cancelled = false;

  const run = async () => {
    // Entrega imediata do palpite local (sem rede) para a interface.
    if (!cancelled) {
      const merged = enrichTrack(track, parseArtistFromTrack(track));
      if (merged.artist && !merged.verified && onUpdate) {
        onUpdate(merged);
      }
    }
    const result = await identifyTrack(track);
    if (cancelled) return;
    if (onUpdate) {
      const merged = enrichTrack(track, result);
      onUpdate(merged);
    }
  };

  // Nunca deixar uma consulta lenta travar ou atrasar a reprodução.
  run().catch((error) => {
    console.warn('[ArtistService] Falha no startTrackIdentification:', error?.message);
  });

  return () => {
    cancelled = true;
  };
}

/** Registra um listener para quando um artista for identificado/confirmado. */
export function onIdentified(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Retorna imediatamente uma identificação em cache (memória) se existir. */
export function getIdentifiedSnapshot(track) {
  if (!track || !memoryCache) return null;
  const key = getTrackKey(track);
  if (!key) return null;
  const entry = memoryCache[key];
  return entry?.result || null;
}

/** Verifica se dois objetos descrevem o mesmo vídeo/música. */
export function sameTrack(a, b) {
  if (!a || !b) return false;
  const keyA = getTrackKey(a);
  const keyB = getTrackKey(b);
  if (keyA && keyB && keyA === keyB) return true;
  return false;
}

export default {
  getVideoId,
  getTrackKey,
  getChannelName,
  normalizeName,
  cleanTitleText,
  parseArtistFromTrack,
  enrichTrack,
  identifyTrack,
  startTrackIdentification,
  getCachedIdentification,
  getIdentifiedSnapshot,
  onIdentified,
  sameTrack,
  queryMusicBrainz,
};
