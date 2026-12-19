// YouTube account change notifications + one shared status read.
//
// The Profile header, top tab bar, Home and login screen stay mounted
// around each other. Reading status independently in each one caused
// stale identity and, on Android, native requests cancelling each
// other. This service is the single-flight cache; every login/logout
// announcement refreshes it for all surfaces at once.
//
// The cache is keyed by the active local profile and guarded by a
// generation counter: a status read started under one profile must
// never be cached or shown under another. That race is how a brand
// new (signed-out) profile intermittently showed the previous
// profile's channel photo and name.
import {youtubeAuthStatus} from '../native/YtDlpBridge';
import {getActiveProfileId} from './profileService';

const listeners = new Set();
let cachedStatus = null;
let cachedProfileId = null;
let cachedAt = 0;
let inFlight = null;
let inFlightProfileId = null;
let generation = 0;
const CACHE_MS = 15000;

export function onYouTubeAccountChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyYouTubeAccountChanged(account) {
  generation += 1;
  inFlight = null;
  inFlightProfileId = null;
  if (account && typeof account.signedIn === 'boolean' && account.oauth) {
    cachedStatus = account;
    cachedProfileId = getActiveProfileId();
    cachedAt = Date.now();
  } else {
    cachedStatus = null;
    cachedProfileId = null;
    cachedAt = 0;
  }
  listeners.forEach((listener) => {
    try { listener(account || {signedIn: false}); } catch (_) {}
  });
}

export async function getYouTubeAccountStatus(force = false) {
  const profileId = getActiveProfileId();
  if (!force && cachedStatus && cachedProfileId === profileId
      && Date.now() - cachedAt < CACHE_MS) {
    return cachedStatus;
  }
  if (inFlight && inFlightProfileId === profileId) return inFlight;
  const requestGeneration = generation;
  inFlightProfileId = profileId;
  inFlight = youtubeAuthStatus()
    .then((status) => {
      // Discard a late answer from a previous profile/generation:
      // caching it would paint that account over the current one.
      if (requestGeneration === generation
          && getActiveProfileId() === profileId) {
        cachedStatus = status;
        cachedProfileId = profileId;
        cachedAt = Date.now();
        return status;
      }
      return {signedIn: false, oauth: {signedIn: false}, web: {signedIn: false}};
    })
    .finally(() => {
      if (inFlightProfileId === profileId) {
        inFlight = null;
        inFlightProfileId = null;
      }
    });
  return inFlight;
}

export function clearYouTubeAccountStatusCache() {
  generation += 1;
  cachedStatus = null;
  cachedProfileId = null;
  cachedAt = 0;
  inFlight = null;
  inFlightProfileId = null;
}
