/**
 * Errors Utility - LomaTunes Mobile
 *
 * App error translations and structured stream diagnostics.
 * The diagnostics preserve the original cause safely: queries, tokens,
 * cookies and signatures are never kept in the displayable message or log.
 */

const HTTP_STATUS_CODES = new Set([400, 401, 403, 404, 408, 410, 416, 429, 500, 502, 503]);

const HTTP_CODE_BY_STATUS = {
  400: 'STREAM_HTTP_400',
  401: 'STREAM_HTTP_401',
  403: 'STREAM_HTTP_403',
  404: 'STREAM_HTTP_404',
  408: 'STREAM_HTTP_408',
  410: 'STREAM_HTTP_410',
  416: 'STREAM_HTTP_416',
  429: 'STREAM_HTTP_429',
  500: 'STREAM_HTTP_500',
  502: 'STREAM_HTTP_502',
  503: 'STREAM_HTTP_503',
};

const INNERTUBE_CODES = new Set([
  'INNERTUBE_EXTRACTION_ERROR',
  'INNERTUBE_FORMAT_NOT_FOUND',
  'INNERTUBE_VIDEO_UNAVAILABLE',
  'INNERTUBE_AUTH_REQUIRED',
  'INNERTUBE_PROVIDER_BLOCKED',
  'INNERTUBE_TIMEOUT',
]);

function hasValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function asText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

export function safeUrlParts(url) {
  if (!hasValue(url)) return {};
  const value = String(url);
  try {
    const parsed = new URL(value);
    const path = parsed.pathname || '/';
    return {
      scheme: parsed.protocol.replace(':', ''),
      domain: parsed.host,
      path,
      display: `${parsed.protocol}//${parsed.host}${path}`,
    };
  } catch (_) {
    const match = value.match(/^(https?):\/\/([^/?#]+)([^?#]*)/i);
    if (!match) return {};
    const path = match[3] || '/';
    return {
      scheme: match[1].toLowerCase(),
      domain: match[2],
      path,
      display: `${match[1]}://${match[2]}${path}`,
    };
  }
}

/** Redact URLs and sensitive parameters keeping only safe context. */
export function safeErrorText(value, maxLength = 2000) {
  let text = asText(value);
  if (!text) return '';

  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
    const parts = safeUrlParts(url);
    return parts.display || 'URL_REDACTED';
  });
  text = text.replace(
    /([?&](?:sig|s|n|token|poToken|pot|expire|expires|exp|deadline|key|cookie)=)[^&\s]+/gi,
    '$1REDACTED'
  );
  text = text.replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/gi, '$1REDACTED');
  text = text.replace(/(cookie\s*:\s*)[^\n]+/gi, '$1REDACTED');
  return text.slice(0, maxLength);
}

/**
 * FFmpeg AVERROR_HTTP_* codes: FFERRTAG(0xF8, '4', '0', '3') is
 * -(0xF8 | '4'<<8 | '0'<<16 | '3'<<24) = -858797304 for HTTP 403
 * (libavutil/error.h). The LomaAudioEngine reports that nativeCode
 * with no httpStatus field; decoding the tag recovers the real
 * status instead of "cause could not be determined" (Davi,
 * MEGAVERSE 2026-12-29: nativeLog held the 403, the box denied it).
 */
export function httpStatusFromNativeCode(nativeCode) {
  const code = Number(nativeCode);
  if (!Number.isInteger(code) || code >= 0) return null;
  const tag = -code;
  if ((tag & 0xff) !== 0xf8) return null;
  const digits = [8, 16, 24].map((shift) => (tag >> shift) & 0xff);
  if (!digits.every((byte) => byte >= 0x30 && byte <= 0x39)) return null;
  const status = Number(String.fromCharCode(...digits));
  return HTTP_STATUS_CODES.has(status) ? status : null;
}

export function getHttpStatus(error) {
  const direct = Number(error?.httpStatus ?? error?.status
    ?? error?.response?.status ?? error?.diagnostic?.httpStatus);
  if (HTTP_STATUS_CODES.has(direct)) return direct;
  const fromNative = httpStatusFromNativeCode(
    error?.nativeCode ?? error?.diagnostic?.nativeCode);
  if (fromNative) return fromNative;
  const text = safeErrorText([
    error?.exceptionMessage, error?.message, error?.error,
    error?.nativeLog, error?.diagnostic?.nativeLog,
  ].filter(Boolean).join(' ') || error);
  const returned = text.match(/Server returned (400|401|403|404|408|410|416|429|500|502|503)\b/i)
    || text.match(/\b(403) Forbidden\b/i);
  if (returned) return Number(returned[1]);
  const match = text.match(/\b(400|401|403|404|408|410|416|429|500|502|503)\b/);
  return match ? Number(match[1]) : null;
}

const PERMANENT_PLAYER_CODES = new Set([
  'CANCELLED', 'SUPERSEDED', 'INNERTUBE_VIDEO_UNAVAILABLE',
  'INNERTUBE_FORMAT_NOT_FOUND', 'STREAM_VIDEO_NOT_FOUND', 'INVALID_URL',
  // LomaAudioEngine output-side payload failures: the bundled
  // FFmpeg lacks the pipe protocol (stdout PCM) or the f32le
  // muxer. No fresh URL or alternate client can fix the binary,
  // so these must never enter the retry/URL-renewal ladder.
  'AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE',
  'AUDIO_ENGINE_OUTPUT_FORMAT_UNAVAILABLE',
  // No CA trust store for https (Android launcher fail-closed):
  // a fresh signed URL cannot create it.
  'AUDIO_ENGINE_CA_UNAVAILABLE',
]);
// INNERTUBE_AUTH_REQUIRED is deliberately NOT permanent: without any login
// it is the bot check answering one extraction client, and the bounded
// ladder (fresh extraction, then alternate client) is exactly how
// playback recovers anonymously. Treating it as permanent ended the
// track on the first client that tripped the check.
const RETRYABLE_PLAYER_CODES = new Set([
  'PLAYER_LOAD_ERROR', 'PLAYER_LOAD_TIMEOUT', 'PLAYER_PLAY_ERROR',
  // LomaAudioEngine decode/load failure (Testing): a fresh signed
  // URL is exactly the recovery, same ladder as PLAYER_LOAD_ERROR.
  // AUDIO_ENGINE_UNAVAILABLE/NOT_LOADED stay non-retryable.
  'AUDIO_ENGINE_LOAD_FAILED',
  'PLAYER_RESUME_ERROR', 'STREAM_URL_EXPIRED', 'STREAM_TIMEOUT',
  'STREAM_CONNECTION_ERROR', 'STREAM_DNS_ERROR', 'STREAM_SSL_ERROR',
  'INNERTUBE_PROVIDER_BLOCKED', 'INNERTUBE_TIMEOUT', 'INNERTUBE_AUTH_REQUIRED',
  'INNERTUBE_EXTRACTION_ERROR', 'STREAM_HTTP_400',
  // A bridge/Python failure during URL renewal is not permanent:
  // the ladder's next rung is a fresh extraction and its last is
  // the alternate client, either of which can succeed where the
  // failed call did not. Without these codes the renewal's
  // PYTHON_ERROR ended the track on the spot, with no recovery.
  'PYTHON_ERROR', 'CHAQUOPY_ERROR',
]);

/**
 * A signed googlevideo URL can be accepted by extraction/probe and still be
 * refused by the player (expired signature, PO-token/client mismatch, CDN
 * node error) with NO HTTP status reaching JS — Windows MediaPlayer often
 * surfaces only a generic network failure. That must still recover
 * automatically (fresh URL, then alternate extraction client) instead of
 * showing the error. Only permanent failures skip the retry ladder.
 */
export function isRetryablePlayerLoadError(error) {
  if (!error) return false;
  const code = error.code || '';
  if (PERMANENT_PLAYER_CODES.has(code)) return false;
  // Same guard by engine stage, in case a native build reports
  // the output-side stage under the generic load-failed code.
  const engineStage = error.engineStage || error.diagnostic?.stage || '';
  if (engineStage === 'output-pipe-init' || engineStage === 'output-format-init'
      || engineStage === 'output-filter-init' || engineStage === 'ca-bundle') return false;
  const httpStatus = getHttpStatus(error);
  // 400 from extraction is the invalid-argument shape rejection: a
  // fresh extraction (alternate client) is a different payload, so it
  // must retry instead of showing the error on attempt 1.
  if ([400, 403, 408, 410, 429, 500, 502, 503].includes(httpStatus)) return true;
  if (RETRYABLE_PLAYER_CODES.has(code)) return true;
  const text = safeErrorText(error.exceptionMessage || error.message || error.error || error);
  return /403|410|forbidden|expired|network|connection|timeout|timed out|falha de rede/i.test(text);
}

function getExceptionClass(error) {
  if (!error) return '';
  return error.exceptionClass || error.name || error.constructor?.name || '';
}

function getExceptionMessage(error) {
  if (!error) return '';
  return error.exceptionMessage || error.message || (typeof error.error === 'string' ? error.error : '');
}

export function getHeaderPresence(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const names = new Set(Object.keys(headers).map((name) => String(name).toLowerCase()));
  return {
    userAgent: names.has('user-agent'),
    referer: names.has('referer'),
    origin: names.has('origin'),
    accept: names.has('accept'),
  };
}

function inferSource(stage, source) {
  if (source) return source;
  if (stage === 'INNERTUBE_EXTRACTION' || stage === 'INNERTUBE_EXTRACTION' || stage === 'PYTHON') return 'INNERTUBE';
  if (stage === 'CHAQUOPY' || stage === 'NATIVE_MODULE') return 'CHAQUOPY';
  if (stage === 'HTTP_REQUEST' || stage === 'HTTP_RESPONSE') return 'BACKEND';
  if (stage?.startsWith('PLAYER')) return 'EXOPLAYER_OKHTTP';
  return 'MEDIA_SERVICE';
}

function inferStage(input, context) {
  if (context.stage) return context.stage;
  if (input.stage) return input.stage;
  if (input.code === 'INNERTUBE_TIMEOUT') return 'INNERTUBE_EXTRACTION';
  if (input.code === 'CHAQUOPY_ERROR' || input.code === 'PYTHON_ERROR') return 'CHAQUOPY';
  return 'PLAYER_LOAD';
}

function inferPlayerCode(stage) {
  if (stage === 'PLAYER_CREATE' || stage === 'PLAYER_LOAD') return 'PLAYER_LOAD_ERROR';
  if (stage === 'PLAYER_PLAY') return 'PLAYER_PLAY_ERROR';
  if (stage === 'PLAYER_RESUME') return 'PLAYER_RESUME_ERROR';
  if (stage === 'PLAYER_SEEK') return 'PLAYER_SEEK_ERROR';
  if (stage === 'PLAYER_PAUSE') return 'PLAYER_PAUSE_ERROR';
  return 'PLAYER_LOAD_ERROR';
}

function inferCode(input, context, stage, source, httpStatus) {
  const supplied = input.code || context.code;
  const text = safeErrorText(getExceptionMessage(input) || input.error || input.message).toLowerCase();
  // A supplied extraction code carries the retry semantics; the bare
  // HTTP status must not overwrite it (HTTP 400 used to become
  // STREAM_HTTP_400, which the ladder treated as non-retryable).
  if (supplied && INNERTUBE_CODES.has(supplied)) return supplied;
  // Same for the Windows clip codes below: their retry semantics
  // (prefetch-skip is not a failure) must survive any HTTP digits
  // that happen to appear in the message text.
  if (supplied && (supplied.startsWith('WINDOWS_') || supplied.startsWith('FFMPEG_') || supplied.startsWith('WEBVIDEO_') || supplied.startsWith('WEBVIEW2_') || supplied.startsWith('LOCAL_'))) return supplied;
  // LomaAudioEngine codes carry the real stage/code evidence;
  // dropping them turned every engine failure into a generic
  // PLAYER_LOAD_ERROR with an empty nativeLog (Davi 0.2.0Testing).
  if (supplied && supplied.startsWith('AUDIO_ENGINE_')) return supplied;
  // Same for the bridge/Python and player codes: a PYTHON_ERROR
  // whose message mentions an HTTP status (or a PLAYER_LOAD_ERROR
  // carrying one) must keep its own code -- rewriting it to
  // STREAM_HTTP_* lost both the recovery classification above and
  // the evidence of which layer actually failed.
  if (supplied && (supplied.startsWith('PYTHON') || supplied.startsWith('CHAQUOPY')
      || supplied.startsWith('PLAYER_') || supplied === 'NATIVE_MODULE_ERROR')) {
    return supplied;
  }
  if (httpStatus) {
    if (source === 'BACKEND') return `BACKEND_HTTP_${httpStatus}`;
    return HTTP_CODE_BY_STATUS[httpStatus] || `STREAM_HTTP_${httpStatus}`;
  }
  // WINDOWS_/FFMPEG_/WEBVIDEO_/LOCAL_ are the Windows clip codes:
  // dropping them here turned WINDOWS_MP4_PREFETCH_REMUX_SKIPPED
  // (an expected prefetch skip) into a generic extraction error
  // that prefetch then retried as a failure (Davi, 0.6.3).
  if (supplied && (INNERTUBE_CODES.has(supplied) || supplied.startsWith('STUDIO_') || supplied.startsWith('STREAM_') || supplied.startsWith('PLAYER_') || supplied.startsWith('BACKEND_') || supplied.startsWith('CHAQUOPY') || supplied.startsWith('PYTHON') || supplied.startsWith('WINDOWS_') || supplied.startsWith('FFMPEG_') || supplied.startsWith('WEBVIDEO_') || supplied.startsWith('WEBVIEW2_') || supplied.startsWith('LOCAL_') || supplied === 'NATIVE_MODULE_ERROR')) {
    return supplied;
  }
  if (text.includes('timeout') || text.includes('timed out') || text.includes('abort')) return 'STREAM_TIMEOUT';
  if (text.includes('enotfound') || text.includes('dns') || text.includes('unknown host')) return 'STREAM_DNS_ERROR';
  if (text.includes('ssl') || text.includes('certificate') || text.includes('handshake')) return 'STREAM_SSL_ERROR';
  if (text.includes('network') || text.includes('connection') || text.includes('socket')) return 'STREAM_CONNECTION_ERROR';
  if (source === 'EXOPLAYER_OKHTTP' && (text.includes('format') || text.includes('codec') || text.includes('decoder'))) return 'PLAYER_FORMAT_ERROR';
  if (stage?.startsWith('PLAYER')) return inferPlayerCode(stage);
  if (stage === 'INNERTUBE_EXTRACTION') return 'INNERTUBE_EXTRACTION_ERROR';
  if (stage === 'CHAQUOPY') return 'CHAQUOPY_ERROR';
  if (stage === 'PYTHON') return 'PYTHON_ERROR';
  return supplied || 'STREAM_ERROR';
}

const CATEGORY_BY_CODE = {
  INNERTUBE_PROVIDER_BLOCKED: 'bot',
  INNERTUBE_AUTH_REQUIRED: 'auth',
  INNERTUBE_VIDEO_UNAVAILABLE: 'unavailable',
  INNERTUBE_FORMAT_NOT_FOUND: 'format',
  INNERTUBE_TIMEOUT: 'timeout',
  STREAM_TIMEOUT: 'timeout',
  NETWORK_ERROR: 'network',
  PYTHON_ERROR: 'python',
  INNERTUBE_EXTRACTION_ERROR: 'extraction',
  WINDOWS_MP4_PREFETCH_REMUX_SKIPPED: 'prefetch-skip',
  WINDOWS_MP4_INVALID_OUTPUT: 'format',
  WINDOWS_MP4_NOT_FOUND: 'format',
  WINDOWS_VIDEO_STREAM_UNAVAILABLE: 'unavailable',
  WINDOWS_AUDIO_STREAM_UNAVAILABLE: 'unavailable',
  FFMPEG_UNAVAILABLE: 'format',
  FFMPEG_REMUX_FAILED: 'format',
  FFMPEG_TIMEOUT: 'timeout',
  WEBVIDEO_DECODE_ERROR: 'format',
  WEBVIDEO_NETWORK_ERROR: 'network',
};

/** Safe short cause label for logs/diagnostics (never raw provider text). */
export function errorCategory(error) {
  const httpStatus = getHttpStatus(error);
  if (httpStatus) return httpStatus === 403 ? 'http-forbidden' : `http-${httpStatus}`;
  const supplied = typeof error?.category === 'string'
    ? error.category.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) : '';
  if (supplied && supplied !== 'other') return supplied;
  return CATEGORY_BY_CODE[error?.code] || supplied || 'other';
}

/**
 * Per-client extraction attempts, whitelisted field by field so a
 * future native/Python field (URL, header, cookie) can never ride
 * into diagnostics or logs by spread.
 */
export function sanitizeExtractionAttempts(attempts) {
  if (!Array.isArray(attempts)) return [];
  // Full ladder (pass1+pass2+account+probes) exceeds 12; cutting
  // there hid the account-reserve attempts from the diagnosis.
  return attempts.slice(0, 32).map((attempt) => {
    const clean = {
      client: String(attempt?.client || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40),
      account: attempt?.account === true,
      outcome: String(attempt?.outcome || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60),
    };
    const category = typeof attempt?.category === 'string'
      ? attempt.category.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)
      : (typeof attempt?.reasonCategory === 'string'
        ? attempt.reasonCategory.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) : '');
    if (category) clean.category = category;
    const httpStatus = Number(attempt?.httpStatus) || 0;
    if (httpStatus) clean.httpStatus = httpStatus;
    const formatId = String(attempt?.format_id || attempt?.formatId || '')
      .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20);
    if (formatId) clean.formatId = formatId;
    const pass = Number(attempt?.pass) || 0;
    if (pass) clean.pass = pass;
    const reason = String(attempt?.reason || '')
      .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (reason) clean.reason = reason;
    return clean;
  }).filter((attempt) => attempt.client || attempt.outcome);
}

function diagnosticCause(code, httpStatus, stage) {
  if (httpStatus === 403) return 'O servidor/CDN rejeitou a requisição HTTP.';
  if (httpStatus) return `O servidor respondeu HTTP ${httpStatus} durante ${stage || 'a requisição de mídia'}.`;
  if (code === 'INNERTUBE_FORMAT_NOT_FOUND') return 'O InnerTube não encontrou formato compatível para a mídia.';
  if (code === 'INNERTUBE_AUTH_REQUIRED') return 'O provedor indicou que o conteúdo exige autenticação.';
  if (code === 'INNERTUBE_PROVIDER_BLOCKED') return 'O provedor bloqueou ou solicitou verificação da extração.';
  if (code === 'INNERTUBE_VIDEO_UNAVAILABLE') return 'O vídeo está indisponível, privado ou removido.';
  if (code === 'INNERTUBE_TIMEOUT' || code === 'STREAM_TIMEOUT') return 'A operação excedeu o tempo limite.';
  if (code === 'STREAM_DNS_ERROR') return 'Não foi possível resolver o domínio do stream.';
  if (code === 'STREAM_CONNECTION_ERROR') return 'A conexão com o servidor de mídia falhou.';
  if (code === 'STREAM_SSL_ERROR') return 'A conexão segura com o servidor de mídia falhou.';
  return 'A causa exata não pôde ser determinada nesta camada.';
}

function diagnosisText(diagnostic) {
  if (diagnostic.httpStatus === 403) {
    if (diagnostic.attempts?.length > 1 && diagnostic.attempts.every((attempt) => attempt.httpStatus === 403)) {
      return 'Alta probabilidade: o servidor rejeitou as tentativas de acesso à URL do stream. A razão interna do CDN não foi informada ao player.';
    }
    return 'O servidor rejeitou a requisição. A razão interna do CDN não foi informada ao player.';
  }
  if (diagnostic.code?.startsWith('INNERTUBE_')) return diagnostic.causeDetected;
  return diagnostic.causeDetected;
}

function displayValue(value, fallback = 'Não disponível') {
  return hasValue(value) ? String(value) : fallback;
}

function rangeLabel(range) {
  if (range === true) return 'CONFIRMADO';
  if (range === false) return 'NÃO CONFIRMADO';
  return 'NÃO OBSERVÁVEL NESTA CAMADA';
}

/** Create a safe error object, preserving the exception and available context. */
export function createStreamDiagnostic(input = {}, context = {}) {
  const error = input instanceof Error ? input : (input || {});
  const stage = inferStage(error, context).replace('INNERTUBE_EXTRACTION', 'INNERTUBE_EXTRACTION');
  // A LomaAudioEngine failure is never ExoPlayer/OkHttp, whatever
  // label the caller passed: the wrong origin hid which layer
  // actually refused the stream (Davi, MEGAVERSE 2026-12-29).
  const isAudioEngine = error.engine === 'loma-audio-engine'
    || error.diagnostic?.engine === 'loma-audio-engine'
    || String(error.code || context.code || '').startsWith('AUDIO_ENGINE_');
  const source = isAudioEngine
    ? 'LOMA_AUDIO_ENGINE'
    : inferSource(stage, context.source || error.source).replace(/^INNERTUBE$/, 'INNERTUBE');
  const httpStatus = getHttpStatus(error);
  const urlParts = safeUrlParts(context.url || error.url);
  const stream = context.streamDiagnostics || {};
  const headers = context.headers || error.http_headers || error.headers || stream.headers;
  const exceptionMessage = safeErrorText(getExceptionMessage(error));
  const originalError = safeErrorText(error.originalError || exceptionMessage || error.error || error.message || error);
  const diagnostic = {
    success: false,
    code: inferCode(error, context, stage, source, httpStatus),
    stage,
    source,
    mediaType: context.mediaType || error.mediaType || 'audio',
  };
  diagnostic.category = errorCategory({ ...error, code: diagnostic.code });

  const optional = {
    httpStatus,
    method: context.method || error.method,
    domain: context.domain || urlParts.domain || stream.domain,
    path: context.path || urlParts.path || stream.path,
    format: context.format || error.ext || stream.ext,
    container: context.container || error.container || stream.container,
    mimeType: context.mimeType || error.mimeType || stream.mimeType,
    protocol: context.protocol || error.protocol || stream.protocol || urlParts.scheme,
    formatId: context.formatId || error.formatId || stream.formatId,
    codec: context.codec || error.codec || error.acodec || stream.acodec,
    bitrate: context.bitrate ?? error.bitrate ?? error.abr ?? stream.abr,
    range: Object.prototype.hasOwnProperty.call(context, 'range') ? context.range : error.range,
    fromCache: Object.prototype.hasOwnProperty.call(context, 'fromCache') ? context.fromCache : error.fromCache ?? stream.fromCache,
    cacheHit: Object.prototype.hasOwnProperty.call(context, 'cacheHit') ? context.cacheHit : error.cacheHit,
    cacheAge: context.cacheAge ?? error.cacheAge ?? stream.streamAgeSec,
    cacheExpired: context.cacheExpired ?? error.cacheExpired,
    cacheInvalidated: context.cacheInvalidated ?? error.cacheInvalidated,
    urlFresh: context.urlFresh ?? error.urlFresh,
    retryAttempt: context.retryAttempt ?? error.retryAttempt,
    retryPerformed: context.retryPerformed ?? error.retryPerformed,
    redirectDetected: context.redirectDetected ?? error.redirectDetected,
    redirectCount: context.redirectCount ?? error.redirectCount,
    initialDomain: context.initialDomain ?? error.initialDomain,
    finalDomain: context.finalDomain ?? error.finalDomain,
    provider: context.provider || error.provider,
    providerError: safeErrorText(error.providerError || error.provider_error),
    exceptionClass: getExceptionClass(error),
    exceptionMessage,
    originalError,
    headerPresence: context.headerPresence || stream.headerPresence || getHeaderPresence(headers),
    attempts: context.attempts || error.attempts,
    // Always a list (possibly empty): a PYTHON_ERROR without its
    // per-client attempts used to log attempts=null.
    extractionAttempts: sanitizeExtractionAttempts(
      context.extractionAttempts || error.extraction_attempts
      || error.extractionAttempts),
    causes: context.causes || error.causes,
    // Native engine evidence (LomaAudioEngine diagnostic): stage,
    // exit/HRESULT codes survive into the final failure log.
    engine: error.diagnostic?.engine || error.engine,
    engineStage: error.diagnostic?.stage || error.engineStage,
    nativeCode: error.diagnostic?.nativeCode ?? error.nativeCode,
    nativeHr: error.diagnostic?.nativeHr ?? error.nativeHr,
    nativeError: error.diagnostic?.nativeError ?? error.nativeError,
    adaptiveStatus: error.diagnostic?.adaptiveStatus
      ?? error.adaptiveStatus,
    // The native log tail is often the ONLY evidence behind a
    // PLAYER_LOAD_ERROR; dropping it here left the final failure
    // log with nativeLog=[] and every engine field null. It is
    // sanitized natively (no URLs/headers/tokens) and re-redacted
    // here, bounded, before it can reach a log or the error box.
    nativeLog: safeErrorText(
      error.nativeLog || error.diagnostic?.nativeLog || '', 4000),
  };

  Object.entries(optional).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') diagnostic[key] = value;
  });

  diagnostic.causeDetected = diagnosticCause(diagnostic.code, diagnostic.httpStatus, diagnostic.stage);
  diagnostic.details = diagnostic.httpStatus
    ? `O servidor retornou HTTP ${diagnostic.httpStatus} durante ${diagnostic.stage}.`
    : (diagnostic.originalError || diagnostic.causeDetected);
  diagnostic.diagnosis = diagnosisText(diagnostic);
  diagnostic.message = formatStreamError(diagnostic);
  return diagnostic;
}

/** A diagnostic with no code/stage/message/evidence is an empty
 * shell (native status {}): formatting it produced the generic
 * box with every field "Não disponível" while music played. */
export function hasDiagnosticEvidence(diagnostic) {
  if (!diagnostic || typeof diagnostic !== 'object') return false;
  return Boolean(
    diagnostic.code || diagnostic.stage || diagnostic.message
    || diagnostic.originalError || diagnostic.exceptionMessage
    || diagnostic.httpStatus || diagnostic.engineStage
    || diagnostic.nativeCode != null || diagnostic.nativeHr != null
    || diagnostic.nativeLog || diagnostic.extractionAttempts?.length
    || diagnostic.attempts?.length,
  );
}

/** Append attempt history without discarding the original diagnostics. */
export function withRetryContext(diagnostic, context = {}) {
  if (!hasDiagnosticEvidence(diagnostic)) {
    diagnostic = createStreamDiagnostic(diagnostic || {}, {
      stage: context.stage || 'PLAYER_LOAD',
      mediaType: context.mediaType || diagnostic?.mediaType || 'audio',
    });
  }
  const merged = {
    ...diagnostic,
    ...(context.attempts ? { attempts: context.attempts } : {}),
    ...(Object.prototype.hasOwnProperty.call(context, 'retryAttempt') ? { retryAttempt: context.retryAttempt } : {}),
    ...(Object.prototype.hasOwnProperty.call(context, 'retryPerformed') ? { retryPerformed: context.retryPerformed } : {}),
    ...(Object.prototype.hasOwnProperty.call(context, 'cacheInvalidated') ? { cacheInvalidated: context.cacheInvalidated } : {}),
  };
  merged.diagnosis = diagnosisText(merged);
  merged.message = formatStreamError(merged);
  return merged;
}

export function formatStreamError(diagnostic) {
  if (!diagnostic) return 'Não foi possível reproduzir a mídia. Diagnóstico não disponível.';
  const mediaLabel = diagnostic.mediaType === 'video' ? 'vídeo' : 'áudio';
  const status = diagnostic.httpStatus ? `HTTP ${diagnostic.httpStatus}` : diagnostic.code;
  const attempt = diagnostic.retryAttempt ? `Tentativa ${diagnostic.retryAttempt}` : null;
  const retry = diagnostic.retryPerformed ? 'Uma nova tentativa foi realizada.' : null;
  const original = diagnostic.originalError ? `Detalhe original: ${diagnostic.originalError}` : null;
  const previousCauses = diagnostic.causes?.length
    ? `Causas anteriores: ${diagnostic.causes.map((cause) => cause.code || cause.message || 'erro anterior').join(' → ')}`
    : null;

  return [
    `Não foi possível reproduzir o ${mediaLabel}.`,
    diagnostic.stage ? `Etapa: ${diagnostic.stage}` : null,
    diagnostic.source ? `Origem: ${diagnostic.source}` : null,
    status ? `Resultado: ${status}` : null,
    diagnostic.httpStatus ? `Status HTTP: ${diagnostic.httpStatus}` : null,
    diagnostic.domain ? `Domínio: ${diagnostic.domain}` : null,
    diagnostic.path ? `Caminho seguro: ${diagnostic.path}` : null,
    diagnostic.format || diagnostic.container ? `Formato: ${displayValue(diagnostic.format || diagnostic.container)}` : null,
    diagnostic.mimeType ? `MIME: ${diagnostic.mimeType}` : null,
    diagnostic.protocol ? `Protocolo: ${diagnostic.protocol}` : null,
    diagnostic.fromCache !== undefined || diagnostic.cacheHit !== undefined
      ? `Cache: ${diagnostic.fromCache === true || diagnostic.cacheHit === true ? 'SIM' : 'NÃO'}` : null,
    attempt || retry ? `Retry: ${[attempt, retry].filter(Boolean).join('; ')}` : null,
    diagnostic.range !== undefined ? `Range: ${rangeLabel(diagnostic.range)}` : null,
    diagnostic.causeDetected ? `Causa detectada: ${diagnostic.causeDetected}` : null,
    diagnostic.details ? `Detalhes: ${diagnostic.details}` : null,
    original,
    previousCauses,
  ].filter(Boolean).join('\n');
}

export function formatStreamDebug(diagnostic) {
  if (!diagnostic) return 'Diagnóstico não disponível.';
  const presence = diagnostic.headerPresence;
  const headerLine = presence
    ? `Headers especiais: User-Agent=${presence.userAgent ? 'PRESENTE' : 'AUSENTE'}, Referer=${presence.referer ? 'PRESENTE' : 'AUSENTE'}, Origin=${presence.origin ? 'PRESENTE' : 'AUSENTE'}, Accept=${presence.accept ? 'PRESENTE' : 'AUSENTE'}`
    : 'Headers especiais: Não disponível';
  const attempts = diagnostic.attempts?.length
    ? diagnostic.attempts.map((attempt, index) => `Tentativa ${index + 1}: ${attempt.code || 'sem código'}${attempt.httpStatus ? ` / HTTP ${attempt.httpStatus}` : ''} / ${attempt.stage || 'etapa desconhecida'}`).join('\n')
    : 'Tentativas: Não disponível';
  const line = (label, value) => (hasValue(value) ? `${label}: ${value}` : null);
  return [
    'ERRO DE REPRODUÇÃO',
    line('Código', diagnostic.code),
    line('Etapa', diagnostic.stage),
    line('Origem', diagnostic.source),
    line('HTTP', diagnostic.httpStatus),
    line('Domínio', diagnostic.domain),
    line('Caminho', diagnostic.path),
    line('Formato', diagnostic.format),
    line('Container', diagnostic.container),
    line('MIME', diagnostic.mimeType),
    line('Protocolo', diagnostic.protocol),
    diagnostic.cacheHit === undefined ? null : `Cache hit: ${diagnostic.cacheHit ? 'SIM' : 'NÃO'}`,
    diagnostic.cacheAge === undefined ? null : `Cache age: ${diagnostic.cacheAge}s`,
    diagnostic.cacheExpired === undefined ? null : `Cache expirado: ${diagnostic.cacheExpired ? 'SIM' : 'NÃO'}`,
    diagnostic.cacheInvalidated === undefined ? null : `Cache invalidado: ${diagnostic.cacheInvalidated ? 'SIM' : 'NÃO'}`,
    diagnostic.retryAttempt ? `Retry: ${diagnostic.retryAttempt}/1` : null,
    diagnostic.range === undefined ? null : `Range: ${rangeLabel(diagnostic.range)}`,
    presence ? headerLine : null,
    diagnostic.redirectDetected === undefined ? null : `Redirect: ${diagnostic.redirectDetected ? `SIM (${diagnostic.redirectCount || 0})` : 'NÃO'}`,
    diagnostic.urlFresh === undefined ? null : `URL recém-extraída: ${diagnostic.urlFresh ? 'SIM' : 'NÃO'}`,
    line('Causa detectada', diagnostic.causeDetected),
    line('Diagnóstico', diagnostic.diagnosis),
    line('Exceção', diagnostic.exceptionClass),
    line('Mensagem original', diagnostic.exceptionMessage || diagnostic.originalError),
    line('Provider error', diagnostic.providerError),
    diagnostic.causes?.length ? `Causas anteriores: ${diagnostic.causes.map((cause) => `${cause.code || 'sem código'} / ${cause.stage || 'etapa desconhecida'}`).join(' → ')}` : null,
    diagnostic.attempts?.length ? attempts : null,
  ].filter(Boolean).join('\n');
}

export function translateInnerTubeError(error) {
  if (!error) return 'Não foi possível obter a mídia.';
  const code = typeof error === 'object' ? error.code : '';
  const message = typeof error === 'object' ? error.error : String(error);

  switch (code) {
    case 'INVALID_URL':
    case 'INVALID_QUERY':
      return 'A URL ou busca informada é inválida.';
    case 'VIDEO_UNAVAILABLE':
      return 'Este vídeo está indisponível, privado ou foi removido.';
    case 'FORMAT_NOT_FOUND':
    case 'INNERTUBE_FORMAT_NOT_FOUND':
      return 'Nenhum formato compatível foi encontrado para este dispositivo.';
    case 'NETWORK_ERROR':
      return 'Não foi possível conectar à fonte do vídeo.';
    case 'TIMEOUT':
    case 'INNERTUBE_TIMEOUT':
      return 'A fonte demorou demais para responder. Tente novamente.';
    case 'AUTH_REQUIRED':
    case 'INNERTUBE_AUTH_REQUIRED':
      return 'Este conteúdo exige autenticação. Entre com sua conta do YouTube na tela de login.';
    case 'PROVIDER_BLOCKED':
    case 'INNERTUBE_PROVIDER_BLOCKED':
      return 'A fonte solicitou verificação. Este conteúdo não pode ser processado sem autenticação.';
    case 'NATIVE_MODULE_UNAVAILABLE':
      return 'O processamento local não está disponível nesta versão do app.';
    default:
      return message || 'Não foi possível obter a mídia.';
  }
}

export function formatValidationErrors(errors) {
  if (!errors || typeof errors !== 'object') return '';
  const firstError = Object.values(errors).find(e => e);
  return firstError || '';
}

export default {
  translateInnerTubeError,
  formatValidationErrors,
  safeUrlParts,
  safeErrorText,
  getHttpStatus,
  httpStatusFromNativeCode,
  getHeaderPresence,
  createStreamDiagnostic,
  errorCategory,
  sanitizeExtractionAttempts,
  isRetryablePlayerLoadError,
  withRetryContext,
  formatStreamError,
  formatStreamDebug,
};
