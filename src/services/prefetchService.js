/**
 * PrefetchService - LomaTunes Mobile
  *
 * Pré-busca em segundo plano (URL + metadados, NUNCA arquivo completo) a
 * mídia da fila enquanto a música atual toca, INDEPENDENTE do modo de
 * reprodução escolhido pelo usuário. O modo (áudio ou vídeo) decide o que toca
 * AGORA; o pré-carregamento prepara as DUAS versões (URL de streaming):
 *
 *   ATUAL        → áudio + vídeo (a versão em reprodução costuma ser um
 *                   CACHE HIT instantâneo; a oposta fica pronta p/ trocar)
 *   PRÓXIMA 1    → áudio + vídeo
 *   PRÓXIMA 2    → áudio + vídeo
 *   PRÓXIMA 3    → áudio + vídeo
 *
 * O `lastMode` NUNCA decide o que é pré-carregado: ele apenas escolhe qual
 * versão a reprodução automática inicia. As duas versões de cada faixa da
 * janela são sempre preparadas (buffer inteligente de troca de modo).
 *
 * Regras:
 *  - A reprodução atual nunca espera o prefetch (a pré-busca da URL começa
 *    depois que a faixa atual já está tocando, com o módulo nativo livre).
 *  - Concorrência: o módulo nativo yt-dlp executa UMA requisição por vez
 *    (qualquer nova requisição substitui a anterior), então o prefetch é
 *    serializado no JavaScript e PÁRA por completo assim que uma tarefa sua é
 *    substituída (ex.: Player iniciou um carregamento).
 *  - Nunca duplica: cada combinação mídia(tipo)+vídeo tem um estado e só entra
 *    na janela quando ainda não está pronta/sendo baixada.
 *  - Prioridade: a mídia da faixa atual é a primeira da janela; em cada faixa
 *    seguinte, a versão do modo em reprodução vem antes da versão oposta (a
 *    reprodução automática precisa dela primeiro), sem nunca excluir a outra.
 *  - Falha em uma mídia não interrompe as demais nem a reprodução; após erros
 *    consecutivos o prefetch para de disparar requisições (anti-bloqueio).
 */
import { getStreamUrl } from './mediaService';
import { getVideoId } from './artistService';
import { prefetchLyricsForTrack } from './lyricsService';
import { resolveAudioSource } from './audioSourceService';
import { identify as identifyTrackCentral } from './trackIdentificationService';

const MAX_AHEAD_TRACKS = 3;
// Mantido por compatibilidade: o prefetch de URL não acumula bytes de mídia.
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const QUALITY_BY_TYPE = { audio: 'high', video: '720p' };
// Margem de segurança antes da expiração da URL assinada do provedor.
const URL_SAFETY_MS = 60 * 1000;
// Idade máxima aceitável de uma URL pré-buscada (mesmo sem `expire` na URL).
const PREFETCHED_URL_MAX_AGE_MS = 20 * 60 * 1000;

const listeners = new Set();
const states = new Map();
let activeSession = 0;
let runningTask = null;
let enabled = true;
let consecutiveErrors = 0;
const MAX_CONSECUTIVE_ERRORS = 2;

function taskKey(track, mediaType) {
  const videoId = getVideoId(track);
  const idPart = videoId || track?.id || track?.uri || track?.title || 'unknown';
  return `${mediaType}:${idPart}`;
}

function pruneStaleStates(queue, currentIndex) {
  const allowed = new Set();
  const allowTrack = (track) => {
    if (!track) return;
    const videoId = getVideoId(track);
    const idPart = videoId || track?.id || track?.uri || null;
    if (!idPart) return;
    allowed.add(`audio:${idPart}`);
    allowed.add(`video:${idPart}`);
  };
  for (let index = Math.max(0, currentIndex - 2); index <= currentIndex + MAX_AHEAD_TRACKS && index < queue.length; index += 1) {
    allowTrack(queue[index]);
  }
  let changed = false;
  states.forEach((state, key) => {
    if (!state || state.status === 'downloading' || state.status === 'cancelled') return;
    if (allowed.has(key)) return;
    states.delete(key);
    changed = true;
  });
  if (changed) notify();
}

function taskRoleLabel(indexOffset) { return indexOffset === 0 ? 'ATUAL' : `FILA#${indexOffset}`; }
function roleDisplayLabel(indexOffset) { return indexOffset === 0 ? 'Current' : `Next #${indexOffset}`; }

function notify() {
  const snapshot = getPrefetchStates();
  listeners.forEach((listener) => { try { listener(snapshot); } catch (e) {} });
}

export function onPrefetchChange(callback) {
  if (typeof callback === 'function') listeners.add(callback);
  return () => listeners.delete(callback);
}

export function getPrefetchStates() {
  const result = {};
  states.forEach((state, key) => { result[key] = { ...state }; });
  return result;
}

export function getPrefetchState(track, mediaType = 'audio') { return states.get(taskKey(track, mediaType)) || null; }
export function isPrefetched(track, mediaType = 'audio') {
  const state = getPrefetchState(track, mediaType);
  return state?.status === 'ready' && !isStreamExpired(state);
}

/**
 * URL de streaming pré-buscada e ainda válida (ou null). O player usa isso
 * apenas como atalho; a URL continua sendo revalidada pelo cache do serviço
 * de mídia a cada reprodução.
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
  };
}

function getUrlExpiryMs(url) {
  const match = String(url || '').match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return value < 1e12 ? value * 1000 : value;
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

function removeState(key) { states.delete(key); notify(); }
function totalCachedBytes() {
  let total = 0;
  states.forEach((state) => { if (state.status === 'ready' && state.fileSize) total += Number(state.fileSize) || 0; });
  return total;
}

export function setPrefetchEnabled(value) {
  enabled = !!value;
  if (!enabled) cancelPrefetch();
}

async function prepareTask(track, mediaType, role, displayRole) {
  const originalKey = taskKey(track, mediaType);
  const existingOriginal = states.get(originalKey);

  if (existingOriginal?.status === 'ready' && !isStreamExpired(existingOriginal)) return 'ready';
  if (existingOriginal?.status === 'downloading') return 'downloading';

  let effectiveUri = track?.uri || null;
  let audioResolved = null;
  if (mediaType === 'audio') {
    try {
      audioResolved = await resolveAudioSource(track);
      if (audioResolved?.uri) effectiveUri = audioResolved.uri;
    } catch (e) {}
  }

  const quality = QUALITY_BY_TYPE[mediaType] || 'high';
  const startedAt = Date.now();
  try {
    setState(originalKey, {
      key: originalKey, type: mediaType, status: 'downloading', role, uri: effectiveUri || null, originalUri: track?.uri || null, title: track?.title || '', fileSize: 0, error: null, audioSource: audioResolved || null, streamUrl: null, expiresAt: null, obtainedAt: null,
    });

    // STREAMING: pré-busca apenas a URL direta + metadados. Nenhum arquivo de
    // áudio/vídeo é baixado; o ExoPlayer busca os bytes sob demanda.
    const result = await getStreamUrl(effectiveUri, mediaType, { quality, trackMeta: track });

    if (!result?.success || !result.url) {
      if (result?.code === 'CANCELLED') { setState(originalKey, { status: 'cancelled' }); return 'cancelled'; }
      setState(originalKey, { status: 'error', error: result?.error || 'Falha no prefetch.' });
      consecutiveErrors += 1;
      return 'error';
    }

    consecutiveErrors = 0;
    const format = result.format || {};
    setState(originalKey, {
      status: 'ready',
      role,
      displayRole,
      fileSize: 0,
      filePath: null,
      streamUrl: result.url,
      headers: result.headers || null,
      obtainedAt: result.obtainedAt || startedAt,
      expiresAt: result.expiresAt || getUrlExpiryMs(result.url),
      ext: format.ext || result.ext || '',
      mimeType: format.mime_type || result.mimeType || '',
      fromCache: result.fromCache === true,
      latencyMs: Date.now() - startedAt,
    });
    return 'ready';
  } catch (error) {
    consecutiveErrors += 1;
    setState(originalKey, { status: 'error', error: error?.message || 'Exceção.' });
    return 'error';
  }
}

async function runWindow(session, tasks) {
  if (!tasks.length || !enabled) return;
  for (const task of tasks) {
    if (session !== activeSession || !enabled || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS || totalCachedBytes() >= MAX_CACHE_BYTES) break;
    runningTask = task;
    const offsetForDisplay = task.role === 'ATUAL' ? 0 : Number(String(task.role).replace(/\D/g, '')) || 0;
    const outcome = await prepareTask(task.track, task.mediaType, task.role, roleDisplayLabel(offsetForDisplay));
    runningTask = null;
    if (outcome === 'cancelled') break;
    if (outcome === 'error' && consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) break;
  }
}

function buildWindowTasks(queue, currentIndex, mediaType) {
  const playbackType = mediaType === 'video' ? 'video' : 'audio';
  const otherType = playbackType === 'video' ? 'audio' : 'video';
  const tasks = [];
  const seen = new Set();

  const addTask = (track, type, role) => {
    if (!track) return; // CORREÇÃO AQUI: removido !track.uri. Músicas não resolvidas agora entram na fila.
    const key = taskKey(track, type);
    if (seen.has(key)) return;
    const current = states.get(key);
    if (current?.status === 'downloading') return;
    if (current?.status === 'ready' && !isStreamExpired(current)) return;
    seen.add(key);
    tasks.push({ track, mediaType: type, role });
  };

  const current = queue[currentIndex];
  if (current && Number.isFinite(currentIndex)) { // CORREÇÃO AQUI
    addTask(current, playbackType, taskRoleLabel(0));
    addTask(current, otherType, taskRoleLabel(0));
  }

  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const track = queue[currentIndex + offset];
    if (!track) continue; // CORREÇÃO AQUI
    const role = taskRoleLabel(offset);
    addTask(track, playbackType, role);
    addTask(track, otherType, role);
  }
  return tasks;
}

export function schedulePrefetch({ queue = [], currentIndex = 0, mediaType = 'audio' } = {}) {
  if (!enabled || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS || !Array.isArray(queue) || !queue.length) return;
  const current = queue[currentIndex];
  if (current) identifyTrackCentral(current).catch(() => {});
  
  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const aheadTrack = queue[currentIndex + offset];
    if (aheadTrack) identifyTrackCentral(aheadTrack).catch(() => {});
    if (aheadTrack?.title || aheadTrack?.uri) prefetchLyricsForTrack(aheadTrack).catch(() => {});
  }

  const session = ++activeSession;
  pruneStaleStates(queue, currentIndex);
  const tasks = buildWindowTasks(queue, currentIndex, mediaType);
  
  if (!tasks.length) return;
  runWindow(session, tasks).catch(() => {});
}

export function cancelPrefetch() { activeSession += 1; }

export function clearPrefetchState(track, mediaType = 'audio') {
  const key = taskKey(track, mediaType);
  const state = states.get(key);
  if (state && (state.status === 'ready' || state.status === 'error')) { removeState(key); return true; }
  return false;
}

export function clearAllPrefetchStates() { activeSession += 1; states.clear(); notify(); }

export default { schedulePrefetch, cancelPrefetch, getPrefetchStates, getPrefetchState, isPrefetched, getPrefetchedStream, onPrefetchChange, clearPrefetchState, clearAllPrefetchStates, setPrefetchEnabled };
