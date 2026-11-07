import { onMusicPreferencesChange, getPreferenceScope } from './musicPreferencesService';
import { getUrlExpiryMs } from '../utils/streamMetadata';
/**
 * PrefetchService - LomaTunes Mobile
 *
 * Prepara URLs de streaming e metadados em segundo plano para
 * mídia da fila enquanto a música atual toca, INDEPENDENTE do modo de
 * reprodução escolhido pelo usuário. O modo (áudio ou vídeo) decide o que toca
 * AGORA; o pré-carregamento prepara as DUAS versões (URL de streaming):
 *
 *   ATUAL        → áudio (cache hit do que já toca) + vídeo da faixa atual
 *   PRÓXIMA 1    → áudio + vídeo
 *   PRÓXIMA 2    → áudio + vídeo
 *   PRÓXIMA 3    → áudio + vídeo
 *
 * Regras:
 *  - A reprodução atual nunca espera o prefetch: o Player chama
 *    schedulePrefetch() assim que a faixa começa a tocar.
 *  - O módulo nativo yt-dlp executa UMA requisição por vez (qualquer nova
 *    requisição cancela a anterior), então o prefetch é serializado. Quando
 *    OUTRA operação (busca, troca de faixa, extensão da fila) cancela uma
 *    tarefa, o prefetch NÃO morre: ele reagenda a janela depois de alguns
 *    segundos, com limite de tentativas.
 *  - Cancelamento NÃO conta como erro. Erros reais só pausam a janela até a
 *    próxima tentativa agendada (nunca desativam o prefetch para sempre).
 *  - Vídeo é resolvido separadamente (clipe oficial no YouTube normal), nunca
 *    reutilizando o áudio do YouTube Music.
 *  - Nunca duplica: cada combinação mídia(tipo)+vídeo tem um estado e só entra
 *    na janela quando ainda não está pronta/sendo preparada.
 *  - Prioridade: as duas URLs da faixa atual e depois os pares das próximas três.
 *    Sem download completo; o player busca os bytes sob demanda.
 */

import { getStreamUrl } from './mediaService';
import { getVideoId } from './artistService';
import { prefetchLyricsForTrack } from './lyricsService';
import { resolveAudioSource, resolveVideoSource } from './audioSourceService';
import { identify as identifyTrackCentral } from './trackIdentificationService';
import {
  startOperation,
  logEvent,
  monotonicNowMs,
  elapsedSince,
} from './diagnosticsService';

const MAX_AHEAD_TRACKS = 3;
// Mantido por compatibilidade: o prefetch de URL não acumula bytes de mídia.
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
// Vídeo: piso de 720p e teto ~2K (1440p), aplicado pelo seletor do yt-dlp.
const QUALITY_BY_TYPE = { audio: 'high', video: '1440p' };
// Margem de segurança antes da expiração da URL assinada do provedor.
const URL_SAFETY_MS = 60 * 1000;
// Idade máxima aceitável de uma URL pré-buscada (mesmo sem `expire` na URL).
const PREFETCHED_URL_MAX_AGE_MS = 20 * 60 * 1000;
// Reagendamento após cancelamento/erro (o módulo nativo ficou ocupado).
const RETRY_DELAY_MS = 4000;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_CONSECUTIVE_ERRORS = 2;

const listeners = new Set();
const states = new Map();
const sourcePairs = new Map();
let activeSession = 0;
let windowPromise = null;
let pendingWindow = null;
let enabled = true;
let dataSaver = false;
let consecutiveErrors = 0;
let retryTimer = null;
let retryPayload = null;
let retryAttempts = 0;

function taskKey(track, mediaType) {
  const videoId = getVideoId(track);
  const idPart = videoId || track?.id || track?.uri || track?.title || 'unknown';
  return `${getPreferenceScope()}:${mediaType}:${idPart}`;
}

function pruneStaleStates(queue, currentIndex) {
  const allowed = new Set();
  const allowTrack = (track) => {
    if (!track) return;
    const videoId = getVideoId(track);
    const idPart = videoId || track?.id || track?.uri || null;
    if (!idPart) return;
    allowed.add(taskKey(track, 'audio'));
    allowed.add(taskKey(track, 'video'));
  };
  for (let index = Math.max(0, currentIndex - 2);
    index <= currentIndex + MAX_AHEAD_TRACKS && index < queue.length;
    index += 1) {
    allowTrack(queue[index]);
  }
  for (const key of sourcePairs.keys()) if (!allowed.has(key)) sourcePairs.delete(key);
  let changed = false;
  states.forEach((state, key) => {
    if (!state || state.status === 'downloading' || state.status === 'cancelled') return;
    if (allowed.has(key)) return;
    states.delete(key);
    changed = true;
  });
  if (changed) notify();
}

function taskRoleLabel(indexOffset) {
  return indexOffset === 0 ? 'ATUAL' : `FILA#${indexOffset}`;
}

function roleDisplayLabel(indexOffset) {
  return indexOffset === 0 ? 'Current' : `Next #${indexOffset}`;
}

function notify() {
  const snapshot = getPrefetchStates();
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch (_) {
      // Um listener com erro não pode interromper o prefetch.
    }
  });
}

export function onPrefetchChange(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

export function getPrefetchStates() {
  const result = {};
  states.forEach((state, key) => {
    result[key] = { ...state };
  });
  return result;
}

export function getPrefetchState(track, mediaType = 'audio') {
  return states.get(taskKey(track, mediaType)) || null;
}

export function isPrefetched(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
  return state?.status === 'ready' && !isStreamExpired(state);
}

/**
 * URL de streaming pré-buscada e ainda válida (ou null). O player usa isso
 * como atalho; a URL continua sendo revalidada pelo cache do serviço de mídia.
 */
export function getPrefetchedStream(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
  if (!state || state.status !== 'ready' || isStreamExpired(state)) return null;
  return {
    url: state.streamUrl,
    headers: state.headers || null,
    obtainedAt: state.obtainedAt || null,
    expiresAt: state.expiresAt || null,
    mediaUrl: state.uri || null,
    mediaType: state.type || mediaType,
    ext: state.ext || '',
    protocol: state.protocol || '',
    playback_ext: state.playback_ext || '',
    mimeType: state.mimeType || '',
    resolvedKind: state.resolvedSource?.kind || null,
    resolvedSource: state.resolvedSource || null,
    fallback: state.resolvedSource?.fallback === true,
  };
}



/** URL pré-buscada ainda pode ser reutilizada? (Não é permanente.) */
function isStreamExpired(state) {
  if (!state || !state.streamUrl) return true;
  if (state.expiresAt && Date.now() + URL_SAFETY_MS >= state.expiresAt) return true;
  if (state.obtainedAt && Date.now() - state.obtainedAt > PREFETCHED_URL_MAX_AGE_MS) return true;
  return false;
}

function setState(key, patch) {
  const previous = states.get(key) || {};
  states.set(key, { ...previous, ...patch });
  notify();
}

function removeState(key) {
  states.delete(key);
  notify();
}

function totalCachedBytes() {
  let total = 0;
  states.forEach((state) => {
    if (state.status === 'ready' && state.fileSize) total += Number(state.fileSize) || 0;
  });
  return total;
}

export function setPrefetchEnabled(value) {
  enabled = !!value;
  if (!enabled) cancelPrefetch();
}

function clearRetryTimer() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(payload, delay = RETRY_DELAY_MS) {
  if (!enabled || !payload || retryAttempts >= MAX_RETRY_ATTEMPTS) return;
  retryAttempts += 1;
  retryPayload = payload;
  clearRetryTimer();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    const next = retryPayload;
    retryPayload = null;
    if (!enabled || !next) return;
    logEvent('PREFETCH', `Retomando pré-carga (tentativa ${retryAttempts}/${MAX_RETRY_ATTEMPTS})`, {
      detail: { mediaType: next.mediaType },
    });
    consecutiveErrors = 0;
    schedulePrefetch(next, { isRetry: true });
  }, delay);
}

async function prepareTask(track, mediaType, role, displayRole, session) {
  const originalKey = taskKey(track, mediaType);
  const existing = states.get(originalKey);

  if (existing?.status === 'ready' && !isStreamExpired(existing)) return 'ready';
  if (existing?.status === 'downloading') return 'downloading';

  const startedMono = monotonicNowMs();
  let effectiveUri = track?.uri || null;
  let resolvedSource = null;

  try {
    // Áudio e vídeo têm resoluções DIFERENTES: áudio prioriza a versão de
    // estúdio (Topic); vídeo busca o clipe oficial no YouTube normal.
    const pairKey = taskKey(track, 'audio');
    const signature = JSON.stringify([track?.artist, track?.title, track?.duration]);
    let pair = sourcePairs.get(pairKey);
    if (!pair || pair.signature !== signature) {
      const resolve = (type, resolver) => Promise.resolve().then(() => resolver(track))
        .catch(error => {
          logEvent('PREFETCH', `Identificação de ${type} falhou`, { level: 'error', detail: { error: error.message } });
          return null;
        });
      pair = { signature, audio: resolve('audio', resolveAudioSource), video: dataSaver ? Promise.resolve(null) : resolve('video', resolveVideoSource) };
      sourcePairs.set(pairKey, pair);
    }
    resolvedSource = await pair[mediaType];
    if (resolvedSource?.uri) effectiveUri = resolvedSource.uri;
  } catch (error) {
    logEvent('PREFETCH', 'Falha ao identificar fonte', { level: 'error', detail: { error: error.message } });
    return 'error';
  }
  // A busca remota pode ter terminado depois que o usuário trocou de faixa.
  // Nunca iniciar extração nativa de uma janela já cancelada.
  if (session !== activeSession || !enabled) return 'cancelled';
  if (!resolvedSource?.uri || (resolvedSource.fallback && !(mediaType === 'audio' && resolvedSource.playableFallback))) {
    setState(originalKey, { key: originalKey, type: mediaType, status: 'error', title: track?.title || '', error: 'Fonte oficial não confirmada' });
    logEvent('PREFETCH', `${mediaType} ignorado: fonte oficial não confirmada`, { level: 'warn' });
    return 'error';
  }

  const quality = QUALITY_BY_TYPE[mediaType] || 'high';
  const operation = startOperation(
    'PREFETCH',
    `Preparando ${mediaType} "${track?.title || ''}" (${displayRole})`,
    { detail: { fonte: resolvedSource?.kind || 'original' } }
  );

  try {
    setState(originalKey, {
      key: originalKey,
      type: mediaType,
      status: 'downloading',
      role,
      displayRole,
      uri: effectiveUri || null,
      originalUri: track?.uri || null,
      title: track?.title || '',
      fileSize: 0,
      error: null,
      resolvedSource: resolvedSource || null,
      streamUrl: null,
      expiresAt: null,
      obtainedAt: null,
      latencyMs: null,
    });

    // STREAMING: pré-busca apenas a URL direta + metadados. Nenhum arquivo é
    // baixado; o ExoPlayer busca os bytes sob demanda.
    const result = await getStreamUrl(effectiveUri, mediaType, { quality, trackMeta: track });

    if (session !== activeSession || !enabled) {
      operation.warn('URL descartada: janela de pré-carga cancelada');
      return 'cancelled';
    }

    if (!result?.success || !result.url) {
      if (result?.code === 'CANCELLED') {
        const latencyMs = elapsedSince(startedMono);
        setState(originalKey, { status: 'cancelled', error: null, latencyMs });
        operation.warn('Pré-carga cancelada por outra requisição (será reagendada)');
        return 'cancelled';
      }
      consecutiveErrors += 1;
      const latencyMs = elapsedSince(startedMono);
      setState(originalKey, {
        status: 'error',
        error: result?.error || 'Falha no prefetch.',
        latencyMs,
      });
      operation.fail(`Falha ao pré-carregar (${result?.code || 'UNKNOWN'})`, {
        code: result?.code || null,
      });
      return 'error';
    }

    consecutiveErrors = 0;
    const latencyMs = elapsedSince(startedMono);
    const format = result.format || {};
    setState(originalKey, {
      status: 'ready',
      role,
      displayRole,
      fileSize: 0,
      filePath: null,
      streamUrl: result.url,
      headers: result.headers || null,
      obtainedAt: result.obtainedAt || Date.now(),
      expiresAt: result.expiresAt || getUrlExpiryMs(result.url),
      ext: format.ext || result.ext || '',
      protocol: format.protocol || result.protocol || '',
      playback_ext: format.playback_ext || result.playback_ext || '',
      mimeType: format.mime_type || result.mimeType || '',
      fromCache: result.fromCache === true,
      latencyMs,
    });
    operation.success('URL de streaming pronta', {
      latencyMs,
      fromCache: result.fromCache === true,
      fonte: resolvedSource?.kind || 'original',
    });
    return 'ready';
  } catch (error) {
    if (session !== activeSession || !enabled) {
      operation.warn('Resposta descartada: janela de pré-carga cancelada');
      return 'cancelled';
    }
    consecutiveErrors += 1;
    setState(originalKey, {
      status: 'error',
      error: error?.message || 'Exceção.',
      latencyMs: elapsedSince(startedMono),
    });
    operation.fail('Exceção ao pré-carregar', { erro: error?.message || 'exceção' });
    return 'error';
  }
}

async function runWindow(session, tasks, payload) {
  if (!tasks.length || !enabled) return;
  let cancelled = false;
  const failedPairs = new Set();

  for (const task of tasks) {
    if (session !== activeSession || !enabled) return;
    // An error in one song must not prevent trying the other two.
    if (totalCachedBytes() >= MAX_CACHE_BYTES) break;

    const offsetForDisplay = task.role === 'ATUAL'
      ? 0
      : Number(String(task.role).replace(/\D/g, '')) || 0;
    const outcome = await prepareTask(
      task.track,
      task.mediaType,
      task.role,
      roleDisplayLabel(offsetForDisplay),
      session
    );

    if (session !== activeSession || !enabled) return;
    if (outcome === 'error') failedPairs.add(taskKey(task.track, 'audio'));
    if (outcome === 'cancelled') {
      cancelled = true;
      break;
    }
  }

  for (const key of failedPairs) sourcePairs.delete(key);
  if (cancelled) {
    // O módulo nativo foi tomado por outra operação (busca/troca de faixa).
    // Reagenda em vez de desistir: é isso que garante que a PRÓXIMA música
    // esteja pronta antes de a atual terminar.
    scheduleRetry(payload);
  } else if (failedPairs.size || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
    scheduleRetry(payload, RETRY_DELAY_MS * 3);
  }
}

function buildWindowTasks(queue, currentIndex, mediaType) {
  const playbackType = !dataSaver && mediaType === 'video' ? 'video' : 'audio';
  const otherType = playbackType === 'video' ? 'audio' : 'video';
  const tasks = [];
  const seen = new Set();

  const addTask = (track, type, role) => {
    if (!track) return;
    const key = taskKey(track, type);
    if (seen.has(key)) return;
    const current = states.get(key);
    if (current?.status === 'downloading') return;
    if (current?.status === 'ready' && !isStreamExpired(current)) return;
    seen.add(key);
    tasks.push({ track, mediaType: type, role });
  };

  const current = queue[currentIndex];
  if (current && Number.isFinite(currentIndex)) {
    // A versão em reprodução costuma ser cache hit (mesma extração que o
    // playAudio acabou de fazer) — prepará-la primeiro não atrasa as próximas.
    addTask(current, playbackType, taskRoleLabel(0));
  }

  if (!dataSaver && current && Number.isFinite(currentIndex)) addTask(current, otherType, taskRoleLabel(0));
  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const track = queue[currentIndex + offset];
    if (!track) continue;
    const role = taskRoleLabel(offset);
    addTask(track, playbackType, role);
    if (!dataSaver) addTask(track, otherType, role);
  }

  return tasks;
}

export function schedulePrefetch({ queue = [], currentIndex = 0, mediaType = 'audio' } = {}, options = {}) {
  if (!enabled || !Array.isArray(queue) || !queue.length) return;

  if (!options.isRetry) {
    // Um novo agendamento explícito é uma tentativa limpa: nunca deixar o
    // prefetch desativado para sempre por erros antigos.
    consecutiveErrors = 0;
    retryAttempts = 0;
    retryPayload = null;
    clearRetryTimer();
  }



  const current = queue[currentIndex];
  if (current) identifyTrackCentral(current).catch(() => {});

  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const aheadTrack = queue[currentIndex + offset];
    if (aheadTrack) identifyTrackCentral(aheadTrack).catch(() => {});
    if (aheadTrack?.title || aheadTrack?.uri) prefetchLyricsForTrack(aheadTrack).catch(() => {});
  }

  if (windowPromise) {
    pendingWindow = { queue, currentIndex, mediaType };
    return;
  }
  const session = ++activeSession;
  pruneStaleStates(queue, currentIndex);
  const tasks = buildWindowTasks(queue, currentIndex, mediaType);

  if (!tasks.length) return;
  logEvent('PREFETCH', `Janela de pré-carga: ${tasks.length} mídia(s)`, {
    detail: { currentIndex, mediaType },
  });
  windowPromise = runWindow(session, tasks, { queue, currentIndex, mediaType })
    .catch(error => logEvent('PREFETCH', 'Janela falhou', { level: 'error', detail: { error: error.message } }))
    .finally(() => {
      windowPromise = null;
      const next = pendingWindow;
      pendingWindow = null;
      if (next && enabled) schedulePrefetch(next);
    });
}

export function setPrefetchDataSaver(value) {
  if (dataSaver !== !!value) { dataSaver = !!value; cancelPrefetch(); }
}

export function cancelPrefetch() {
  sourcePairs.clear();
  pendingWindow = null;
  activeSession += 1;
  clearRetryTimer();
  retryPayload = null;
  retryAttempts = 0;
  let changed = false;
  states.forEach(state => {
    if (state.status === 'downloading') { state.status = 'cancelled'; state.error = null; changed = true; }
  });
  if (changed) notify();
}

export function clearPrefetchState(track, mediaType = 'audio') {
  const key = taskKey(track, mediaType);
  const state = states.get(key);
  if (state && (state.status === 'ready' || state.status === 'error')) {
    removeState(key);
    return true;
  }
  return false;
}

export function clearAllPrefetchStates() {
  pendingWindow = null;
  activeSession += 1;
  clearRetryTimer();
  retryPayload = null;
  retryAttempts = 0;
  states.clear();
  sourcePairs.clear();
  notify();
}

onMusicPreferencesChange(event => {
  if (event.sourceChanged) { cancelPrefetch(); states.clear(); notify(); }
});

export default {
  schedulePrefetch,
  cancelPrefetch,
  getPrefetchStates,
  getPrefetchState,
  isPrefetched,
  getPrefetchedStream,
  onPrefetchChange,
  clearPrefetchState,
  clearAllPrefetchStates,
  setPrefetchEnabled,
  setPrefetchDataSaver,
};
