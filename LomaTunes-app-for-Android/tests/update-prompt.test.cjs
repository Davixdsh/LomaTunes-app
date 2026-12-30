// Update pop-up (Davi 2026-12-29, corrected 17:40): with an
// update the pop-up shows on Home; Atualizar depois dismisses
// only that opening -- close and reopen and the same version
// shows again; inside one opening it never repeats; no update =
// silence. Atualizar agora applies and the app restarts by
// itself: no "Reiniciar agora" question/button anywhere in the
// pop-up or in Verificar atualizações.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const policy = await import(
    '../src/services/updatePromptPolicy.js');
  const {shouldCheckForUpdate, shouldShowUpdatePrompt} = policy;

  const update = (version) => ({
    kind: 'update', remote: {versionDisplay: version},
  });
  const nativeUpdate = (version) => ({
    kind: 'native-update', remote: {versionDisplay: version},
  });

  // Opening 1: update available, nothing dismissed -> shows.
  assert.strictEqual(shouldShowUpdatePrompt(update('0.4.80Testing'), ''), true);
  assert.strictEqual(shouldShowUpdatePrompt(nativeUpdate('0.4.80Testing'), null), true);
  // Atualizar depois: same opening, same version -> hidden.
  assert.strictEqual(shouldShowUpdatePrompt(update('0.4.80Testing'), '0.4.80Testing'), false);
  // Close and reopen: session dismissal is gone ('' again), so
  // the SAME version shows again.
  assert.strictEqual(shouldShowUpdatePrompt(update('0.4.80Testing'), ''), true);
  // A still newer version in the same opening shows too.
  assert.strictEqual(shouldShowUpdatePrompt(update('0.4.81Testing'), '0.4.80Testing'), true);
  // No update / unavailable: silence.
  assert.strictEqual(shouldShowUpdatePrompt({kind: 'up-to-date'}, ''), false);
  assert.strictEqual(shouldShowUpdatePrompt({kind: 'unavailable'}, ''), false);
  assert.strictEqual(shouldShowUpdatePrompt(null, ''), false);

  // One check per opening; every opening checks again (no
  // persisted throttle that would hide it after reopening).
  assert.strictEqual(shouldCheckForUpdate(
    {alreadyCheckedThisOpening: false}), true);
  assert.strictEqual(shouldCheckForUpdate(
    {alreadyCheckedThisOpening: true, lastCheckAt: 1000, now: 2000}), false);
  // Published while the app was already open (0.4.96 after
  // 0.4.95 opened): returning to Home past the interval
  // rechecks, so the new version still pops up.
  assert.strictEqual(shouldCheckForUpdate(
    {alreadyCheckedThisOpening: true, lastCheckAt: 0,
     now: policy.UPDATE_RECHECK_INTERVAL_MS}), true);

  // Component contract: grey box, both buttons, Home-only mount,
  // session-only dismissal (nothing persisted), auto-restart.
  const component = fs.readFileSync(path.join(
    __dirname, '../src/components/UpdatePrompt.js'), 'utf8');
  assert.match(component, /#282828/);
  // Exact title, exclamation included (Davi 2026-12-29 19:31).
  assert.match(component, /Há uma nova atualização disponível!/);
  assert.match(component, /Atualizar agora/);
  assert.match(component, /Atualizar depois/);
  // While downloading/applying: real modal -- buttons gone,
  // progress/state in their place, background dimmed and
  // untouchable; failure brings buttons/background back.
  assert.match(component, /const modal = busy \|\| applied;/);
  // Modal from the moment it opens, before any click: dimmed
  // overlay takes every touch (Davi video: Home scrolled and
  // Profile opened behind the old box-none overlay).
  assert.match(component, /pointerEvents=\{boxLaidOut \? 'auto' : 'none'\}/,
    'overlay traps only once its box really laid out (invisible modal, Davi 2026-12-30)');
  assert.match(component, /onLayout=\{onBoxLayout\}/);
  assert.match(component, /disabled=\{!boxLaidOut\}/);
  assert.doesNotMatch(component, /box-none/);
  assert.match(component, /styles\.overlay, styles\.overlayModal/);
  assert.match(component, /overlayModal/);
  assert.match(component, /rgba\(0, 0, 0, 0\.55\)/);
  assert.match(component, /ActivityIndicator/);
  const modalBranch = component.indexOf('{modal ? (');
  const buttonsAt = component.indexOf(
    'onPress={now} disabled={!boxLaidOut}');
  assert.ok(modalBranch >= 0 && buttonsAt > modalBranch,
    'buttons render only outside the modal/progress branch');
  assert.match(component, /setApplied\(false\);/);
  assert.match(component, /applyCheckedUpdate/);
  assert.match(component, /dismissedThisOpeningVersion/);
  assert.doesNotMatch(component, /AsyncStorage/);
  assert.doesNotMatch(component, /Reiniciar agora/);
  // Applied -> restartForHotUpdate called in the same flow.
  const appliedAt = component.indexOf("result?.kind === 'applied'");
  const restartAt = component.indexOf('await restartForHotUpdate()');
  assert.ok(appliedAt >= 0 && restartAt > appliedAt,
    'applied update must auto-restart');
  const home = fs.readFileSync(path.join(
    __dirname, '../src/screens/Home.js'), 'utf8');
  assert.doesNotMatch(home, /UpdatePrompt/,
    'pop-up mounts at the app frame, not inside Home');
  const app = fs.readFileSync(path.join(
    __dirname, '../App.js'), 'utf8');
  assert.match(app, /currentRoute === 'Home' && <UpdatePrompt \/>/,
    'pop-up over Home only, above the tab bar');
  // Windows frame mounts it too (its own App.js): moving the
  // pop-up only into the Android frame left Windows pop-up-less
  // in 0.4.95Testing.
  const winApp = fs.readFileSync(path.join(
    __dirname, '../../LomaTunes-app-for-Windows/src/App.js'), 'utf8');
  assert.match(winApp, /currentRoute === 'Home' && <UpdatePrompt \/>/,
    'Windows frame mounts pop-up over Home');
  assert.ok(winApp.indexOf('<UpdatePrompt />') <
    winApp.indexOf('</NavigationContainer>'),
    'Windows pop-up mounts inside NavigationContainer, not '
    + 'painted under it (invisible modal, Davi 2026-12-30)');
  const player = fs.readFileSync(path.join(
    __dirname, '../src/screens/Player.js'), 'utf8');
  assert.doesNotMatch(player, /UpdatePrompt/);

  // Verificar atualizações (Profile): no restart button either;
  // applied/rolled-back auto-restarts, failure stays usable.
  const profile = fs.readFileSync(path.join(
    __dirname, '../src/screens/profile/ProfileActions.js'), 'utf8');
  assert.doesNotMatch(profile, /Reiniciar agora/);
  assert.doesNotMatch(profile, /hotUpdateRestart/);
  const runAt = profile.indexOf("result?.kind === 'applied'");
  const profileRestartAt = profile.indexOf('await restartForHotUpdate()');
  assert.ok(runAt >= 0 && profileRestartAt > runAt,
    'Verificar atualizações must auto-restart after applying');
  assert.match(profile, /continua utilizável/);
  // Failure restores the pending box/buttons for retry/dismiss.
  assert.match(profile, /if \(decision\) setPendingUpdate\(decision\);/);

  console.log('update-prompt: ok');
}
main().catch((error) => { console.error(error); process.exit(1); });
