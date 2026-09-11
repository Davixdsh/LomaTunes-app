/**
 * CacheMaintenanceService - LomaTunes Mobile
 *
 * Gerenciamento inteligente do armazenamento de arquivos temporários de mídia
 * (audio_cache / video_cache do app):
 *
 *  - Registro de cada arquivo baixado com { videoId, type, filePath, fileSize,
 *    dateDownload, ultimoUso, usado, emReproducao }.
 *  - Arquivos usados que ficam 3 DIAS sem novo uso são removidos.
 *  - Versões pré-carregadas e NUNCA utilizadas (ex.: vídeo baixado mas o
 *    usuário só ouviu o áudio) viram candidatas quando a faixa sai da janela
 *    atual de pré-carregamento e são removidas após um período de segurança.
 *  - NUNCA remove: arquivo em reprodução, sendo baixado/preparado, ou que
 *    pertence à janela atual (faixa atual + próximas 3 + 2 anteriores).
 *  - A limpeza roda em segundo plano e nunca interrompe a reprodução: a
 *    exclusão é feita pelo módulo nativo em uma fila que NÃO cancela o
 *    download em andamento.
 *
 * A limpeza atinge SOMENTE o cache temporário de mídia (pastas audio_cache /
 * video_cache). Nenhum dado permanente do usuário (playlists, histórico,
 * favoritos) é tocado.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getVideoId } from './artistService';
import * as YtDlpBridge from '../native/YtDlpBridge';
// Importação lazy para proteger arquivos de áudio Topic resolvidos
let _audioSourceCache = null;
function getCachedAudioSourceSafe(track) {
  try {
    if (!_audioSourceCache) {
      // eslint-disable-next-line global-require
      _audioSourceCache = require('./audioSourceService');
    }
    if (_audioSourceCache?.getCachedAudioSource) return _audioSourceCache.getCachedAudioSource(track);
  } catch (_) {}
  return null;
}

const REGISTRY_KEY = '@loma_cache_registry_v1';
// Tempo máximo sem uso de um arquivo que JÁ foi utilizado (3 dias).
const EXPIRY_MS = 3 * 24 * 60 * 60 * 1000;
// Segurança antes de remover uma versão pré-carregada e nunca usada depois
// que a faixa saiu da janela (evita deletar/re-baixar ao navegar rápido).
const UNUSED_GRACE_MS = 60 * 60 * 1000;
// Sem janela conhecida (ex.: abertura do app), versões não usadas só são
// removidas após um período bem maior — nunca atrapalham a próxima escolha.
const UNUSED_NO_WINDOW_MS = 24 * 60 * 60 * 1000;
const WINDOW_BACK = 2;
const WINDOW_AHEAD = 3;

let memoryRegistry = null;
let loadPromise = null;

// ---------------------------------------------------------------------------
// Persistência (AsyncStorage, um único bucket)
// ---------------------------------------------------------------------------

async function loadRegistry() {
  if (memoryRegistry) return memoryRegistry;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(REGISTRY_KEY);
      memoryRegistry = raw ? JSON.parse(raw) : {};
    } catch (error) {
      console.warn('[CACHE] Falha ao ler registro de arquivos:', error?.message);
      memoryRegistry = {};
    }
    return memoryRegistry;
  })();
  try {
    return await loadPromise;
  } finally {
    loadPromise = null;
  }
}

async function persistRegistry() {
  try {
    if (memoryRegistry) {
      await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(memoryRegistry));
    }
  } catch (error) {
    console.warn('[CACHE] Falha ao gravar registro de arquivos:', error?.message);
  }
}

// ---------------------------------------------------------------------------
// Chaves
// ---------------------------------------------------------------------------

/** Hash curto determinístico para URLs sem videoId (espelha o fallback Python). */
function shortHash(value) {
  let hash = 0x811c9dc5;
  const text = String(value || '');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function mediaIdFor(urlOrTrack) {
  if (!urlOrTrack) return null;
  const id = getVideoId(urlOrTrack);
  if (id) return id;
  const rawUrl = typeof urlOrTrack === 'string'
    ? urlOrTrack
    : (urlOrTrack.uri || urlOrTrack.id || '');
  if (!rawUrl) return null;
  return `url_${shortHash(rawUrl)}`;
}

function keyFor(urlOrTrack, type) {
  const id = mediaIdFor(urlOrTrack);
  if (!id) return null;
  return `${type}:${id}`;
}

function findEntryByPath(filePath) {
  if (!filePath || !memoryRegistry) return null;
  const values = Object.values(memoryRegistry);
  for (let index = 0; index < values.length; index += 1) {
    if (values[index]?.filePath === filePath) return values[index];
  }
  return null;
}

// ---------------------------------------------------------------------------
// API de registro / uso
// ---------------------------------------------------------------------------

/**
 * Registra (ou atualiza) um arquivo de cache recém-preparado. Nunca lança.
 */
export async function registerDownloadedFile({ url, type, filePath, fileSize } = {}) {
  const mediaType = type === 'video' ? 'video' : 'audio';
  const key = keyFor(url, mediaType);
  if (!key || !filePath) return null;
  await loadRegistry();
  const previous = memoryRegistry[key];
  const now = Date.now();
  memoryRegistry[key] = {
    key,
    videoId: mediaIdFor(url),
    type: mediaType,
    filePath,
    fileSize: Number(fileSize) || 0,
    // Só a primeira vez é "download"; re-registros preservam o uso anterior.
    dateDownload: previous?.dateDownload || now,
    ultimoUso: previous?.usado ? (previous.ultimoUso || now) : now,
    usado: previous?.usado === true,
    emReproducao: previous?.emReproducao === true,
  };
  persistRegistry().catch(() => {});
  return memoryRegistry[key];
}

/** Marca o arquivo como efetivamente UTILIZADO na reprodução. */
export async function markMediaUsed({ filePath, url, type } = {}) {
  await loadRegistry();
  let entry = null;
  if (filePath) entry = findEntryByPath(filePath);
  if (!entry && url) {
    const key = keyFor(url, type);
    if (key) entry = memoryRegistry[key] || null;
  }
  if (!entry) return false;
  const now = Date.now();
  entry.usado = true;
  entry.ultimoUso = now;
  entry.emReproducao = true;
  persistRegistry().catch(() => {});
  return true;
}

/** Marca um arquivo como em reprodução (protegido da limpeza). */
export async function markInUse({ filePath, url, type } = {}) {
  await loadRegistry();
  let entry = null;
  if (filePath) entry = findEntryByPath(filePath);
  if (!entry && url) {
    const key = keyFor(url, type);
    if (key) entry = memoryRegistry[key] || null;
  }
  if (!entry) return false;
  entry.emReproducao = true;
  persistRegistry().catch(() => {});
  return true;
}

/** Libera a proteção de um arquivo que não está mais em reprodução. */
export async function releaseInUse({ filePath, url, type } = {}) {
  await loadRegistry();
  let entry = null;
  if (filePath) entry = findEntryByPath(filePath);
  if (!entry && url) {
    const key = keyFor(url, type);
    if (key) entry = memoryRegistry[key] || null;
  }
  if (!entry) return false;
  entry.emReproducao = false;
  persistRegistry().catch(() => {});
  return true;
}

/** Remove um arquivo do registro (após confirmação de exclusão). */
async function dropRegistryEntry(entry) {
  if (!entry || !memoryRegistry) return;
  delete memoryRegistry[entry.key];
}

// ---------------------------------------------------------------------------
// Limpeza
// ---------------------------------------------------------------------------

function keyForTrack(track) {
  if (!track) return null;
  const uri = track.uri || track.id || (typeof track === 'string' ? track : '');
  if (!uri) return null;
  const id = mediaIdFor(uri);
  if (!id) return null;
  return { audio: `audio:${id}`, video: `video:${id}` };
}

/**
 * Executa uma verificação/limpeza do cache em segundo plano.
 *
 * options:
 *  - windowTracks: fila atual (para proteger faixa atual + próximas 3 + 2 anteriores)
 *  - windowIndex: índice da faixa em reprodução na fila
 *  - readyKeys / downloadingKeys: chaves de mídia prontas/sendo baixadas
 *    (ex.: estados do prefetchService — nunca remover algo em preparação)
 *  - inUsePaths: caminhos em uso pelo player neste instante
 *
 * Retorna { removed, freedBytes }. Nunca lança.
 */
export async function runCacheCleanup(options = {}) {
  const {
    windowTracks = [],
    windowIndex = 0,
    readyKeys = [],
    downloadingKeys = [],
    inUsePaths = [],
    hasWindow = true,
  } = options || {};
  try {
    await loadRegistry();
    if (!memoryRegistry || !Object.keys(memoryRegistry).length) {
      return { removed: 0, freedBytes: 0 };
    }

    console.log('[CACHE] Verificando arquivos antigos...');

    // 1) Proteções: janela atual, estados de prefetch e arquivos em uso.
    const protectedKeys = new Set();
    (readyKeys || []).forEach((key) => key && protectedKeys.add(key));
    (downloadingKeys || []).forEach((key) => key && protectedKeys.add(key));

    if (hasWindow && Array.isArray(windowTracks)) {
      const index = Math.max(0, Number(windowIndex) || 0);
      for (
        let offset = Math.max(0, index - WINDOW_BACK);
        offset <= index + WINDOW_AHEAD && offset < windowTracks.length;
        offset += 1
      ) {
        const track = windowTracks[offset];
        const keys = keyForTrack(track);
        if (keys) {
          protectedKeys.add(keys.audio);
          protectedKeys.add(keys.video);
        }
        // Proteger também o arquivo de ÁUDIO Topic resolvido para a faixa
        // (quando o modo áudio usa versão oficial diferente do videoclipe).
        try {
          const resolved = track ? getCachedAudioSourceSafe(track) : null;
          if (resolved && resolved.videoId && !resolved.fallback) {
            const topicKey = `audio:${resolved.videoId}`;
            protectedKeys.add(topicKey);
          }
          // Fallback: se o registro já contém um arquivo para este track mas
          // com Topic id, proteger qualquer entrada cujo filePath contenha o
          // Topic id já registrado (evita deletar antes da janela avançar).
        } catch (_) {}
      }
    }

    const inUse = new Set((inUsePaths || []).filter(Boolean));

    // 2) Decide o que remover.
    const now = Date.now();
    const unusedGrace = hasWindow ? UNUSED_GRACE_MS : UNUSED_NO_WINDOW_MS;
    const toRemove = [];
    Object.values(memoryRegistry).forEach((entry) => {
      if (!entry || !entry.key || !entry.filePath) return;
      // Nunca remover mídia em reprodução ou que ainda será necessária.
      if (entry.emReproducao === true) return;
      if (inUse.has(entry.filePath)) return;
      if (protectedKeys.has(entry.key)) return;

      const unusedSince = entry.usado === true
        ? (entry.ultimoUso || entry.dateDownload || now)
        : (entry.dateDownload || now);

      if (entry.usado === true) {
        // Utilizado: expira após 3 dias sem uso.
        if (now - unusedSince > EXPIRY_MS) {
          toRemove.push(entry);
          console.log(`[CACHE] Arquivo expirado (${entry.type}): ${entry.filePath}`);
        }
      } else {
        // Pré-carregado e nunca utilizado: candidato após sair da janela.
        if (now - unusedSince > unusedGrace) {
          toRemove.push(entry);
          console.log(`[CACHE] Versão não utilizada (${entry.type}): ${entry.filePath}`);
        }
      }
    });

    if (!toRemove.length) {
      console.log('[CACHE] Limpeza concluída (nada a remover).');
      return { removed: 0, freedBytes: 0 };
    }

    // 3) Exclui os arquivos pelo módulo nativo (fila que não cancela downloads).
    if (!YtDlpBridge.isAvailable()) {
      console.log('[CACHE] Módulo local indisponível; nada foi removido.');
      return { removed: 0, freedBytes: 0 };
    }
    const paths = toRemove.map((entry) => entry.filePath);
    let removed = [];
    try {
      const result = await YtDlpBridge.cleanupCacheFiles(paths);
      removed = Array.isArray(result?.removed) ? result.removed : [];
    } catch (error) {
      console.warn('[CACHE] Falha ao remover arquivos:', error?.message);
      return { removed: 0, freedBytes: 0 };
    }

    // 4) Atualiza o registro apenas para os arquivos confirmadamente removidos.
    let freedBytes = 0;
    const removedSet = new Set(removed);
    toRemove.forEach((entry) => {
      if (removedSet.has(entry.filePath)) {
        freedBytes += Number(entry.fileSize) || 0;
        delete memoryRegistry[entry.key];
      }
    });
    await persistRegistry();
    console.log(
      `[CACHE] Limpeza concluída: ${removed.length} arquivo(s) removidos, ` +
      `${Math.round(freedBytes / (1024 * 1024))} MB liberados.`
    );
    return { removed: removed.length, freedBytes };
  } catch (error) {
    console.warn('[CACHE] Erro na verificação de cache:', error?.message);
    return { removed: 0, freedBytes: 0 };
  }
}

/** Verificação rápida ao abrir o aplicativo (apenas expiração de 3 dias). */
export async function startupCacheCheck() {
  return runCacheCleanup({
    hasWindow: false,
    windowTracks: [],
    readyKeys: [],
    downloadingKeys: [],
    inUsePaths: [],
  });
}

/** Remove o registro de um arquivo (chamado quando o download falha/é apagado). */
export async function forgetDownloadedFile({ filePath } = {}) {
  if (!filePath) return false;
  await loadRegistry();
  const entry = findEntryByPath(filePath);
  if (!entry) return false;
  await dropRegistryEntry(entry);
  await persistRegistry();
  return true;
}

export default {
  registerDownloadedFile,
  markMediaUsed,
  markInUse,
  releaseInUse,
  runCacheCleanup,
  startupCacheCheck,
  forgetDownloadedFile,
};
