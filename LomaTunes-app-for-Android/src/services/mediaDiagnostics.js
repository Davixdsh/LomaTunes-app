/**
 * Stream diagnostics formatting for mediaService.js, split out
 * unchanged. Never logs signed URLs: masked/domain only.
 */
import { normalizePlayerHeaders } from '../utils/streamMetadata';
import * as YtDlpBridge from '../native/YtDlpBridge';
import { createStreamDiagnostic, getHeaderPresence, safeUrlParts } from '../utils/errors';

export function getHeaderNames(headers) { return Object.keys(headers && typeof headers === 'object' ? headers : {}).map(String).sort((a, b) => a.localeCompare(b)); }
function maskUrl(url) { if (!url) return ''; const value = String(url); const queryStart = value.search(/[?#]/); return queryStart >= 0 ? `${value.slice(0, queryStart)}?...REDACTED` : value; }
function urlDomain(url) { if (!url) return ''; const match = String(url).match(/^https?:\/\/([^/?#]+)/i); return match ? match[1] : ''; }
function hasExpiryParams(url) { return url ? /[?&](expire|exp|expires|deadline)=/i.test(String(url)) : false; }

export function logStreamDiagnostics(event, extra = {}) {
  const entry = { ts: new Date().toISOString(), event, ...extra };
  console.log(`[StreamDiagnostics] ${JSON.stringify(entry)}`);
  YtDlpBridge.logStreamEvent({
    stage: event === 'innertube-result' ? 'INNERTUBE_EXTRACTION' : event === 'STREAM_HTTP_ERROR' ? (extra.requestType === 'resume' ? 'PLAYER_RESUME' : extra.requestType === 'seek' ? 'PLAYER_SEEK' : 'PLAYER_LOAD') : event === 'STREAM_PLAYER_REQUEST' ? 'PLAYER_LOAD' : 'STREAM',
    status: extra.status || 0, domain: extra.domain || '', format: extra.ext || extra.format || '', protocol: extra.protocol || '', fromCache: extra.fromCache === true, retryAttempt: extra.retryAttempt || (extra.requestType === 'initial-retry' ? 2 : 1), range: extra.hasRange === true ? 'confirmed' : extra.hasRange === false ? 'false' : 'unknown',
  });
}


export function describeStreamResult(url, result) {
  const metadata = result?.format || result || {};
  const sourceHeaders = result?.http_headers || result?.headers || metadata.http_headers || metadata.headers;
  const safeUrl = safeUrlParts(url);
  return {
    domain: safeUrl.domain || urlDomain(url), path: safeUrl.path, formatId: metadata.format_id || metadata.formatId || '', ext: metadata.ext || '', container: metadata.container || '', mimeType: metadata.mime_type || metadata.mimeType || '', abr: metadata.abr ?? null, acodec: metadata.acodec || '', vcodec: metadata.vcodec || '', height: metadata.height ?? null, width: metadata.width ?? null, fps: metadata.fps ?? null, protocol: metadata.protocol || '', headerNames: getHeaderNames(sourceHeaders), headerPresence: getHeaderPresence(sourceHeaders), playerHeaderNames: getHeaderNames(normalizePlayerHeaders(sourceHeaders)), hasExpiry: hasExpiryParams(url), maskedUrl: maskUrl(url), fromCache: result?.fromCache ?? false, streamAgeSec: result?.streamAgeSec ?? 0, cacheHit: result?.cacheHit, cacheExpired: result?.cacheExpired, cacheInvalidated: result?.cacheInvalidated, urlFresh: result?.urlFresh,
  };
}

export function makeStreamFailure(error, context = {}) {
  const diagnostic = createStreamDiagnostic(error, context);
  return {
    success: false, code: diagnostic.code, category: diagnostic.category,
    // Explicit list (never null) so logs show which clients were tried.
    extraction_attempts: diagnostic.extractionAttempts || [],
    error: diagnostic.message, diagnostic,
  };
}
