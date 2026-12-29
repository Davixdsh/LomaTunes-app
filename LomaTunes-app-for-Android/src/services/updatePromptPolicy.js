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

export function shouldCheckForUpdate({alreadyCheckedThisOpening}) {
  return !alreadyCheckedThisOpening;
}

export function shouldShowUpdatePrompt(
  decision, dismissedThisOpeningVersion) {
  if (!isUpdateDecision(decision)) return false;
  const version = updateVersionOf(decision);
  if (!version) return false;
  return version !== String(dismissedThisOpeningVersion || '');
}
