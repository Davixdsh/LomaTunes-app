/**
 * PrefetchService - LomaTunes Mobile
 *
 * Pré-carrega em segundo plano as próximas mídias da fila enquanto a mídia
 * atual toca, mantendo uma janela de até 3 mídias preparadas.
 *
 * Regras:
 *  - A reprodução atual nunca espera o prefetch (o download começa depois que
 *    a faixa atual já está tocando).
 *  - Concorrência limitada: o módulo nativo yt-dlp executa UMA requisição por
 *    vez (qualquer nova requisição substitui a anterior), então o prefetch é
 *    serializado no JavaScript.
 *  - Nunca duplica downloads: cada mídia tem um estado e só entra na janela
 *    quando ainda não está pronta.
 *  - Mudou de música: a janela é recalculada a partir da nova posição e as
 *    tarefas antigas são descartadas.
 *  - Falha em uma mídia não interrompe as demais nem a reprodução.
 */

import { getAudioFile, getVideoFile } from './mediaService';
import { getVideoId } from './artistService';

const MAX_WINDOW = 3;
// Limite de armazenamento do cache de prefetch (bytes). O yt-dlp local ainda
// remove arquivos antigos (>24h); este teto evita consumo descontrolado.
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
// Qualidades seguem as regras do player: áudio 'high', vídeo 720p (mín. 720p).
const QUALITY_BY_TYPE = { audio: 'high', video: '720p' };

const listeners = new Set();
const states = new Map(); // key -> { key, type, status, uri, title, fileSize, error }
let activeSession = 0;
let runningTask = null;
let enabled = true;
// Falhas consecutivas do yt-dlp (ex.: provedor restringindo a rede) indicam
// que novos downloads provavelmente também falharão. Após 2 erros seguidos o
// prefetch para de disparar requisições até que o Player/uso manual volte a
// obter sucesso (resetado por qualquer download concluído).
let consecutiveErrors = 0;
const MAX_CONSECUTIVE_ERRORS = 2;

function taskKey(track, mediaType) {
  const videoId = getVideoId(track);
  const idPart = videoId || track?.id || track?.uri || track?.title || 'unknown';
  return `${mediaType}:${idPart}`;
}

function notify() {
  const snapshot = getPrefetchStates();
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch (error) {
      console.warn('[PrefetchService] Erro em listener:', error?.message);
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
  return state?.status === 'ready';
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

async function downloadTask(track, mediaType) {
  const key = taskKey(track, mediaType);
  const quality = QUALITY_BY_TYPE[mediaType] || 'high';
  try {
    setState(key, {
      key,
      type: mediaType,
      status: 'downloading',
      uri: track?.uri || null,
      title: track?.title || '',
      fileSize: 0,
      error: null,
    });
    const result = mediaType === 'video'
      ? await getVideoFile(track.uri, quality)
      : await getAudioFile(track.uri, quality);

    if (!result?.success) {
      if (result?.code === 'CANCELLED') {
        // Substituída por uma nova requisição (ex.: Player iniciou o download
        // da mídia atual). O estado vira 'cancelled' e a janela para — nunca
        // disparar a próxima tarefa, senão ela cancelaria o carregamento em
        // andamento (o módulo nativo aceita UMA requisição por vez).
        setState(key, { status: 'cancelled' });
        console.warn(`[PREFETCH] ${mediaType} cancelado: ${titleForLog(track)}`);
        return 'cancelled';
      }
      setState(key, { status: 'error', error: result?.error || 'Falha no prefetch.' });
      consecutiveErrors += 1;
      console.warn(`[PREFETCH] ${mediaType} erro: ${result?.code || 'ERROR'} (${titleForLog(track)}) falhas_consecutivas=${consecutiveErrors}`);
      return 'error';
    }

    const fileSize = result.fileSize || 0;
    consecutiveErrors = 0;
    setState(key, {
      status: 'ready',
      fileSize,
      filePath: result.filePath || null,
      fromCache: result.fromCache === true,
    });
    console.log(`[PREFETCH] ${mediaType} pronto: ${titleForLog(track)} (cache=${result.fromCache === true}, ${Math.round(fileSize / 1024)} KB)`);
    return 'ready';
  } catch (error) {
    console.warn('[PrefetchService] Exceção no prefetch:', error?.message);
    consecutiveErrors += 1;
    setState(key, { status: 'error', error: error?.message || 'Exceção no prefetch.' });
    return 'error';
  }
}

function titleForLog(track) {
  const title = String(track?.title || '').trim();
  return title ? (title.length > 40 ? `${title.slice(0, 40)}…` : title) : (track?.id || track?.uri || 'sem-título');
}

async function runWindow(session, tasks) {
  if (!tasks.length || !enabled) return;
  for (const task of tasks) {
    if (session !== activeSession || !enabled) break;
    // Não continuar tentando enquanto o yt-dlp está falhando repetidamente
    // (ex.: provedor restringindo): cada tentativa nova só aumenta o bloqueio.
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      console.warn(`[PrefetchService] Pausando prefetch após ${consecutiveErrors} erros consecutivos.`);
      break;
    }
    // Respeita o teto de armazenamento antes de iniciar mais downloads.
    if (totalCachedBytes() >= MAX_CACHE_BYTES) {
      console.warn('[PrefetchService] Cache cheio; pausando novos downloads.');
      break;
    }
    runningTask = task;
    const outcome = await downloadTask(task.track, task.mediaType);
    runningTask = null;
    // Tarefa substituída/cancelada (ex.: o Player começou a carregar a mídia
    // atual): PARAR a janela inteira. Disparar a próxima tarefa agora criaria
    // uma nova requisição nativa, que cancelaria o carregamento do Player no
    // meio do download (o executor nativo é único).
    if (outcome === 'cancelled') break;
    // Erros consecutivos suficientes também encerram a janela (anti-hammer).
    if (outcome === 'error' && consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) break;
  }
}

/**
 * Recalcula a janela de prefetch a partir da posição atual da fila.
 * As 3 próximas mídias (na frente da atual) são preparadas em ordem.
 */
export function schedulePrefetch({ queue = [], currentIndex = 0, mediaType = 'audio' } = {}) {
  if (!enabled) return;
  // Não iniciar uma janela nova enquanto o yt-dlp estiver falhando em série
  // (evita agravar bloqueios do provedor com mais requisições).
  if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) return;
  if (!Array.isArray(queue) || !queue.length) return;

  const session = ++activeSession;
  const tasks = [];

  for (let offset = 1; offset <= MAX_WINDOW; offset += 1) {
    const track = queue[currentIndex + offset];
    if (!track || !track.uri) continue;
    const key = taskKey(track, mediaType);
    const current = states.get(key);
    // Já pronta ou já sendo baixada: não duplicar.
    if (current?.status === 'ready' || current?.status === 'downloading') continue;
    tasks.push({ track, mediaType });
  }

  if (!tasks.length) return;
  // Executa sem bloquear a UI/reprodução.
  runWindow(session, tasks).catch(() => {});
}

/**
 * Cancela a janela atual de prefetch (ao sair do Player, mudar de fila, etc.).
 */
export function cancelPrefetch() {
  activeSession += 1;
  // O estado fica 'cancelled' apenas quando a requisição nativa realmente
  // estava em andamento; estados prontos são mantidos como cache útil.
}

/** Remove o estado/registro de uma mídia específica (ex.: removida da fila). */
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
  activeSession += 1;
  states.clear();
  notify();
}

export default {
  schedulePrefetch,
  cancelPrefetch,
  getPrefetchStates,
  getPrefetchState,
  isPrefetched,
  onPrefetchChange,
  clearPrefetchState,
  clearAllPrefetchStates,
  setPrefetchEnabled,
};
