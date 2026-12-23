const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';

test('LomaMix stage 1: TransitionPlan contract, 900ms visual', () => {
  const util = read(A + 'src/utils/lomaMixTransition.js');
  assert.match(util, /LOMAMIX_VISUAL_DURATION_MS = 900/);
  assert.match(util, /outgoingTrackId/);
  assert.match(util, /incomingTrackId/);
  assert.match(util, /generation/);
  assert.match(util, /source: 'visual'/);
  // Flip safety: same identity never transitions.
  assert.match(util, /prev !== next/);
});

test('LomaMix stage 1: one progress drives cover and backdrop layers', () => {
  const view = read(A + 'src/screens/player/PlayerAudioView.js');
  assert.match(view, /useLomaMixTransition\(currentTrack, nextTrack\)/);
  // Outgoing cover foreground + outgoing backdrop, same opacity.
  assert.equal((view.match(/opacity: outgoingOpacity/g) || []).length, 2);
  assert.match(view, /blurRadius=\{24\}/);
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /Animated\.timing\(progress/);
  assert.match(hook, /useNativeDriver: true/);
  assert.match(hook, /shouldTransition\(previous, currentTrack\)/);
  // No zoom/movement exaggeration.
  assert.doesNotMatch(hook, /scale|translate/);
});

// --- Corrective review: behavioral tests (execute the real util) ---
const vm = require('node:vm');
function loadUtil() {
  const src = read(A + 'src/utils/lomaMixTransition.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + `
    this.api = {trackIdentity, shouldTransition, createTransitionPlan,
      layerOpacities, transitionAction, isCurrentGeneration,
      readinessAfter, LOMAMIX_VISUAL_DURATION_MS, LOMAMIX_INCOMING_WAIT_MS};`,
    sandbox);
  return sandbox.api;
}
const track = (id, extra = {}) => ({videoId: id, artworkUrl: 'https://x/' + id, ...extra});

test('LomaMix identity: flip same track never transitions, real change does', () => {
  const u = loadUtil();
  const audio = track('aaaaaaaaaaa');
  const clip = track('aaaaaaaaaaa', {mediaType: 'video', artworkUrl: 'https://x/other'});
  assert.equal(u.shouldTransition(audio, clip), false);
  assert.equal(u.shouldTransition(audio, track('bbbbbbbbbbb')), true);
  assert.equal(u.shouldTransition(null, audio), false); // first track
  assert.equal(u.shouldTransition(audio, null), false);
  // Same-track metadata / cover-resolution update: no transition.
  assert.equal(u.shouldTransition(audio, track('aaaaaaaaaaa', {title: 'new', artworkUrl: 'https://x/hi'})), false);
  assert.equal(u.trackIdentity({id: 42}), '42');
  assert.equal(u.trackIdentity({}), null);
});

test('LomaMix generation: interrupted plan cannot clear newer outgoing', () => {
  const u = loadUtil();
  const p1 = u.createTransitionPlan(track('aaaaaaaaaaa'), track('bbbbbbbbbbb'), 1);
  const p2 = u.createTransitionPlan(track('bbbbbbbbbbb'), track('ccccccccccc'), 2);
  assert.equal(u.isCurrentGeneration(p1, 2), false);
  assert.equal(u.isCurrentGeneration(p2, 2), true);
  assert.equal(p2.durationMs, 900);
  assert.equal(u.createTransitionPlan(track('a'), track('b'), 3, -5).durationMs, 900);
  assert.equal(u.createTransitionPlan(track('a'), track('b'), 3, NaN).durationMs, 900);
});

test('LomaMix readiness: pending waits, ready/failed fade, timeout falls back', () => {
  const u = loadUtil();
  const a = track('aaaaaaaaaaa'); const b = track('bbbbbbbbbbb');
  assert.equal(u.transitionAction(a, b, 'pending'), 'wait');
  assert.equal(u.transitionAction(a, b, 'ready'), 'fade');
  assert.equal(u.transitionAction(a, b, 'failed'), 'fade');
  assert.equal(u.transitionAction(a, b, 'unknown'), 'fade');
  assert.equal(u.transitionAction(a, a, 'pending'), 'none');
  assert.equal(u.readinessAfter('pending', 'load'), 'ready');
  assert.equal(u.readinessAfter('pending', 'error'), 'failed');
  assert.equal(u.readinessAfter('pending', 'timeout'), 'failed');
  assert.equal(u.readinessAfter('ready', 'timeout'), 'ready');
  assert.ok(u.LOMAMIX_INCOMING_WAIT_MS > 0);
});

test('LomaMix same progress: cover and backdrop opacities move together', () => {
  const u = loadUtil();
  for (const t of [0, 0.25, 0.5, 1]) {
    const o = u.layerOpacities(t);
    assert.equal(o.outgoing, 1 - t);
    assert.equal(o.incoming, 1);
  }
  assert.equal(u.layerOpacities(2).outgoing, 0);
  assert.equal(u.layerOpacities(-1).outgoing, 1);
});

test('LomaMix Windows adapter: shared hook, layers, same progress', () => {
  const win = read('LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js');
  assert.match(win, /useLomaMixTransition\(currentTrack, nextTrack\)/);
  assert.match(win, /screens\/player\/useLomaMixTransition/);
  // Outgoing cover over incoming; outgoing backdrop below tint.
  assert.ok(win.indexOf('outgoingBackdropOpacity') < win.indexOf('backdropTint'));
  assert.match(win, /Animated\.multiply\(outgoingOpacity, 0\.42\)/);
  assert.match(win, /opacity: outgoingOpacity/);
  // Backdrop still inside ScrollView tree (before audioLayout content).
  assert.ok(win.indexOf('<ScrollView') < win.indexOf('layerStyles.backdrop,'));
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /useLayoutEffect/);
  assert.match(hook, /Image\.prefetch/);
  assert.match(hook, /mountedRef/);
  const player = read(A + 'src/screens/Player.js');
  assert.match(player, /nextTrack=\{upcomingQueue\[0\] \|\| null\}/);
});

test('Metro resolves PlayerAudioView to the Windows adapter', () => {
  const config = require('../metro.config.js');
  const ctx = {resolveRequest: (c, m) => ({type: 'fallback', moduleName: m})};
  for (const name of ['./player/PlayerAudioView', './player/PlayerAudioView.js']) {
    const resolved = config.resolver.resolveRequest(ctx, name, 'windows');
    assert.equal(resolved.type, 'sourceFile');
    assert.ok(resolved.filePath.endsWith(
      path.join('src', 'adapters', 'PlayerAudioView.windows.js')), resolved.filePath);
  }
});
