/**
 * PrefetchService - LomaTunes Mobile
  *
 * Pré-carrega em segundo plano a mídia da fila enquanto a música atual toca,
 * INDEPENDENTE do modo de reprodução escolhido pelo usuário. O modo (áudio ou
 * vídeo) decide o que toca AGORA; o pré-carregamento prepara as DUAS versões:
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
 *  - A reprodução atual nunca espera o prefetch (o download começa depois que
 *    a faixa atual já está tocando, com o módulo nativo livre).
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
import { getAudioFile, getVideoFile } from './mediaService';
import { getVideoId } from './artistService';
import { prefetchLyricsForTrack } from './lyricsService';
import { resolveAudioSource } from './audioSourceService';
import { identify as identifyTrackCentral } from './trackIdentificationService';

const MAX_AHEAD_TRACKS = 3;
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const QUALITY_BY_TYPE = { audio: 'high', video: '720p' };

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
export function isPrefetched(track, mediaType = 'audio') { return getPrefetchState(track, mediaType)?.status === 'ready'; }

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

async function downloadTask(track, mediaType, role, displayRole) {
  const originalKey = taskKey(track, mediaType);
  const existingOriginal = states.get(originalKey);

  if (existingOriginal?.status === 'ready') return 'ready';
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
  try {
    setState(originalKey, {
      key: originalKey, type: mediaType, status: 'downloading', role, uri: effectiveUri || null, originalUri: track?.uri || null, title: track?.title || '', fileSize: 0, error: null, audioSource: audioResolved || null,
    });
    
    const result = mediaType === 'video' ? await getVideoFile(effectiveUri, quality) : await getAudioFile(effectiveUri, quality);

    if (!result?.success) {
      if (result?.code === 'CANCELLED') { setState(originalKey, { status: 'cancelled' }); return 'cancelled'; }
      setState(originalKey, { status: 'error', error: result?.error || 'Falha no prefetch.' });
      consecutiveErrors += 1;
      return 'error';
    }

    consecutiveErrors = 0;
    setState(originalKey, { status: 'ready', role, fileSize: result.fileSize || 0, filePath: result.filePath || null, fromCache: result.fromCache === true });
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
    const outcome = await downloadTask(task.track, task.mediaType, task.role, roleDisplayLabel(offsetForDisplay));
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
    if (current?.status === 'ready' || current?.status === 'downloading') return;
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

export default { schedulePrefetch, cancelPrefetch, getPrefetchStates, getPrefetchState, isPrefetched, onPrefetchChange, clearPrefetchState, clearAllPrefetchStates, setPrefetchEnabled };
