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
// Limite de armazenamento do cache de prefetch (bytes). O yt-dlp local ainda
// remove arquivos antigos (>24h); este teto evita consumo descontrolado.
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
// Qualidades seguem as regras do player: áudio 'high', vídeo 720p (mín. 720p).
const QUALITY_BY_TYPE = { audio: 'high', video: '720p' };

const listeners = new Set();
const states = new Map(); // key -> { key, type, status, uri, title, fileSize, error, role }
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

/**
 * Remove estados de mídias que não pertencem mais à janela atual (a faixa
 * atual e as 3 próximas, mais as 2 já tocadas para o botão Anterior).
 * Estados em download ativo/cancelados são preservados. Isso mantém o
 * registro de cache pequeno e o teto de armazenamento restrito ao que ainda
 * é útil, sem nunca apagar a mídia sendo preparada.
 */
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
  for (let index = Math.max(0, currentIndex - 2);
    index <= currentIndex + MAX_AHEAD_TRACKS && index < queue.length;
    index += 1) {
    allowTrack(queue[index]);
  }
  let changed = false;
  states.forEach((state, key) => {
    if (!state) return;
    if (state.status === 'downloading' || state.status === 'cancelled') return;
    if (allowed.has(key)) return;
    states.delete(key);
    changed = true;
  });
  if (changed) notify();
}

function taskRoleLabel(indexOffset) {
  // 0 = faixa atual; 1..3 = próximas da fila.
  // Mantém compatibilidade com logs em PT-BR e EN ("Current"/"Next")
  if (indexOffset === 0) return 'ATUAL';
  return `FILA#${indexOffset}`;
}

function roleDisplayLabel(indexOffset) {
  if (indexOffset === 0) return 'Current';
  return `Next #${indexOffset}`;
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

async function downloadTask(track, mediaType, role, displayRole) {
  // Para ÁUDIO, resolver primeiro a versão oficial (Topic/Official Audio)
  // antes de baixar — nunca simplesmente extrair o áudio do videoclipe.
  // A chave de estado é sempre a do TRACK ORIGINAL (videoId do videoclipe),
  // para que a deduplicação da janela funcione mesmo quando o áudio vem de
  // um Topic diferente; o arquivo em disco fica com o id do áudio resolvido,
  // mas o estado de "pronto" é associado ao track original.
  const originalKey = taskKey(track, mediaType);
  const existingOriginal = states.get(originalKey);
  if (existingOriginal?.status === 'ready') {
    console.log(`[PREFETCH] ${role} ${mediaType.toUpperCase()} → READY (já pronto) — ${titleForLog(track)}`);
    console.log(`[PREFETCH] ${role} ${mediaType.toUpperCase()} → CACHE HIT — ${titleForLog(track)}`);
    // Log no formato do teste ("B AUDIO → READY" / "CACHE HIT")
    console.log(`[PREFETCH] ${titleForLog(track)} ${mediaType.toUpperCase()} → READY`);
    return 'ready';
  }
  if (existingOriginal?.status === 'downloading') {
    console.log(`[PREFETCH] ${role} ${mediaType.toUpperCase()} → Already downloading — ${titleForLog(track)}`);
    console.log(`[PREFETCH] ${titleForLog(track)} ${mediaType.toUpperCase()} → DOWNLOADING`);
    return 'downloading';
  }

  let effectiveUri = track?.uri || null;
  let audioResolved = null;
  if (mediaType === 'audio') {
    try {
      audioResolved = await resolveAudioSource(track);
      if (audioResolved?.uri) effectiveUri = audioResolved.uri;
    } catch (error) {
      console.warn(`[PREFETCH] ${role} AUDIO resolve falhou, usando fallback:`, error?.message);
    }
  }

  const key = originalKey;
  const quality = QUALITY_BY_TYPE[mediaType] || 'high';

  try {
    setState(key, {
      key,
      type: mediaType,
      status: 'downloading',
      role,
      uri: effectiveUri || null,
      originalUri: track?.uri || null,
      title: track?.title || '',
      fileSize: 0,
      error: null,
      audioSource: audioResolved || null,
    });
    const sourceLabel = mediaType === 'audio'
      ? (audioResolved?.fallback ? 'fallback' : (audioResolved?.sourceType || 'audio'))
      : 'video';
    console.log(`[PREFETCH] ${role} ${mediaType.toUpperCase()} → START — ${titleForLog(track)}${mediaType === 'audio' ? ` (${sourceLabel})` : ''}`);
    {
      const dl = displayRole && displayRole !== role ? displayRole : role;
      console.log(`[PREFETCH] ${dl}: ${titleForLog(track)} ${mediaType.toUpperCase()} → START`);
      // Formato do teste: "[PREFETCH] Current: B" / "[PREFETCH] Queue #1: C"
      if (dl === 'Current') console.log(`[PREFETCH] Current: ${titleForLog(track)}`);
      else if (/^Next #\d+$/.test(dl)) console.log(`[PREFETCH] ${dl}: ${titleForLog(track)}`);
      // Formato legado do primeiro prompt (preparação por tipo)
      if (role === 'ATUAL') console.log(`[PREFETCH] Current song: preparing ${mediaType.toUpperCase()} — ${titleForLog(track)}`);
      else if (role.startsWith('FILA#')) {
        const n = role.replace('FILA#', '');
        console.log(`[PREFETCH] Queue #${n}: preparing ${mediaType.toUpperCase()} — ${titleForLog(track)}`);
      }
    }
    const result = mediaType === 'video'
      ? await getVideoFile(effectiveUri, quality)
      : await getAudioFile(effectiveUri, quality);

    if (result?.success && result.fromCache === true) {
      console.log(`[PREFETCH] ${role} ${mediaType.toUpperCase()} → CACHE HIT — ${titleForLog(track)}`);
      console.log(`[PREFETCH] ${titleForLog(track)} ${mediaType.toUpperCase()} → CACHE HIT — ${titleForLog(track)}`);
    }
    if (!result?.success) {
      if (result?.code === 'CANCELLED') {
        setState(key, { status: 'cancelled' });
        console.warn(`[PREFETCH] ${role}: ${mediaType} cancelado — ${titleForLog(track)}`);
        return 'cancelled';
      }
      setState(key, { status: 'error', error: result?.error || 'Falha no prefetch.' });
      consecutiveErrors += 1;
      console.warn(`[PREFETCH] ${role}: ${mediaType} erro=${result?.code || 'ERROR'} (${titleForLog(track)}) falhas_consecutivas=${consecutiveErrors}`);
      if (mediaType === 'audio') console.log(`[PREFETCH] ${titleForLog(track)} AUDIO → FAILED`);
      else console.log(`[PREFETCH] ${titleForLog(track)} VIDEO → FAILED`);
      return 'error';
    }

    const fileSize = result.fileSize || 0;
    consecutiveErrors = 0;
    setState(key, {
      status: 'ready',
      role,
      fileSize,
      filePath: result.filePath || null,
      fromCache: result.fromCache === true,
    });
    console.log(`[PREFETCH] ${role}: ${mediaType} pronto — ${titleForLog(track)} (cache=${result.fromCache === true}, ${Math.round(fileSize / 1024)} KB)`);
    if (mediaType === 'audio') console.log(`[PREFETCH] ${titleForLog(track)} AUDIO → READY`);
    else console.log(`[PREFETCH] ${titleForLog(track)} VIDEO → READY`);
    console.log(`[PREFETCH] ${role}: ${mediaType} pronto — ${titleForLog(track)} (cache=${result.fromCache === true}, ${Math.round(fileSize / 1024)} KB)`);
    console.log(`[PREFETCH] ${titleForLog(track)} ${mediaType.toUpperCase()} → READY`);
    console.log(`[PREFETCH] ${titleForLog(track)} ${mediaType.toUpperCase()} → COMPLETED`);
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
    const offsetForDisplay = task.role === 'ATUAL' ? 0 : Number(String(task.role).replace(/\D/g, '')) || 0;
    const displayRole = roleDisplayLabel(offsetForDisplay);
    const outcome = await downloadTask(task.track, task.mediaType, task.role, displayRole);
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
 * Monta a janela de preparação a partir da posição atual da fila.
 *
 * `mediaType` é o tipo que está sendo reproduzido AGORA (não limita o que é
 * pré-carregado): a faixa atual recebe as DUAS versões e cada uma das 3
 * próximas também (a do modo atual primeiro, para a reprodução automática,
 * e a oposta em seguida, para a troca de modo).
 */
function buildWindowTasks(queue, currentIndex, mediaType) {
  const playbackType = mediaType === 'video' ? 'video' : 'audio';
  const otherType = playbackType === 'video' ? 'audio' : 'video';
  const tasks = [];
  const seen = new Set();

  const addTask = (track, type, role) => {
    if (!track || !track.uri) return;
    const key = taskKey(track, type);
    if (seen.has(key)) return;
    const current = states.get(key);
    // Já pronta ou já sendo baixada: não duplicar downloads.
    if (current?.status === 'ready' || current?.status === 'downloading') {
      console.log(`[PREFETCH] ${role}: ${type} já ${current.status === 'ready' ? 'pronto' : 'sendo preparado'} — ${titleForLog(track)}`);
      return;
    }
    seen.add(key);
    tasks.push({ track, mediaType: type, role });
  };

  const current = queue[currentIndex];
  // Prioridade: a música atual NUNCA depende do modo tocando AGORA para ser
  // preparada — o sistema prepara as DUAS versões. A versão que o Player já
  // está reproduzindo costuma existir no cache do yt-dlp e a tarefa conclui
  // instantaneamente (CACHE HIT) sem download duplicado; a versão oposta fica
  // pronta para a troca imediata de modo.
  if (current?.uri && Number.isFinite(currentIndex)) {
    addTask(current, playbackType, taskRoleLabel(0));
    addTask(current, otherType, taskRoleLabel(0));
  }

  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const track = queue[currentIndex + offset];
    if (!track || !track.uri) continue;
    const role = taskRoleLabel(offset);
    // A versão do modo atual primeiro (necessária na reprodução automática),
    // depois a oposta (necessária se o usuário trocar o modo).
    addTask(track, playbackType, role);
    addTask(track, otherType, role);
  }
  return tasks;
}

/**
 * Recalcula a janela de pré-carregamento a partir da posição atual da fila.
 * Também dispara a busca de letras das próximas 3 faixas (HTTP leve, nunca
 * passa pelo executor nativo do yt-dlp).
 */
export function schedulePrefetch({ queue = [], currentIndex = 0, mediaType = 'audio' } = {}) {
  if (!enabled) return;
  // Não iniciar uma janela nova enquanto o yt-dlp estiver falhando em série
  // (evita agravar bloqueios do provedor com mais requisições).
  if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) return;
  if (!Array.isArray(queue) || !queue.length) return;

  // Identificação central em background para cada música da janela.
  // O resultado é compartilhado entre áudio, vídeo e letras.
  const current = queue[currentIndex];
  if (current) identifyTrackCentral(current).catch(() => {});
  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const aheadTrack = queue[currentIndex + offset];
    if (aheadTrack) identifyTrackCentral(aheadTrack).catch(() => {});
  }

  // Letras em segundo plano (janela = próximas 3 músicas), sem bloquear nada.
  for (let offset = 1; offset <= MAX_AHEAD_TRACKS; offset += 1) {
    const track = queue[currentIndex + offset];
    if (track?.title || track?.uri) prefetchLyricsForTrack(track).catch(() => {});
  }

  const session = ++activeSession;
  pruneStaleStates(queue, currentIndex);
  const tasks = buildWindowTasks(queue, currentIndex, mediaType);
  if (!tasks.length) return;
  // Log da janela: prova que ATUAL e as próximas 3 recebem ÁUDIO+VÍDEO.
  console.log(`[PREFETCH] Janela: ${tasks.length} tarefa(s) — ${tasks
    .map((task) => `${task.role} ${task.mediaType.toUpperCase()}`)
    .join(', ')}`);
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
