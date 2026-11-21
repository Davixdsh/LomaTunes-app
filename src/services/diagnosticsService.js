/**
 * DiagnosticsService - LomaTunes Mobile
 *
 * Sistema único de logs/diagnóstico usado por busca, identificação de versão,
 * yt-dlp, streaming, player, prefetch e UI.
 *
 * Regras:
 *  - Durações SEMPRE medidas com fonte monotônica (`performance.now()`), nunca
 *    com `Date.now()` — o relógio de parede pode mudar (NTP/fuso) e produzir
 *    tempos negativos ou inflados.
 *  - Persistência local (AsyncStorage) com rotação: mantém no máximo
 *    MAX_ENTRIES registros, descartando os mais antigos.
 *  - Nunca registra tokens, cookies, credenciais ou URLs completas: consultas,
 *    tokens e parâmetros sensíveis são removidos; URLs viram origem + caminho.
 *  - Nunca lança: um erro de log jamais pode interromper reprodução/busca.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

export const DIAGNOSTIC_CATEGORIES = Object.freeze([
  'SEARCH',
  'CACHE',
  'REFRESH',
  'IDENTIFICATION',
  'YTDLP',
  'STREAMING',
  'PLAYER',
  'PREFETCH',
  'UI',
  'LYRICS',
]);

export const DIAGNOSTIC_LEVELS = Object.freeze(['info', 'success', 'warn', 'error']);

const STORAGE_KEY = '@lomatunes/diagnostic-logs/v1';
const MAX_ENTRIES = 500;
const MAX_TEXT_CHARS = 400;
const MAX_DETAIL_ENTRIES = 16;
const PERSIST_DELAY_MS = 1200;
const NOTIFY_DELAY_MS = 120;

let entries = [];
let loadedFromStorage = false;
let loadPromise = null;
let persistTimer = null;
let notifyTimer = null;
let entryCounter = 0;
const listeners = new Set();

// ---------------------------------------------------------------------------
// Relógio monotônico
// ---------------------------------------------------------------------------

const monotonicNow = (() => {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.performance &&
        typeof globalThis.performance.now === 'function') {
      return () => globalThis.performance.now();
    }
  } catch (_) {
    // Cai no fallback abaixo.
  }
  // Fallback: Date.now() não é monotônico, mas é o único relógio disponível em
  // runtimes muito antigos. O importante é nunca misturar as duas fontes numa
  // mesma duração (startedAt e elapsed usam SEMPRE esta função).
  return () => Date.now();
})();

/** Instante monotônico em ms — use para medir durações. */
export function monotonicNowMs() {
  return monotonicNow();
}

/** Duração em ms desde um instante obtido por monotonicNowMs(). */
export function elapsedSince(startedAt) {
  const value = Number(startedAt);
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.round(monotonicNow() - value));
}

// ---------------------------------------------------------------------------
// Sanitização (nunca vazar credenciais/URLs completas)
// ---------------------------------------------------------------------------

const SENSITIVE_WORDS = [
  'token', 'cookie', 'authorization', 'password', 'senha', 'secret',
  'credential', 'signature', 'apikey', 'api_key', 'account', 'bearer',
];

function isSensitiveKey(key) {
  const lower = String(key || '').toLowerCase();
  if (!lower) return false;
  if (lower === 'key' || lower === 'auth' || lower === 'sig') return true;
  return SENSITIVE_WORDS.some((word) => lower.includes(word));
}

/** Mantém apenas origem + caminho curto da URL (sem query/hash/assinatura). */
export function redactUrl(value) {
  if (typeof value !== 'string') return value;
  const match = value.match(/^(https?:\/\/[^\s/?#]+)([^\s?#]*)/i);
  if (!match) return value;
  const origin = match[1].replace(/^(https?:\/\/)[^/@]+@/i, '$1');
  const path = match[2] && match[2] !== '/' ? match[2].slice(0, 60) : '';
  const rest = value.slice(match[0].length);
  return `${origin}${path}${/[?#]/.test(rest) ? '?…' : ''}`;
}

function sanitizeText(value) {
  if (value == null) return '';
  let text = typeof value === 'string' ? value : String(value);
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => redactUrl(url));
  text = text.replace(/\b(token|cookie|password|authorization|api_key|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');
  if (text.length > MAX_TEXT_CHARS) text = `${text.slice(0, MAX_TEXT_CHARS)}…`;
  return text;
}

function sanitizeDetail(detail, depth = 0) {
  if (detail == null) return null;
  if (depth > 2) return '[…]';
  if (typeof detail === 'string') return sanitizeText(detail);
  if (typeof detail === 'number' || typeof detail === 'boolean') return detail;
  if (Array.isArray(detail)) {
    return detail.slice(0, 12).map((item) => sanitizeDetail(item, depth + 1));
  }
  if (typeof detail === 'object') {
    const result = {};
    Object.keys(detail).slice(0, MAX_DETAIL_ENTRIES).forEach((key) => {
      if (isSensitiveKey(key)) {
        result[key] = '[redacted]';
        return;
      }
      result[key] = sanitizeDetail(detail[key], depth + 1);
    });
    return result;
  }
  return sanitizeText(String(detail));
}

// ---------------------------------------------------------------------------
// Normalização / persistência
// ---------------------------------------------------------------------------

function normalizeCategory(category) {
  const name = String(category || '').toUpperCase();
  if (name === 'STREAM') return 'STREAMING';
  return DIAGNOSTIC_CATEGORIES.includes(name) ? name : 'UI';
}

function pad(value, size = 2) {
  return String(value).padStart(size, '0');
}

function formatClock(date) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function normalizeStoredEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const at = Number(entry.at) || Date.now();
  const date = new Date(at);
  return {
    id: String(entry.id || `${at.toString(36)}-stored-${++entryCounter}`),
    at,
    time: String(entry.time || formatClock(date)),
    category: normalizeCategory(entry.category),
    level: DIAGNOSTIC_LEVELS.includes(entry.level) ? entry.level : 'info',
    message: sanitizeText(entry.message),
    durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : null,
    detail: sanitizeDetail(entry.detail),
  };
}

function trimEntries() {
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(entries.length - MAX_ENTRIES);
  }
}

function ensureLoaded() {
  if (loadedFromStorage) return Promise.resolve();
  if (!loadPromise) {
    loadPromise = AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        if (!raw) return;
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch (_) {
          return;
        }
        const stored = Array.isArray(parsed?.entries)
          ? parsed.entries
          : Array.isArray(parsed) ? parsed : [];
        if (!stored.length) return;
        const existingIds = new Set(entries.map((item) => item.id));
        const restored = stored
          .map(normalizeStoredEntry)
          .filter((item) => item && !existingIds.has(item.id));
        entries = [...restored, ...entries];
        trimEntries();
      })
      .catch(() => {})
      .finally(() => {
        loadedFromStorage = true;
        emitChange();
      });
  }
  return loadPromise;
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    ensureLoaded()
      .then(() => AsyncStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ version: 1, savedAt: Date.now(), entries })
      ))
      .catch((error) => { console.warn('[Diagnostics] Storage operation failed', error?.name || 'Error'); });
  }, PERSIST_DELAY_MS);
}

function emitChange() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    const snapshot = { count: entries.length };
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (_) {
        // Um listener com erro não pode derrubar o diagnóstico.
      }
    });
  }, NOTIFY_DELAY_MS);
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Registra uma entrada de diagnóstico.
 * @returns {object|null} entrada registrada
 */
export function logEvent(category, message, options = {}) {
  try {
    const now = new Date();
    const entry = {
      id: `${now.getTime().toString(36)}-${(++entryCounter).toString(36)}`,
      at: now.getTime(),
      time: formatClock(now),
      category: normalizeCategory(category),
      level: DIAGNOSTIC_LEVELS.includes(options.level) ? options.level : 'info',
      message: sanitizeText(message),
      durationMs: Number.isFinite(options.durationMs)
        ? Math.max(0, Math.round(options.durationMs))
        : null,
      detail: sanitizeDetail(options.detail),
    };
    entries.push(entry);
    trimEntries();
    ensureLoaded().then(schedulePersist).catch((error) => { console.warn('[Diagnostics] Storage operation failed', error?.name || 'Error'); });
    schedulePersist();
    emitChange();
    return entry;
  } catch (_) {
    return null;
  }
}

export const logInfo = (category, message, detail) =>
  logEvent(category, message, { level: 'info', detail });

export const logSuccess = (category, message, detail, durationMs) =>
  logEvent(category, message, { level: 'success', detail, durationMs });

export const logWarn = (category, message, detail, durationMs) =>
  logEvent(category, message, { level: 'warn', detail, durationMs });

export const logError = (category, message, detail, durationMs) =>
  logEvent(category, message, { level: 'error', detail, durationMs });

/**
 * Inicia uma operação medida. Duração usa relógio monotônico.
 *
 *   const op = startOperation('SEARCH', 'Busca "x"');
 *   op.success('resultados prontos', { count: 12 });
 *   op.fail('falhou', { code: 'YTDLP_TIMEOUT' });
 */
export function startOperation(category, message, options = {}) {
  const startedAt = monotonicNow();
  let finished = false;
  const id = options.operationId || `op-${Date.now().toString(36)}-${(++entryCounter).toString(36)}`;
  const detail = { ...(options.detail || {}), operationId: id };

  logEvent(category, message, { level: 'info', detail });

  const finish = (level, finalMessage, finalDetail) => {
    if (finished) return null;
    finished = true;
    return logEvent(category, finalMessage || message, {
      level,
      durationMs: elapsedSince(startedAt),
      detail: { ...detail, ...(finalDetail || {}), operationId: id },
    });
  };

  return {
    id,
    /** Duração parcial (ms) desde o início da operação. */
    elapsed: () => elapsedSince(startedAt),
    info: (text, extraDetail) => logEvent(category, text, { durationMs: elapsedSince(startedAt), detail: { ...detail, ...extraDetail } }),
    success: (text, extraDetail) => finish('success', text, extraDetail),
    warn: (text, extraDetail) => finish('warn', text, extraDetail),
    fail: (text, extraDetail) => finish('error', text, extraDetail),
  };
}

export function onDiagnosticsChange(callback) {
  if (typeof callback !== 'function') return () => {};
  listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Logs mais recentes primeiro. */
export function getLogs({ category = 'ALL', level = 'ALL', limit = MAX_ENTRIES } = {}) {
  const categoryName = category && category !== 'ALL' ? normalizeCategory(category) : null;
  const filtered = entries.filter((entry) => {
    if (categoryName && entry.category !== categoryName) return false;
    if (level && level !== 'ALL' && entry.level !== level) return false;
    return true;
  });
  const newestFirst = filtered.slice().reverse();
  return Number.isFinite(limit) ? newestFirst.slice(0, Math.max(0, limit)) : newestFirst;
}

export function getLogCount() {
  return entries.length;
}

/** Independent recent measurements, never summed as if from the same song. */
export function getPerformanceSummary(source = getLogs()) {
  const stages = [
    ['remoteSearch', 'Busca remota'],
    ['audioIdentification', 'Identificação de estúdio'],
    ['urlExtraction', 'Extração de URL (yt-dlp)'],
    ['audioBuffer', 'Buffer inicial de áudio'],
    ['audioStart', 'Total até iniciar áudio'],
  ];
  return stages.map(([stage, label]) => {
    const samples = source.filter(entry => entry.level === 'success' &&
      entry.detail?.performanceStage === (stage === 'audioBuffer' ? 'audioStart' : stage))
      .map(entry => stage === 'audioBuffer' ? entry.detail?.bufferMs : stage === 'audioIdentification' ? entry.detail?.identificationMs ?? entry.durationMs : entry.durationMs)
      .filter(value => Number.isFinite(value) && value >= 0).slice(0, 20);
    const sorted = [...samples].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length ? (sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2) : null;
    return { stage, label, lastMs: samples[0] ?? null, medianMs: median, count: samples.length };
  });
}

export function getDiagnosticsSnapshot() {
  return {
    count: entries.length,
    maxEntries: MAX_ENTRIES,
    categories: DIAGNOSTIC_CATEGORIES.slice(),
    lastError: [...entries].reverse().find((entry) => entry.level === 'error') || null,
  };
}

export async function clearLogs() {
  entries = [];
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  emitChange();
  try {
    await AsyncStorage.removeItem(STORAGE_KEY);
  } catch (_) {
    // Mesmo sem storage, a lista em memória já foi limpa.
  }
}

/** Recarrega do armazenamento (útil para "Atualizar" na tela de Perfil). */
export async function reloadLogs() {
  loadedFromStorage = false;
  loadPromise = null;
  // Preserve entries not yet flushed by the debounce timer.
  emitChange();
  await ensureLoaded();
  return entries.length;
}

function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs)) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(2)}s`;
}

export function formatLogLine(entry) {
  if (!entry) return '';
  const duration = formatDuration(entry.durationMs);
  const head = `[${entry.time}] ${entry.category} ${entry.level.toUpperCase()}`;
  const middle = duration ? ` (${duration})` : '';
  const detail = entry.detail && Object.keys(entry.detail).length
    ? ` | ${JSON.stringify(entry.detail)}`
    : '';
  return `${head}${middle} ${entry.message}${detail}`;
}

/** Texto completo (filtrado) pronto para copiar/compartilhar. */
export function getLogsText({ category = 'ALL', level = 'ALL' } = {}) {
  const list = getLogs({ category, level }).slice().reverse();
  const header = [
    'LomaTunes — Diagnóstico e Logs',
    `Gerado em ${new Date().toISOString()}`,
    `Filtro: ${category}${level !== 'ALL' ? ` • ${level}` : ''}`,
    `Registros: ${list.length}`,
    '',
  ].join('\n');
  return `${header}${list.map(formatLogLine).join('\n')}`;
}

// Carrega os logs persistidos assim que o módulo é importado, para a seção de
// diagnóstico do Perfil já abrir com o histórico completo.
ensureLoaded().catch((error) => { console.warn('[Diagnostics] Storage operation failed', error?.name || 'Error'); });

export default {
  DIAGNOSTIC_CATEGORIES,
  DIAGNOSTIC_LEVELS,
  monotonicNowMs,
  elapsedSince,
  redactUrl,
  logEvent,
  logInfo,
  logSuccess,
  logWarn,
  logError,
  startOperation,
  onDiagnosticsChange,
  getLogs,
  getLogCount,
  getDiagnosticsSnapshot,
  getLogsText,
  formatLogLine,
  clearLogs,
  reloadLogs,
};
