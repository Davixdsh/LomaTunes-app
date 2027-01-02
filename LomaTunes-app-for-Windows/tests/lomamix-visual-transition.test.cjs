const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';

test('LomaMix stage 1: TransitionPlan contract, 1200ms visual', () => {
  const util = read(A + 'src/utils/lomaMixTransition.js');
  assert.match(util, /LOMAMIX_VISUAL_DURATION_MS = 1200/);
  assert.match(util, /outgoingTrackId/);
  assert.match(util, /incomingTrackId/);
  assert.match(util, /generation/);
  assert.match(util, /source: 'visual'/);
  // Flip safety: same identity never transitions.
  assert.match(util, /prev !== next/);
});

test('LomaMix stage 1: one progress drives cover and backdrop layers', () => {
  const view = read(A + 'src/screens/player/PlayerAudioView.js');
  assert.match(view, /useLomaMixTransition\(currentTrack, nextTrack,/);
  // Outgoing cover foreground + outgoing backdrop, same opacity.
  assert.equal((view.match(/opacity: outgoingOpacity/g) || []).length, 1);
  assert.equal((view.match(/opacity: outgoingBackdropOpacity/g) || []).length, 1);
  assert.match(view, /blurRadius=\{24\}/);
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /setProgress\(easeInOutProgress\(raw\)\)/);
  assert.doesNotMatch(hook, /Animated\.timing/);
  assert.match(hook, /controller\.trackChanged\(previous, track\)/);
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
      layerOpacities, animatedLayerOpacities, easeInOutProgress, transitionAction, isCurrentGeneration,
      readinessAfter, initialArtworkReadiness, artworkReadinessAfter, artworkSettled, artworkEventAccepted, artworkEventUriAccepted, useNativeDriverForPlatform,
      createTransitionController, LOMAMIX_VISUAL_DURATION_MS, LOMAMIX_INCOMING_WAIT_MS};`,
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
  assert.equal(p2.durationMs, 1200);
  assert.equal(u.createTransitionPlan(track('a'), track('b'), 3, -5).durationMs, 1200);
  assert.equal(u.createTransitionPlan(track('a'), track('b'), 3, NaN).durationMs, 1200);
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
  assert.match(win, /useLomaMixTransition\(currentTrack, nextTrack,/);
  assert.match(win, /screens\/player\/useLomaMixTransition/);
  // Outgoing cover over incoming; outgoing backdrop below tint.
  assert.ok(win.indexOf('outgoingBackdropOpacity') < win.indexOf('backdropTint'));
  assert.match(win, /backdropAlpha: 0\.42/);
  assert.match(win, /opacity: outgoingOpacity/);
  // Backdrop still inside ScrollView tree (before audioLayout content).
  assert.ok(win.indexOf('<ScrollView') < win.indexOf('layerStyles.backdrop,'));
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /useLayoutEffect/);
  assert.match(hook, /Image\.prefetch/);
  assert.match(hook, /mountedRef/);
  const player = read(A + 'src/screens/Player.js');
  // Next preview track derives from upcomingQueue[0], with the
  // settled (square) cover when the clip breaker converted it.
  assert.match(player, /nextTrack=\{nextDisplayTrack\}/);
  assert.match(player, /settledArtworkUrl\(upcomingQueue\[0\], 'audio'\)/);
});

test('Metro resolves PlayerAudioView to the Windows adapter', () => {
  // Execute the resolver directly: metro.config.js needs
  // node_modules, metro-resolver.cjs is the same code path.
  const {createResolveRequest} = require('../metro-resolver.cjs');
  const resolveRequest = createResolveRequest(path.join(__dirname, '..'));
  const ctx = {resolveRequest: (c, m) => ({type: 'fallback', moduleName: m})};
  for (const name of ['./player/PlayerAudioView', './player/PlayerAudioView.js']) {
    const resolved = resolveRequest(ctx, name, 'windows');
    assert.equal(resolved.type, 'sourceFile');
    assert.ok(resolved.filePath.endsWith(
      path.join('src', 'adapters', 'PlayerAudioView.windows.js')), resolved.filePath);
  }
});

// --- Davi review 2026-12-23: identity vs metadata, prefetch vs ready ---
function harness(settledIds = new Set()) {
  const u = loadUtil();
  const animations = []; const outgoingLog = []; const timers = [];
  const controller = u.createTransitionController({
    startAnimation: (plan, onFinished) => {
      const anim = {plan, stopped: false, finish: onFinished,
        stop() { this.stopped = true; }};
      animations.push(anim); return anim;
    },
    onOutgoingChange: t => outgoingLog.push(t ? t.videoId : null),
    schedule: (fn, ms) => { const t = {fn, ms, cancelled: false};
      timers.push(t); return () => { t.cancelled = true; }; },
    isArtworkSettled: id => settledIds.has(id),
    onWaitTimeout: () => {},
  });
  return {u, controller, animations, outgoingLog, timers, settledIds};
}
const trackA = () => track('aaaaaaaaaaa'); const trackB = (x={}) => track('bbbbbbbbbbb', x);
const trackC = () => track('ccccccccccc');

test('LomaMix lifecycle: B metadata/counterpart/cover update does not stop A->B', () => {
  const h = harness(new Set(['bbbbbbbbbbb']));
  h.controller.trackChanged(trackA(), trackB());
  assert.equal(h.animations.length, 1);
  h.controller.metadataUpdated(trackB({title: 'new'}));
  h.controller.metadataUpdated(trackB({counterpart: {videoId: 'x'}}));
  h.controller.metadataUpdated(trackB({artworkUrl: 'https://x/hi-res'}));
  assert.equal(h.animations[0].stopped, false);
  h.animations[0].finish(); // existing animation ends, layer removed
  assert.deepEqual(h.outgoingLog, ['aaaaaaaaaaa', null]);
});

test('LomaMix lifecycle: B->C interrupts A->B, stale finish cannot clear', () => {
  const h = harness(new Set(['bbbbbbbbbbb', 'ccccccccccc']));
  h.controller.trackChanged(trackA(), trackB());
  h.controller.trackChanged(trackB(), trackC());
  assert.equal(h.animations[0].stopped, true);
  assert.equal(h.controller.generation, 2);
  h.animations[0].finish();
  assert.deepEqual(h.outgoingLog, ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
  h.animations[1].finish();
  assert.deepEqual(h.outgoingLog, ['aaaaaaaaaaa', 'bbbbbbbbbbb', null]);
});

test('LomaMix readiness: prefetch done/unavailable never proves drawable', () => {
  const u = loadUtil();
  let s = u.initialArtworkReadiness('sig');
  s = u.artworkReadinessAfter(s, 'prefetch-start');
  s = u.artworkReadinessAfter(s, 'prefetch-done');
  assert.equal(u.artworkSettled(s), false); // done before component load
  let w = u.artworkReadinessAfter(u.initialArtworkReadiness('s'), 'prefetch-unavailable');
  assert.equal(w.cover, 'pending'); // Windows: not definitive failure
  assert.equal(u.artworkSettled(w), false);
  // Cover proof starts the fade (backdrop shares the progress);
  // requiring the backdrop event held outgoing opaque 1500ms on
  // RNW and the change read as a dry swap (0.1.4Testing).
  s = u.artworkReadinessAfter(s, 'cover-load');
  assert.equal(u.artworkSettled(s), true);
  s = u.artworkReadinessAfter(s, 'backdrop-load');
  assert.equal(u.artworkSettled(s), true);
  let r = u.artworkReadinessAfter(u.initialArtworkReadiness('s'), 'backdrop-load');
  assert.equal(u.artworkSettled(r), false);
  r = u.artworkReadinessAfter(r, 'cover-error'); // failure -> fallback settles
  assert.equal(u.artworkSettled(r), true);
  // Timeout settles with fallback.
  const t = u.artworkReadinessAfter(u.initialArtworkReadiness('s'), 'timeout');
  assert.equal(u.artworkSettled(t), true);
  assert.equal(u.LOMAMIX_INCOMING_WAIT_MS, 1500);
});

test('LomaMix lifecycle: waits for artwork, timeout fades, unmount disposes', () => {
  const h = harness(new Set()); // B not settled
  h.controller.trackChanged(trackA(), trackB());
  assert.equal(h.animations.length, 0); // outgoing held, no early fade
  assert.equal(h.timers[0].ms, 1500);
  h.timers[0].fn(); // timeout -> fade with fallback
  assert.equal(h.animations.length, 1);
  h.controller.dispose(); // unmount during transition
  assert.equal(h.animations[0].stopped, true);
  h.animations[0].finish();
  assert.deepEqual(h.outgoingLog, ['aaaaaaaaaaa']); // no setState after dispose
});

test('LomaMix lifecycle: artwork settling while waiting starts fade once', () => {
  const h = harness(new Set());
  h.controller.trackChanged(trackA(), trackB());
  h.controller.artworkSettled('ccccccccccc'); // wrong track: ignored
  assert.equal(h.animations.length, 0);
  h.controller.artworkSettled('bbbbbbbbbbb');
  assert.equal(h.animations.length, 1);
  assert.equal(h.timers[0].cancelled, true);
  h.controller.artworkSettled('bbbbbbbbbbb'); // no double fade
  assert.equal(h.animations.length, 1);
});

test('LomaMix hook: identity dependency, backdrop callbacks wired both views', () => {
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /\[currentTrack, currentId, controller, readinessFor\]/);
  assert.doesNotMatch(hook, /return \(\) => animation\.stop\(\)/);
  assert.match(hook, /prefetch-unavailable/);
  assert.match(hook, /backdrop-load/);
  for (const view of [A + 'src/screens/player/PlayerAudioView.js',
      'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const src = read(view);
    assert.match(src, /onArtworkLoad=\{onIncomingBackdropLoad\}/);
    assert.match(src, /onArtworkLoad=\{onIncomingArtworkLoad\}/);
  }
});

test('LomaMix lifecycle: outgoing layer uses latest same-id version of A', () => {
  const h = harness(new Set(['bbbbbbbbbbb', 'ccccccccccc']));
  h.controller.trackChanged(null, trackA()); // first track, no fade
  // A updates cover URL, metadata and counterpart while playing.
  const aLatest = {...trackA(), title: 'A (remaster)',
    artworkUrl: 'https://x/a-hi-res', counterpart: {videoId: 'zzzzzzzzzzz'}};
  h.controller.metadataUpdated(aLatest);
  assert.equal(h.controller.generation, 0); // no new generation
  assert.equal(h.controller.latestTrack, aLatest);
  // B starts; caller still passes the stale A object.
  h.controller.trackChanged(trackA(), trackB());
  assert.equal(h.outgoingLog[0], 'aaaaaaaaaaa');
  assert.equal(h.controller.generation, 1);
  // B updates during the active animation: no interruption.
  const bLatest = {...trackB(), artworkUrl: 'https://x/b-hi-res',
    counterpart: {videoId: 'yyyyyyyyyyy'}};
  h.controller.metadataUpdated(bLatest);
  assert.equal(h.animations[0].stopped, false);
  assert.equal(h.controller.generation, 1);
  h.animations[0].finish(); // animation completes, layer removed
  assert.deepEqual(h.outgoingLog, ['aaaaaaaaaaa', null]);
  // Next transition outgoing is latest B, not stale B.
  h.controller.trackChanged(trackB(), trackC());
  assert.equal(h.controller.generation, 2);
  assert.deepEqual(h.outgoingLog, ['aaaaaaaaaaa', null, 'bbbbbbbbbbb']);
  h.animations[1].finish();
  assert.equal(h.outgoingLog[3], null);
});

test('LomaMix lifecycle: outgoing object is the latest A version', () => {
  const u = loadUtil();
  const outgoing = [];
  const c = u.createTransitionController({
    startAnimation: () => ({stop() {}}),
    onOutgoingChange: t => outgoing.push(t),
    schedule: () => () => {},
    isArtworkSettled: () => true,
  });
  c.trackChanged(null, trackA());
  const aLatest = {...trackA(), artworkUrl: 'https://x/a-new'};
  c.metadataUpdated(aLatest);
  c.trackChanged(trackA(), trackB()); // stale previous argument
  assert.equal(outgoing[0], aLatest);
});

test('LomaMix readiness: late old-image events are discarded', () => {
  const u = loadUtil();
  const state = u.initialArtworkReadiness('new-url|');
  assert.equal(u.artworkEventAccepted(state, 'old-url|'), false);
  assert.equal(u.artworkEventAccepted(state, 'new-url|'), true);
  assert.equal(u.artworkEventAccepted(state, null), false);
  assert.equal(u.artworkEventAccepted(null, 'new-url|'), false);
  // Cover failure never settles backdrop and vice versa.
  let s = u.artworkReadinessAfter(state, 'cover-error');
  assert.equal(s.backdrop, 'pending'); // layers stay independent
  assert.equal(u.artworkSettled(s), true); // cover fallback settles
  s = u.artworkReadinessAfter(s, 'backdrop-error');
  assert.equal(u.artworkSettled(s), true);
});

test('LomaMix Windows fade: JS driver on RNW, native on Android', () => {
  const u = loadUtil();
  // Davi Testing 0.1.0Testing video: dry swap, no visible fade.
  // RNW Animated native driver does not animate opacity reliably;
  // the Windows controls adapter already forces the JS driver.
  assert.equal(u.useNativeDriverForPlatform('windows'), false);
  assert.equal(u.useNativeDriverForPlatform('android'), true);
  assert.equal(u.useNativeDriverForPlatform('ios'), true);
});

test('LomaMix artwork event URI validation per layer', () => {
  const u = loadUtil();
  assert.equal(u.artworkEventUriAccepted('https://x/a', ['https://x/a', 'https://x/b']), true);
  assert.equal(u.artworkEventUriAccepted('https://x/old', ['https://x/a']), false);
  assert.equal(u.artworkEventUriAccepted(null, []), true);
  assert.equal(u.artworkEventUriAccepted(null, ['https://x/a']), false);
});

test('LomaMix next preload settles readiness before the change', () => {
  const u = loadUtil();
  // Hidden next cover+backdrop component loads settle both layers,
  // so trackChanged fades immediately instead of holding outgoing
  // opaque over the new title/controls.
  let s = u.initialArtworkReadiness('sig');
  assert.equal(u.artworkSettled(s), false);
  s = u.artworkReadinessAfter(s, 'cover-load');
  assert.equal(u.artworkSettled(s), true); // cover proof is enough
  const animations = [];
  const c = u.createTransitionController({
    startAnimation: (plan, onFinished) => { animations.push(plan); return {stop() {}}; },
    onOutgoingChange() {},
    schedule: () => () => {},
    isArtworkSettled: () => u.artworkSettled(s),
  });
  c.trackChanged(null, trackA());
  c.trackChanged(trackA(), trackB());
  assert.equal(animations.length, 1); // immediate fade, no wait
  assert.equal(c.waitingPlan, null);
});

// --- 0.1.1Testing grey cover/backdrop regression ---
function loadArtworkUrl() {
  const src = read(A + 'src/utils/artworkUrl.js').replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + `\nthis.api = {advanceArtworkCandidate, buildArtworkCandidates};`, sandbox);
  return sandbox.api;
}

test('artwork candidates: stale/duplicate errors never exhaust the list', () => {
  const u = loadArtworkUrl();
  const cands = ['https://x/a1080', 'https://x/a', 'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg'];
  // Error for previous track's URI: ignored.
  assert.equal(u.advanceArtworkCandidate(0, cands, 'https://x/previous-track'), 0);
  // Real failure advances once; duplicate same error ignored after.
  assert.equal(u.advanceArtworkCandidate(0, cands, cands[0]), 1);
  assert.equal(u.advanceArtworkCandidate(1, cands, cands[0]), 1);
  assert.equal(u.advanceArtworkCandidate(1, cands, cands[1]), 2);
  assert.equal(u.advanceArtworkCandidate(2, cands, cands[2]), 3);
  assert.equal(u.advanceArtworkCandidate(3, cands, cands[2]), 3);
  // Rapid skips: each new list starts at 0, old events cannot touch it.
  const next = u.buildArtworkCandidates('https://yt3.googleusercontent.com/abc=s120', 'bbbbbbbbbbb', null, true);
  assert.ok(next.length > 1);
  assert.equal(u.advanceArtworkCandidate(0, next, cands[0]), 0);
});

test('artwork layers are role-keyed and candidate reset is synchronous', () => {
  for (const rel of [A + 'src/screens/player/PlayerAudioView.js',
                     'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const view = read(rel);
    for (const key of ['lomamix-current-cover', 'lomamix-outgoing-cover',
                       'lomamix-current-backdrop', 'lomamix-outgoing-backdrop']) {
      assert.match(view, new RegExp('key=\\{?["`]' + key), rel + ' ' + key);
    }
  }
  const art = read(A + 'src/components/TrackArtwork.js');
  assert.match(art, /attempt\.signature !== signature/);
  assert.doesNotMatch(art, /useEffect\(\(\) => \{\s*setIndex\(0\)/);
  assert.match(art, /candidates\[index\] \|\| loaded/);
});

// --- Audited neighbours 2026-12-23: rectangular art, aspect, expired session ---
function loadArtworkProof() {
  const src = read(A + 'src/utils/artworkUrl.js').replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + `\nthis.api = {buildArtworkCandidates,
    initialArtworkCandidateIndex, rememberArtworkLoaded,
    rememberArtworkFailed, cachedArtworkAspect};`, sandbox);
  return sandbox.api;
}

test('rectangular art: proven candidate carries across transition layers', () => {
  const u = loadArtworkProof();
  // Clip-slot art: maxres does not exist, hqdefault is the proof.
  const cands = u.buildArtworkCandidates(
    'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg', 'aaaaaaaaaaa', null, true);
  assert.match(cands[0], /maxresdefault/);
  assert.equal(u.initialArtworkCandidateIndex(cands), 0); // nothing proven yet
  // Preload layer: maxres 404s / tiny placeholder, hq loads 16:9.
  u.rememberArtworkFailed(cands[0]);
  const hq = cands.findIndex(uri => /hqdefault/.test(uri));
  u.rememberArtworkLoaded(cands[hq], 16 / 9);
  // Current and outgoing layers start at the proven URI, never
  // retrying maxres (transparent outgoing = dry swap/grey flash).
  assert.equal(u.initialArtworkCandidateIndex(cands), hq);
  // A later transient failure does not erase the proof.
  u.rememberArtworkFailed(cands[hq]);
  assert.equal(u.initialArtworkCandidateIndex(cands), hq);
  // Known-failed candidates are skipped even without a proof.
  const other = ['https://x/dead', 'https://x/alive'];
  u.rememberArtworkFailed('https://x/dead');
  assert.equal(u.initialArtworkCandidateIndex(other), 1);
  // All known-failed restarts at 0 (transient network, no grey forever).
  u.rememberArtworkFailed('https://x/alive');
  assert.equal(u.initialArtworkCandidateIndex(other), 0);
});

test('rectangular art: aspect proven by preload applies before the fade', () => {
  const u = loadArtworkProof();
  const cands = u.buildArtworkCandidates(
    'https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg', 'bbbbbbbbbbb', null, true);
  assert.equal(u.cachedArtworkAspect(cands), null);
  u.rememberArtworkLoaded(cands[cands.length - 1], 16 / 9);
  assert.equal(u.cachedArtworkAspect(cands), 16 / 9);
  // Player no longer resets the frame square mid-transition, and
  // TrackArtwork applies the cached aspect in a layout effect.
  const player = read(A + 'src/screens/Player.js');
  assert.doesNotMatch(player, /setArtworkRatio\(1\)/);
  const art = read(A + 'src/components/TrackArtwork.js');
  assert.match(art, /useLayoutEffect/);
  assert.match(art, /cachedArtworkAspect\(candidates\)/);
  assert.match(art, /initialArtworkCandidateIndex\(candidates\)/);
});

test('expired web session: local queue fills, account queue never spliced', () => {
  const src = read(A + 'src/services/recommendationService.js')
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export default \{[\s\S]*?\};\r?\n/m, '').replace(/^export \{[\s\S]*?\};\r?\n/gm, '')
    .replace(/^export /gm, '');
  const sandbox = {console};
  vm.runInNewContext(src + `\nthis.api = {shouldFillLocalQueue, isAccountQueueSource};`, sandbox);
  const {shouldFillLocalQueue} = sandbox.api;
  const page = (source, accountState, n) =>
    ({source, accountState, tracks: Array.from({length: n}, () => ({}))});
  // Stored-but-expired session, short anonymous page: fill locally.
  assert.equal(shouldFillLocalQueue(page('anonymous-radio', 'expired', 2), 50), true);
  assert.equal(shouldFillLocalQueue(page('none', 'expired', 0), 50), true);
  assert.equal(shouldFillLocalQueue(page('web-unproven', 'unproven', 3), 50), true);
  assert.equal(shouldFillLocalQueue(page('anonymous-radio', 'error', 0), 50), true);
  // No session at all: fill (re-enabled local queue).
  assert.equal(shouldFillLocalQueue(page('anonymous-radio', '', 2), 50), true);
  // Proven account queue: exact order, never spliced, even short.
  assert.equal(shouldFillLocalQueue(page('web-account', 'ok', 25), 50), false);
  assert.equal(shouldFillLocalQueue(page('web-youtube', 'ok', 25), 50), false);
  // Full page never fills.
  assert.equal(shouldFillLocalQueue(page('anonymous-radio', 'expired', 50), 50), false);
  // Both build and extension use the same decision.
  const service = read(A + 'src/services/recommendationService.js');
  assert.equal((service.match(/!shouldFillLocalQueue\(radio, maxResults\)/g) || []).length, 2);
  assert.doesNotMatch(service, /maxResults \|\| radio\.accountState/);
});

test('counterpart logged out: requested anonymously, failure retries', () => {
  const queue = read(A + 'src/screens/player/usePlayerQueue.js');
  // Counterpart-only fetch runs regardless of login (no session gate)
  // and a failed fetch is retried on a later queue change.
  assert.match(queue, /recommendationSource: 'youtube-music'/);
  assert.match(queue, /counterpartAttemptedRef\.current\.delete\(videoId\)/);
  const sync = read(A + 'src/utils/counterpartSync.js');
  assert.match(sync, /only delivers counterpart wrappers to authenticated/);
});

// --- 0.1.3Testing entry grey: preload layer painted over current ---
test('Player entry: no hidden preload layer greys the current cover', () => {
  for (const rel of [A + 'src/screens/player/PlayerAudioView.js',
                     'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const view = read(rel);
    // Regression: hidden next-cover/backdrop layers (0.1.1+) made
    // the current cover paint at a few percent opacity over grey
    // on RNW; CI screenshot cover went colourful (0.1.0) -> grey.
    assert.doesNotMatch(view, /lomamix-preload/, rel);
    assert.doesNotMatch(view, /preloadNext/, rel);
    // Sibling order paints layers (outgoing after current); zIndex
    // on RNW composition images could hide the fade (0.1.4Testing).
    assert.match(view, /lomamix-current-cover/);
    assert.match(view, /key="lomamix-outgoing-cover"/);
    assert.match(view, /lomamix-current-backdrop/);
    assert.match(view, /key="lomamix-outgoing-backdrop"/);
    // Outgoing layers never paint the grey placeholder.
    assert.equal((view.match(/transparentPlaceholder/g) || []).length, 4, rel); // outgoing + preview
  }
  const art = read(A + 'src/components/TrackArtwork.js');
  assert.match(art, /transparentPlaceholder && styles\.transparentPlaceholder/);
  assert.match(art, /backgroundColor: 'transparent'/);
  assert.match(art, /placeholder: \{\s*backgroundColor: '#3d3d3d'/);
});

test('Player entry: hidden preload error never settles readiness', () => {
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  // Preload load proves readiness; preload error is ignored (hidden
  // RNW image error is not definitive), visible incoming error and
  // the 1500ms timeout remain the failure paths.
  assert.match(hook, /const onNextArtworkError = useCallback\(\(\) => \{\}, \[\]\)/);
  assert.match(hook, /const onNextBackdropError = useCallback\(\(\) => \{\}, \[\]\)/);
  assert.match(hook, /markNext\('cover', 'cover-load', uri\)/);
  assert.match(hook, /markIncoming\('cover', 'cover-error', uri\)/);
  const u = loadUtil();
  let s = u.initialArtworkReadiness('sig');
  s = u.artworkReadinessAfter(s, 'cover-load'); // preload proof
  assert.equal(u.artworkSettled(s), true); // cover proof starts fade
  s = u.artworkReadinessAfter(s, 'timeout');
  assert.equal(u.artworkSettled(s), true);
});

// --- Davi manual list, automated where CI can prove it ---
test('manual list: rapid skips leave no stuck outgoing layer', () => {
  const h = harness(new Set(['bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd']));
  h.controller.trackChanged(null, trackA());
  h.controller.trackChanged(trackA(), trackB());
  h.controller.trackChanged(trackB(), trackC());
  h.controller.trackChanged(trackC(), track('ddddddddddd'));
  assert.equal(h.controller.generation, 3);
  h.animations[0].finish(); h.animations[1].finish(); // stale
  assert.deepEqual(h.outgoingLog,
    ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
  h.animations[2].finish();
  assert.equal(h.outgoingLog[3], null); // only current clears
});

test('manual list: local queue on, About version 0.4.44Testing', () => {
  const service = read(A + 'src/services/recommendationService.js');
  assert.match(service, /LOCAL_QUEUE_ENABLED = true/);
  // Testing version lives in hotupdate.json (single source); versions
  // always end in Testing.
  const hotConfig = JSON.parse(read('LomaTunes-app-for-Windows/hotupdate.json'));
  assert.equal(hotConfig.versionDisplay, '0.4.44Testing');
  assert.equal(hotConfig.versionNumeric, '0.4.44');
  assert.match(read('.github/workflows/lomatunes-windows.yml'), /hotupdate\.json/);
  // CI enters the Player and screenshots it with colour evidence.
  const ui = read('LomaTunes-app-for-Windows/scripts/check-ui.ps1');
  assert.match(ui, /Click-Element \$result 'first search result'/);
  assert.match(ui, /colorfulRatio/);
  assert.match(ui, /player cover colour diagnostic/);
});

test('LomaMix direction: current visible until lead, gradual reveal', () => {
  const u = loadUtil();
  // Davi 0.1.16Testing: preview mounted under current from track
  // start PAINTED OVER it on RNW -- next cover appeared at track
  // start. Windows proven blend: preview fades in over opaque
  // current (0.1.6Testing). Android: current fades out over the
  // untouched preview (Davi exact design, tree order honoured).
  for (const p of [0, 0.25, 0.5, 0.75, 1]) {
    const win = u.layerOpacities(0, {os: 'windows', leadProgress: p});
    assert.equal(win.current, 1, 'windows current opaque until change');
    assert.equal(win.preview, p, 'windows preview reveals gradually');
    const and = u.layerOpacities(0, {os: 'android', leadProgress: p});
    assert.equal(and.preview, 1, 'android preview untouched');
    assert.equal(and.current, 1 - p, 'android current fades out');
  }
  for (const os of ['windows', 'android']) {
    for (const p of [0, 0.25, 0.5, 0.75, 1]) {
      const skip = u.layerOpacities(p, {os, hasOutgoing: true});
      assert.equal(skip.current, 1, os + ' incoming untouched');
      assert.equal(skip.outgoing, 1 - p, os + ' outgoing fades out');
    }
  }
  // Windows mechanism: current layer remounts on top when the preview
  // appears (key includes preview id), so its fade-out paints over
  // the next layer despite RNW Composition paint order.
  const view = read('LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js');
  assert.match(view, /lomamix-current-cover-\$\{preview/);
  assert.match(view, /lomamix-current-backdrop-\$\{preview/);
  // No visible LomaMix tag/button on the cover (Davi removed it);
  // fade proof gate removed 2026-12-24, Davi tests manually.
  assert.doesNotMatch(view, /Provar transição LomaMix/);
  assert.doesNotMatch(view, />LomaMix<\/Text>/);
  const app = read('LomaTunes-app-for-Windows/src/App.js');
  assert.match(app, /key === 'F9' && appIdentity\?\.testing === true/);
  const ui = read('LomaTunes-app-for-Windows/scripts/check-ui.ps1');
  // Easing is gradual: midpoint half, endpoints exact, monotonic.
  assert.equal(u.easeInOutProgress(0), 0);
  assert.equal(u.easeInOutProgress(1), 1);
  assert.ok(Math.abs(u.easeInOutProgress(0.5) - 0.5) < 1e-9);
  assert.ok(u.easeInOutProgress(0.25) < 0.25);
});

test('preview mounts only in lead window; lyrics match main drivers', () => {
  const hook = read('LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /Preview mounts ONLY inside the lead window/);
  assert.match(hook, /setTimeout\(tick, 250\)/);
  // Main lyrics behaviour: native-driver line opacity, 0.5px karaoke
  // paint threshold. Branch JS-driver + 0.25px froze lyrics then
  // jumped ahead (Davi 0.1.16Testing).
  const lines = read('LomaTunes-app-for-Android/src/components/LyricsLines.js');
  assert.match(lines, /useNativeDriver: true/);
  const karaoke = read('LomaTunes-app-for-Android/src/components/LyricsKaraoke.js');
  assert.match(karaoke, /> 0\.5\)/);
});

test('fade pacing: Animated.Values written per frame, no Player re-render', () => {
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  // Progress must not be React state: setState per frame re-rendered
  // the whole Player tree and RNW committed only a few frames.
  assert.doesNotMatch(hook, /const \[progress, setProgress\] = useState/);
  assert.doesNotMatch(hook, /const \[leadProgress, setLeadProgress\] = useState/);
  assert.match(hook, /new Animated\.Value\(0\)/);
  assert.match(hook, /leadValue\.setValue\(value\)/);
  assert.match(hook, /progressValue\.setValue\(value\)/);
  // No step-skipping threshold on the lead write.
  assert.doesNotMatch(hook, /Math\.abs\(previous - nextProgress\)/);
  // Opacity scoped to artwork layers only (Davi): animated layers
  // are the six lomamix cover/backdrop wrappers, nothing else.
  for (const rel of [A + 'src/screens/player/PlayerAudioView.js',
    'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const view = read(rel);
    assert.match(view, /animatedLayerOpacities\(progressValue, leadValue/, rel);
    assert.equal((view.match(/<Animated\.View key=(?:"lomamix-|\{`lomamix-)/g) || []).length, 6, rel);
  }
  // Interpolation assignment matches layerOpacities semantics.
  const u = loadUtil();
  const fake = () => ({interpolate: (cfg) => cfg});
  const win = u.animatedLayerOpacities(fake(), fake(), {os: 'windows', backdropAlpha: 0.42});
  assert.equal(win.current, 1);
  assert.equal(win.currentBackdrop, 0.42);
  assert.deepEqual([...win.previewBackdrop.outputRange], [0, 0.42]);
  assert.deepEqual([...win.outgoing.outputRange], [1, 0]);
  const and = u.animatedLayerOpacities(fake(), fake(), {os: 'android'});
  assert.equal(and.preview, 1);
  assert.deepEqual([...and.current.outputRange], [1, 0]);
});
