/**
 * Session circuit breaker for the videoclip route (Davi,
 * 2026-12-29): "se o primeiro videoclipe não conseguiu, não
 * ficar tentando nos outros -- é quase certeza que não vai
 * conseguir. Então todas as próximas já mudam para a versão
 * de áudio."
 *
 * After one DEFINITIVE clip failure (routes exhausted: 403 /
 * forbidden from the stream server, player load rejection or
 * timeout after the alternate route, provider blocked/auth),
 * the rest of the queue settles straight into the audio/studio
 * version: no new clip extraction, no clip prefetch, no
 * repeated notice per track. Transient network errors and
 * "no official counterpart" never trip it -- the next clip may
 * well work after those.
 *
 * In-memory only, never persisted: restarting the app rearms
 * it. A manual "ver videoclipe" click rearms it for one
 * attempt (a new definitive failure trips it again), a clip
 * that actually loads closes it, and a login/session change
 * rearms it -- the route that was refused anonymously may be
 * accepted with the account reserve/counterpart.
 */

const DEFINITIVE_CODES = new Set([
  'PLAYER_LOAD_ERROR',
  'PLAYER_LOAD_TIMEOUT',
  'PLAYER_FIRST_FRAME_TIMEOUT',
  'INNERTUBE_PROVIDER_BLOCKED',
  'INNERTUBE_AUTH_REQUIRED',
]);

const TRANSIENT_CODES = new Set([
  'STREAM_VIDEO_NOT_FOUND',
  'STREAM_VIDEO_SEARCH_ERROR',
  'CANCELLED',
  'SUPERSEDED',
  'NETWORK_ERROR',
  'WEBVIDEO_NETWORK_ERROR',
  'INNERTUBE_TIMEOUT',
  'STREAM_TIMEOUT',
]);

/**
 * Is this clip failure definitive for the session route?
 * Accepts a diagnostic and/or the raw error; either may carry
 * the code/httpStatus evidence.
 */
export function isDefinitiveClipFailure(diagnostic, error) {
  const codes = [diagnostic?.code, error?.code, error?.errorCode]
    .filter(Boolean).map((code) => String(code));
  if (codes.some((code) => TRANSIENT_CODES.has(code))) return false;
  const httpStatus = Number(
    diagnostic?.httpStatus || error?.httpStatus || 0);
  if (httpStatus === 403 || httpStatus === 410) return true;
  const category = String(diagnostic?.category || '');
  if (category === 'http-forbidden') return true;
  return codes.some((code) => DEFINITIVE_CODES.has(code));
}

let breakerOpen = false;
let breakerReason = null;
const listeners = new Set();

function notify() {
  listeners.forEach((listener) => {
    try { listener(breakerOpen); } catch (_) { /* listener only */ }
  });
}

export function clipBreakerOpen() {
  return breakerOpen;
}

export function clipBreakerReason() {
  return breakerReason;
}

/** Trip on a definitive failure; returns true when it opened now. */
export function tripClipBreaker(diagnostic, error) {
  if (!isDefinitiveClipFailure(diagnostic, error)) return false;
  const wasOpen = breakerOpen;
  breakerOpen = true;
  breakerReason = diagnostic?.code || error?.code
    || (Number(diagnostic?.httpStatus || error?.httpStatus)
      ? `HTTP_${diagnostic?.httpStatus || error?.httpStatus}` : null);
  if (!wasOpen) notify();
  return !wasOpen;
}

/** Rearm: manual clip click, clip loaded, login/session change. */
export function rearmClipBreaker() {
  const wasOpen = breakerOpen;
  breakerOpen = false;
  breakerReason = null;
  if (wasOpen) notify();
  return wasOpen;
}

export function onClipBreakerChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
  return () => listeners.delete(listener);
}
