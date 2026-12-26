'use strict';
/**
 * Home recommendations freshness policy (pure, unit-testable).
 *
 * - An account result (or a no-account local/starter result, which
 *   is the best this profile can get) is fresh for the full TTL.
 * - A fallback shown because the account attempt failed/expired
 *   must not stick for the whole TTL (Davi 2026-12-26:
 *   recommendations never came back), but it must not refetch on
 *   every focus either: consecutive fallbacks/failures back off
 *   exponentially from RETRY_BASE_MS up to the TTL, so returning
 *   to Home retries soon after a transient failure without
 *   hammering the account home on every tab/player toggle.
 * - Pull-to-refresh and account changes always force a reload and
 *   reset the backoff; they never consult this policy.
 */
const HOME_RECS_TTL_MS = 5 * 60 * 1000;
const HOME_RECS_RETRY_BASE_MS = 30 * 1000;

function emptyHomeRecsCache() {
  return {at: 0, hasTracks: false, retryAt: 0, failures: 0};
}

/**
 * Cache state after a load applied `hasTracks` content.
 * accountResult: the content is the account shelf, or no account
 * was attempted (local/starter is the intended result).
 */
function homeRecsCacheAfter(cache, {accountResult, hasTracks, now}) {
  if (accountResult && hasTracks) {
    return {at: now, hasTracks: true, retryAt: 0, failures: 0};
  }
  const failures = (cache && Number.isInteger(cache.failures)
    ? cache.failures : 0) + 1;
  const backoff = Math.min(
    HOME_RECS_TTL_MS,
    HOME_RECS_RETRY_BASE_MS * 2 ** (failures - 1));
  return {
    // A fallback with tracks stays on screen and counts as
    // content for the retry window; an empty result does not.
    at: hasTracks ? now : 0,
    hasTracks: !!hasTracks,
    retryAt: now + backoff,
    failures,
  };
}

/** True when a non-forced focus load may reuse what is on screen. */
function homeRecsFresh(cache, now) {
  if (!cache || !cache.hasTracks) {
    // Nothing to show: still respect the failure backoff so a
    // dead connection is not retried on every focus toggle.
    return !!cache && cache.retryAt > now;
  }
  if (cache.retryAt) return cache.retryAt > now;
  return now - cache.at < HOME_RECS_TTL_MS;
}

module.exports = {
  HOME_RECS_TTL_MS,
  HOME_RECS_RETRY_BASE_MS,
  emptyHomeRecsCache,
  homeRecsCacheAfter,
  homeRecsFresh,
};
