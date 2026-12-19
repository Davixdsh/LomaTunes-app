// YouTube account change notifications + one shared status read.
//
// The Profile header, top tab bar, Home and login screen stay mounted
// around each other. Reading status independently in each one caused
// stale identity and, on Android, native requests cancelling each
// other. This service is the single-flight cache; every login/logout
// announcement refreshes it for all surfaces at once.
import {youtubeAuthStatus} from '../native/YtDlpBridge';

const listeners = new Set();
let cachedStatus = null;
let cachedAt = 0;
let inFlight = null;
const CACHE_MS = 15000;

export function onYouTubeAccountChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyYouTubeAccountChanged(account) {
  if (account && typeof account.signedIn === 'boolean' && account.oauth) {
    cachedStatus = account;
    cachedAt = Date.now();
  } else {
    cachedStatus = null;
    cachedAt = 0;
  }
  listeners.forEach((listener) => {
    try { listener(account || {signedIn: false}); } catch (_) {}
  });
}

export async function getYouTubeAccountStatus(force = false) {
  if (!force && cachedStatus && Date.now() - cachedAt < CACHE_MS) {
    return cachedStatus;
  }
  if (inFlight) return inFlight;
  inFlight = youtubeAuthStatus()
    .then((status) => {
      cachedStatus = status;
      cachedAt = Date.now();
      return status;
    })
    .finally(() => { inFlight = null; });
  return inFlight;
}

export function clearYouTubeAccountStatusCache() {
  cachedStatus = null;
  cachedAt = 0;
}
