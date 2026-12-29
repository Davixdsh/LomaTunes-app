const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const core = require('../src/services/hotUpdateCore.cjs');
const {
  HOME_RECS_TTL_MS,
  HOME_RECS_RETRY_BASE_MS,
  emptyHomeRecsCache,
  homeRecsCacheAfter,
  homeRecsFresh,
} = require('../../LomaTunes-app-for-Android/src/services/homeRecsPolicy.js');
const {
  clearCacheAfterInstall,
  installerBaseVersion,
} = require('../src/services/updateCacheClear.cjs');

const FP = 'a'.repeat(64);
const BASE = 'b'.repeat(40);
const OLD_BASE = 'c'.repeat(40);
function hotManifest(extra = {}) {
  const content = 'bundle';
  return {
    format: 1,
    versionDisplay: '0.4.9Testing',
    baseVersionDisplay: '0.4.8Testing',
    baseCommit: BASE,
    sourceCommit: 'd'.repeat(40),
    nativeFingerprint: FP,
    files: [{
      path: 'Bundle/index.windows.bundle',
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
      size: content.length,
    }],
    ...extra,
  };
}
const identity048 = {
  testing: true,
  versionDisplay: '0.4.8Testing',
  baseVersionDisplay: '0.4.8Testing',
  baseCommit: BASE,
  nativeFingerprint: FP,
};

test('hot payload ancestry: old-base payload never loads over newer installer', () => {
  // Higher number, older base: JS predates the installer fixes.
  const oldBase = hotManifest({
    versionDisplay: '0.4.99Testing',
    baseVersionDisplay: '0.4.7Testing',
    baseCommit: OLD_BASE,
  });
  assert.deepEqual(
    core.decideUpdate({identity: identity048, localManifest: null,
      remoteManifest: oldBase}).kind,
    'up-to-date');
  assert.equal(
    core.decideUpdate({identity: identity048, localManifest: null,
      remoteManifest: oldBase}).reason,
    'stale-base');
  // Legacy payload without base fields fails closed too.
  const legacy = hotManifest({versionDisplay: '0.4.99Testing'});
  delete legacy.baseVersionDisplay;
  delete legacy.baseCommit;
  assert.equal(
    core.decideUpdate({identity: identity048, localManifest: null,
      remoteManifest: legacy}).reason,
    'stale-base');
  // Same base, newer number: applies.
  assert.equal(
    core.decideUpdate({identity: identity048, localManifest: null,
      remoteManifest: hotManifest()}).kind,
    'update');
  // Payload for a newer installer base: needs that installer.
  const newerBase = hotManifest({
    versionDisplay: '0.5.1Testing',
    baseVersionDisplay: '0.5.0Testing',
    baseCommit: OLD_BASE,
  });
  const decision = core.decideUpdate({identity: identity048,
    localManifest: null, remoteManifest: newerBase});
  assert.equal(decision.kind, 'needs-build');
  assert.equal(decision.reason, 'newer-base');
  // Never downgrade an applied hot update.
  const applied = hotManifest({versionDisplay: '0.4.12Testing'});
  assert.equal(
    core.decideUpdate({identity: {...identity048,
      versionDisplay: '0.4.12Testing'},
      localManifest: applied,
      remoteManifest: hotManifest()}).kind,
    'up-to-date');
});

test('decideUpdate: needs-build is not masked by version comparison', () => {
  // Same base, fingerprint changed, version equal to the
  // installer: still needs a build, never "up-to-date".
  const remote = hotManifest({
    versionDisplay: '0.4.8Testing',
    nativeFingerprint: 'e'.repeat(64),
  });
  const decision = core.decideUpdate({identity: identity048,
    localManifest: null, remoteManifest: remote});
  assert.equal(decision.kind, 'needs-build');
  assert.equal(decision.reason, 'native-changed');
});

test('native gate enforces fingerprint, base ancestry and newer version', () => {
  const native = read(
    'LomaTunes-app-for-Windows/native/LomaTunesPlayer/HotUpdate.h');
  assert.match(native, /MatchesInstalledAndNewer/);
  assert.match(native, /"baseCommit"/);
  assert.match(native, /"baseVersionDisplay"/);
  assert.match(native, /IsCommitHash\(updateBaseCommit\)/);
  assert.match(native, /same version as the installer/);
  // Payload + identities are stamped with the base at publish/build.
  assert.match(read('LomaTunes-app-for-Windows/scripts/hotupdate-manifest.mjs'),
    /baseVersionDisplay: config\.versionDisplay/);
  assert.match(read('.github/workflows/lomatunes-windows.yml'),
    /baseCommit = \$hotConfig\.versionBaseCommit/);
  assert.match(read('.github/workflows/lomatunes-testing-hotupdate.yml'),
    /baseVersionDisplay = \$hotConfig\.versionDisplay/);
});

test('installer kill check fails closed and removals/files are verified', () => {
  const nsi = read('LomaTunes-app-for-Windows/installer/LomaTunes.nsi');
  // Only findstr exit 1 proves the process is gone.
  assert.match(nsi, /StrCmp \$R4 "1" notRunning/);
  assert.doesNotMatch(nsi, /StrCmp \$R4 "0" stillRunning notRunning/);
  assert.match(nsi, /Abort "\$\(closeAppFailed\)"/);
  assert.match(nsi, /Abort "\$\(installFailed\)"/);
  // No MessageBox-then-Abort double dialog for these failures.
  assert.doesNotMatch(nsi, /MessageBox MB_ICONSTOP/);
  // Hot bundle removal verified, after the new install
  // verifies (a failed install keeps app + hot update).
  assert.match(nsi,
    /RMDir \/r "\$LOCALAPPDATA\\\$\{DATADIRNAME\}\\hotupdate\\current"\s+IfFileExists/);
  assert.match(nsi, /hotupdate\\state\.json" 0 \+2/);
  // File errors and post-install version readback.
  assert.match(nsi, /File \/r "\$\{DISTDIR\}\\\*\.\*"\s+IfErrors installFail/);
  // Staged identity names the version being installed: compile
  // time for embedded builds, the downloaded payload's version
  // ($AppVersionDisplay) for the bootstrapper.
  assert.match(nsi, /findstr \/C:.*versionDisplay.*\$AppVersionDisplay/);
  assert.match(nsi, /ReadRegStr \$R6 HKCU "\$\{UNINSTKEY\}" "DisplayVersion"/);
  assert.match(nsi, /installed-version\.txt" r/);
  // Abort messages exist in all nine installer languages.
  for (const name of ['closeAppFailed', 'installFailed', 'uninstallFailed']) {
    assert.equal(
      (nsi.match(new RegExp(`LangString ${name} `, 'g')) || []).length,
      9, name);
  }
  // Uninstaller removes only app-owned files (manifest helper)
  // and verifies the exe is gone before unregistering; the
  // chosen folder is never deleted recursively.
  assert.match(nsi, /-Mode Uninstall -Root "\$INSTDIR"/);
  assert.doesNotMatch(nsi, /RMDir \/r "\$INSTDIR"/);
});

test('defaults: explicit off survives, defaults only for unset fields', () => {
  const svc = read(
    'LomaTunes-app-for-Android/src/services/playerSettingsService.js');
  // Evaluate the real normalize functions (imports/exports stripped).
  const code = svc.replace(/\r\n/g, '\n')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/^export /gm, '')
    .replace(/onProfileChange\(\(\) => \{[\s\S]*?\n\}\);\n/, '');
  const context = {
    profileScopedKey: () => 'k',
    profileScopedKeyFor: () => 'k',
    AsyncStorage: {getItem: async () => null, setItem: async () => {}},
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  const normalize = context.normalizePlayerSettings;
  assert.equal(typeof normalize, 'function');
  // Truly new profile: Crossfade + 1.5 s lead on.
  const fresh = normalize(null);
  assert.equal(fresh.audioTransitionMode, 'crossfade');
  assert.equal(fresh.transitionLeadMs, 1500);
  // Existing explicit off / lead 0, with or without
  // defaultsVersion: preserved, never overridden.
  for (const stored of [
    {audioTransitionMode: 'off', transitionLeadMs: 0},
    {defaultsVersion: 1, audioTransitionMode: 'off', transitionLeadMs: 0},
    {defaultsVersion: 2, audioTransitionMode: 'off', transitionLeadMs: 0},
  ]) {
    const out = normalize(stored);
    assert.equal(out.audioTransitionMode, 'off');
    assert.equal(out.transitionLeadMs, 0);
    assert.equal(out.defaultsVersion, 2);
  }
  // Older payload missing the fields: defaults fill in.
  const older = normalize({audioEngineEnabled: true});
  assert.equal(older.audioTransitionMode, 'crossfade');
  assert.equal(older.transitionLeadMs, 1500);
  // Stored legacy mode migrates to Crossfade; positive lead survives.
  const deliberate = normalize(
    {audioTransitionMode: 'automix', transitionLeadMs: 3000});
  assert.equal(deliberate.audioTransitionMode, 'crossfade');
  assert.equal(deliberate.transitionLeadMs, 3000);
});

test('home recs: account TTL, fallback backoff, force bypasses policy', () => {
  const t0 = 1_000_000;
  // Account result: fresh for the TTL, stale after.
  let cache = homeRecsCacheAfter(emptyHomeRecsCache(),
    {accountResult: true, hasTracks: true, now: t0});
  assert.equal(homeRecsFresh(cache, t0 + HOME_RECS_TTL_MS - 1), true);
  assert.equal(homeRecsFresh(cache, t0 + HOME_RECS_TTL_MS + 1), false);
  // Fallback: shown, but retries after the base backoff -- not
  // on every focus, and not stuck for the whole TTL.
  cache = homeRecsCacheAfter(emptyHomeRecsCache(),
    {accountResult: false, hasTracks: true, now: t0});
  assert.equal(homeRecsFresh(cache, t0 + 1000), true);
  assert.equal(
    homeRecsFresh(cache, t0 + HOME_RECS_RETRY_BASE_MS + 1), false);
  // Consecutive fallbacks back off exponentially, capped at TTL.
  cache = emptyHomeRecsCache();
  let at = t0;
  for (const expected of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
    cache = homeRecsCacheAfter(cache,
      {accountResult: false, hasTracks: true, now: at});
    assert.equal(cache.retryAt - at, expected);
    at = cache.retryAt;
  }
  // Empty failure also backs off instead of refetching per focus.
  cache = homeRecsCacheAfter(emptyHomeRecsCache(),
    {accountResult: false, hasTracks: false, now: t0});
  assert.equal(homeRecsFresh(cache, t0 + 1000), true);
  assert.equal(
    homeRecsFresh(cache, t0 + HOME_RECS_RETRY_BASE_MS + 1), false);
  // Account success resets the backoff.
  cache = homeRecsCacheAfter(cache,
    {accountResult: true, hasTracks: true, now: t0});
  assert.equal(cache.failures, 0);
  assert.equal(cache.retryAt, 0);
  const home = read('LomaTunes-app-for-Android/src/screens/Home.js');
  assert.match(home, /homeRecsFresh\(recCacheRef\.current, Date\.now\(\)\)/);
  assert.match(home, /loadAccountRecs\(\{ force: true \}\)/);
});

test('lyrics hide by opacity behind menu, HUD never forced', () => {
  const player = read('LomaTunes-app-for-Android/src/screens/Player.js');
  assert.doesNotMatch(player,
    /playerSettingsMenuVisible \|\| playerLyricsPickerOpen \? null/);
  assert.match(player, /lyricsHiddenByMenu/);
  assert.match(player, /opacity: lyricsHiddenByMenu \? 0 : 1/);
  assert.doesNotMatch(player,
    /if \(!controlsVisibleRef\.current\) showControls\(\)/);
  assert.match(player,
    /if \(controlsVisibleRef\.current\) restartControlsTimer\(\)/);
  for (const rel of [
    'LomaTunes-app-for-Android/src/screens/player/usePlayerControls.js',
    'LomaTunes-app-for-Windows/src/adapters/usePlayerControls.windows.js',
  ]) {
    const hook = read(rel);
    assert.match(hook, /playerSettingsMenuVisibleRef\?\.current/, rel);
    // Hide animation finishing after the menu opened restores
    // the HUD instead of turning lyrics on behind the menu.
    assert.match(hook,
      /menu opened during the fade[\s\S]*?controlsVisibleRef\.current = true/,
      rel);
  }
});

test('clip letterbox is black and SMTC session cleans up exactly', () => {
  const view = read(
    'LomaTunes-app-for-Windows/native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  assert.match(view, /SolidColorBrush\{\s*winrt::Windows::UI::Colors::Black\(\)\}/);
  assert.doesNotMatch(view, /Color\{0, 0, 0, 0\}/);
  const engine = read(
    'LomaTunes-app-for-Windows/native/LomaTunesPlayer/WebVideoEngine.cpp');
  assert.match(engine, /html,body\{[^}]*background:#000/);
  assert.match(engine, /video\{[^}]*background:#000/);
  assert.doesNotMatch(engine, /background:transparent/);
  // Cleanup on fail/ended/stop/unload, not only unload.
  assert.ok((engine.match(/clearMediaSession\(\)/g) || []).length >= 5);
  assert.match(engine, /navigator\.mediaSession\.playbackState='none'/);
  // Exact marking comes from the native SMTC normalization.
  const player = read(
    'LomaTunes-app-for-Windows/native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(player, /SmtcArtistLine\(\s+Widen\(GetString\(request, L"artist"\)\)\)/);
  assert.doesNotMatch(engine, /indexOf\('on LomaTunes'\)/);
});

test('crossfade observation resets per deck generation', () => {
  const api = read('shared/native/loma-audio-engine/src/PublicApi.cpp');
  assert.doesNotMatch(api, /seenCurEof|seenNextEof/);
});

test('cache clear keys on installer base, not the hot version', async () => {
  assert.equal(installerBaseVersion(
    {testing: true, versionDisplay: '0.4.12Testing',
      baseVersionDisplay: '0.4.8Testing'}, '0.7.2'),
  '0.4.8Testing');
  assert.equal(installerBaseVersion(
    {testing: false, versionDisplay: null}, '0.7.2'), '0.7.2');
  const store = new Map([['@loma_lyrics_cache_v2', 'x']]);
  const storage = {
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => store.set(k, v),
    getAllKeys: async () => [...store.keys()],
    multiRemove: async (keys) => keys.forEach((k) => store.delete(k)),
  };
  // First launch of the 0.4.8 installer clears once...
  let result = await clearCacheAfterInstall(storage,
    installerBaseVersion(identity048, '0.7.2'));
  assert.equal(result.cleared, true);
  store.set('@loma_lyrics_cache_v2', 'y');
  // ...a hot update on the same base does not clear again...
  result = await clearCacheAfterInstall(storage,
    installerBaseVersion({...identity048,
      versionDisplay: '0.4.12Testing'}, '0.7.2'));
  assert.equal(result.cleared, false);
  assert.equal(store.get('@loma_lyrics_cache_v2'), 'y');
  // ...and the next installer base clears again.
  result = await clearCacheAfterInstall(storage,
    installerBaseVersion({...identity048,
      versionDisplay: '0.4.13Testing',
      baseVersionDisplay: '0.4.13Testing'}, '0.7.2'));
  assert.equal(result.cleared, true);
});
