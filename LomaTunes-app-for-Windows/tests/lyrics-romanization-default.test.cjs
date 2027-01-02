const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function loadPreferences() {
  const src = read('LomaTunes-app-for-Android/src/utils/lyricsPreferences.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + '\nthis.api = {normalizeLyricsDisplay};', sandbox);
  return sandbox.api;
}

test('romanization is off by default for new profiles / no stored preference', () => {
  const {normalizeLyricsDisplay} = loadPreferences();
  assert.equal(normalizeLyricsDisplay().script, 'original');
  assert.equal(normalizeLyricsDisplay({}).script, 'original');
  assert.equal(normalizeLyricsDisplay(null).script, 'original');
  assert.equal(normalizeLyricsDisplay({script: 'invalid'}).script, 'original');
  // Other display defaults are unchanged.
  assert.deepEqual({...normalizeLyricsDisplay()},
    {fontScale: 1, contrast: 'normal', script: 'original', language: 'auto', subtleAnimation: false, showTranslation: false, translationLanguage: 'pt'});
});

test('explicit stored romanization choice is preserved', () => {
  const {normalizeLyricsDisplay} = loadPreferences();
  assert.equal(normalizeLyricsDisplay({script: 'both'}).script, 'both');
  assert.equal(normalizeLyricsDisplay({script: 'romanized'}).script, 'romanized');
  assert.equal(normalizeLyricsDisplay({script: 'original'}).script, 'original');
});

test('original script does not run romanization work in LyricsView', () => {
  const view = read('LomaTunes-app-for-Android/src/components/LyricsView.js');
  assert.match(view, /if \(!data \|\| display\.script === 'original'\) return undefined;/);
});

test('prefetched audio URL reused on advance despite URI spelling/title drift', () => {
  const meta = read('LomaTunes-app-for-Android/src/utils/streamMetadata.js')
    .replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const sandbox = {cleanArtistName: (v) => v || ''};
  vm.runInNewContext(meta + '\nthis.api = {sameVideoUri};', sandbox);
  const {sameVideoUri} = sandbox.api;
  assert.equal(sameVideoUri('https://music.youtube.com/watch?v=aaaaaaaaaaa&list=x',
    'https://www.youtube.com/watch?v=aaaaaaaaaaa'), true);
  assert.equal(sameVideoUri('https://youtu.be/aaaaaaaaaaa',
    'https://www.youtube.com/watch?v=bbbbbbbbbbb'), false);
  const prefetch = read('LomaTunes-app-for-Android/src/services/prefetchService.js');
  // Identity is profile+type+videoId key; exact title/artist text no
  // longer discards a ready URL. Audio tasks precede clip tasks.
  assert.doesNotMatch(prefetch, /cleanArtistName\(state\.sourceArtist\) ===/);
  assert.match(prefetch, /priority: mediaType === mode/);
  const media = read('LomaTunes-app-for-Android/src/services/mediaService.js');
  assert.match(media, /sameVideoUri\(prefetched\.mediaUrl, effectiveUri\)/);
});

test('fade layers: animated opacity, sibling order, no readiness re-render', () => {
  for (const rel of [
    'LomaTunes-app-for-Android/src/screens/player/PlayerAudioView.js',
    'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const view = read(rel);
    assert.match(view, /animatedLayerOpacities\(progressValue, leadValue/, rel);
    assert.doesNotMatch(view, /lomamix-(current|outgoing)-(cover|backdrop)"[^>]*zIndex/, rel);
  }
  const hook = read('LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition.js');
  assert.doesNotMatch(hook, /setReadinessTick/);
});

test('LomaMix lead: 3s default, editable range, lead state machine', () => {
  const util = read('LomaTunes-app-for-Android/src/utils/lomaMixTransition.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(util + '\nthis.api = {leadTransitionState, createTransitionController};', sandbox);
  const {leadTransitionState} = sandbox.api;
  const base = {durationMs: 200000, leadMs: 3000, hasNext: true};
  assert.equal(leadTransitionState({...base, positionMs: 190000}).phase, 'idle');
  const mid = leadTransitionState({...base, positionMs: 198500});
  assert.equal(mid.phase, 'lead');
  assert.equal(mid.remainingMs, 1500);
  assert.ok(Math.abs(mid.progress - 0.5) < 1e-9);
  assert.equal(leadTransitionState({...base, positionMs: 200000}).phase, 'done');
  assert.equal(leadTransitionState({...base, positionMs: 199000, hasNext: false}).phase, 'idle');
  assert.equal(leadTransitionState({...base, positionMs: 199000, leadMs: 0}).phase, 'idle');
  // Seek back out of the window returns to idle; seek into it starts partway.
  assert.equal(leadTransitionState({...base, positionMs: 100000}).phase, 'idle');
  assert.ok(leadTransitionState({...base, positionMs: 199250}).progress > 0.7);
  const svc = read('LomaTunes-app-for-Android/src/services/playerSettingsService.js');
  assert.match(svc, /TRANSITION_LEAD_DEFAULT_MS = 1500/);
  assert.match(svc, /TRANSITION_LEAD_MAX_MS = 10000/);
  assert.match(svc, /profileScopedKey\(KEY\)/);
  const menu = read('LomaTunes-app-for-Android/src/screens/player/PlayerSettingsMenu.js');
  assert.match(menu, /Player/);
  assert.match(menu, /Transição LomaMix/);
  const hook = read('LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /adoptTrack/); // natural end lands revealed
  assert.match(hook, /leadTransitionState/);
});
