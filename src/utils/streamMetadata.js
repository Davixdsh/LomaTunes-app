/** Shared stream metadata rules for player, cache and prefetch. */
const MANAGED_HEADERS = new Set(['user-agent', 'accept-encoding']);

export function normalizePlayerHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const normalized = Object.fromEntries(Object.entries(headers)
    .filter(([key]) => !MANAGED_HEADERS.has(String(key).toLowerCase()))
    .map(([key, value]) => [key, String(value)]));
  return Object.keys(normalized).length ? normalized : undefined;
}

export function getUrlExpiryMs(url) {
  const match = String(url || '').match(/[?&](?:expire|exp|expires|deadline)=(\d+)/i);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : null;
}
