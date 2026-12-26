/**
 * Per-task error backoff and the global prefetch circuit breaker,
 * split out of prefetchService.js unchanged.
 */
import { logEvent } from './diagnosticsService';

// Per-task error backoff. An antibot/auth refusal (Next tracks
// answering INNERTUBE_PROVIDER_BLOCKED while the current track's own
// extraction succeeds) must not be re-extracted on every window
// scheduling and every 12s window retry: that burst is what keeps
// the block hot. The task waits, doubling per consecutive failure;
// when the track actually becomes current, playback extraction is a
// fresh top-level ladder and never waits on this backoff, so
// autoplay does not depend on prefetch recovering first.
const BLOCKED_BACKOFF_MS = 60 * 1000;
const ERROR_BACKOFF_MS = 20 * 1000;
export const MAX_BACKOFF_MS = 5 * 60 * 1000;
// Pause before the NEXT task after a blocked/auth refusal, so one
// refused track does not instantly drag the following ones into the
// same antibot answer.
export const BLOCKED_COOLDOWN_MS = 3000;
export const BLOCKED_CODES = new Set(['INNERTUBE_PROVIDER_BLOCKED', 'INNERTUBE_AUTH_REQUIRED']);
// Global circuit breaker: one PROVIDER_BLOCKED/AUTH refusal stops
// ALL prefetch extraction for 5 minutes. Per-task backoff alone
// still walked the window extracting every following track into
// the same antibot answer (and kept it hot). Playback extraction
// is never gated by this -- only prefetch.
const CIRCUIT_BREAKER_MS = 5 * 60 * 1000;
let circuitBreakerUntil = 0;
let circuitBreakerCode = null;

export function tripCircuitBreaker(code) {
  if (!BLOCKED_CODES.has(code)) return;
  circuitBreakerUntil = Date.now() + CIRCUIT_BREAKER_MS;
  circuitBreakerCode = code;
  logEvent('PREFETCH', 'Circuito de pré-carga aberto por bloqueio do provedor', {
    level: 'warn',
    detail: { code, retryInMs: CIRCUIT_BREAKER_MS },
  });
}

export function circuitBreakerRemainingMs() {
  return Math.max(0, circuitBreakerUntil - Date.now());
}

export function getCircuitBreakerCode() {
  return circuitBreakerCode;
}

export function resetCircuitBreaker() {
  circuitBreakerUntil = 0;
  circuitBreakerCode = null;
}

export function backoffFor(code, errorCount) {
  const base = BLOCKED_CODES.has(code) ? BLOCKED_BACKOFF_MS : ERROR_BACKOFF_MS;
  return Math.min(MAX_BACKOFF_MS, base * (2 ** Math.max(0, errorCount - 1)));
}

export function errorPatch(previous, code, category) {
  const errorCount = (Number(previous?.errorCount) || 0) + 1;
  return {
    errorCode: code || 'UNKNOWN',
    errorCategory: category || null,
    errorCount,
    errorAt: Date.now(),
    retryAfterAt: Date.now() + backoffFor(code, errorCount),
  };
}
