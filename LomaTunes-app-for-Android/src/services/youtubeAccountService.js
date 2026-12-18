// YouTube account change notifications.
//
// The Profile header and the top tab bar stay mounted while the login
// screen is open on top of them, so fetching the account status only on
// mount left the avatar/name stale after login and logout. The login
// screen announces every change here; mounted surfaces subscribe and
// refresh (or clear) immediately.
const listeners = new Set();

export function onYouTubeAccountChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyYouTubeAccountChanged(account) {
  listeners.forEach((listener) => {
    try { listener(account || {signedIn: false}); } catch (_) {}
  });
}
