/**
 * Update pop-up policy (Davi 2026-12-29, corrected 17:40): on
 * entering the app, if an update is available, a pop-up over Home
 * offers Atualizar agora / Atualizar depois. Pure decisions only,
 * so the behaviour is testable without the network or the screen:
 *
 * - one automatic check per app opening -- and every opening
 *   checks again: closing and reopening shows the pop-up again
 *   for the same version (no persisted throttle, no persisted
 *   dismissal);
 * - Atualizar depois dismisses only for that opening/session;
 *   inside the same opening it never repeats;
 * - no update / no network / unavailable: total silence.
 */

export function updateVersionOf(decision) {
  if (!decision || typeof decision !== 'object') return '';
  const remote = decision.remote || {};
  return String(remote.versionDisplay || remote.sourceCommit || '');
}

export function isUpdateDecision(decision) {
  return decision?.kind === 'update'
    || decision?.kind === 'native-update';
}

// Recheck cadence inside one opening: the first Home mount
// checks; returning to Home after this interval checks again, so
// a version published while the app was already open still
// pops up (0.4.96Testing was published after Davi had opened
// 0.4.95Testing and the one-check-per-opening rule hid it).
// Dismissal still hides that same version for the opening; a
// newer version shows.
export const UPDATE_RECHECK_INTERVAL_MS = 5 * 60 * 1000;

export function shouldCheckForUpdate(
  {alreadyCheckedThisOpening, lastCheckAt = 0, now = Date.now()}) {
  if (!alreadyCheckedThisOpening) return true;
  return now - lastCheckAt >= UPDATE_RECHECK_INTERVAL_MS;
}

// Modal-open registry: the pop-up paints inside the Home
// scene (the only place it reliably paints on RNW), so the
// shell (tab bar / now-playing bar, siblings of the scene)
// must disable itself while it is open -- otherwise tabs
// stay clickable behind a modal that only covers Home.
let updatePromptOpen = false;
const updatePromptListeners = new Set();
export function setUpdatePromptOpen(open) {
  const next = open === true;
  if (next === updatePromptOpen) return;
  updatePromptOpen = next;
  updatePromptListeners.forEach(listener => {
    try { listener(next); } catch (_) {}
  });
}
export function isUpdatePromptOpen() { return updatePromptOpen; }
export function onUpdatePromptOpenChange(listener) {
  updatePromptListeners.add(listener);
  return () => updatePromptListeners.delete(listener);
}

export function shouldShowUpdatePrompt(
  decision, dismissedThisOpeningVersion) {
  if (!isUpdateDecision(decision)) return false;
  const version = updateVersionOf(decision);
  if (!version) return false;
  return version !== String(dismissedThisOpeningVersion || '');
}
