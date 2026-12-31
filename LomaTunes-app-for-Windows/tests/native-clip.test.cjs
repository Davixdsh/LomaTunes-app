// Native videoclip route (Davi 2026-12-30): image from the
// Windows MediaPlayerElement (muted), audio from
// LomaAudioEngine (WASAPI master clock), synchronised with
// drift correction. The WebView2/Shaka clip route is removed
// entirely; only the separate PO-token mint keeps a hidden
// WebView2. Pure policy compiles and runs here; WinRT wiring
// is pinned by contract -- the CI synthetic-clip gate proves
// pixels/motion/click/drift, Davi's screen is final proof.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');

const root = path.join(__dirname, '..');
const repo = path.join(root, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const readRepo = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');
const clip = () => read('native/LomaTunesPlayer/NativeClipEngine.cpp');
const view = () => read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
const win = () => read('windows/LomaTunesWindows/LomaTunesWindows.cpp');

test('old clip route is gone: no WebVideo/Shaka/page code', () => {
  for (const rel of [
    'native/LomaTunesPlayer/WebVideoEngine.cpp',
    'native/LomaTunesPlayer/WebVideoEngine.h',
    'native/LomaTunesPlayer/WebVideoPolicy.h',
    'native/LomaTunesPlayer/WebVideoStatusLatch.h',
    'native/LomaTunesPlayer/vendor/ShakaDashJs.h',
    'native/LomaTunesPlayer/vendor/shaka-player-LICENSE.txt',
  ]) {
    assert.equal(fs.existsSync(path.join(root, rel)), false, rel);
  }
  const prod = [
    clip(), view(), win(),
    read('native/LomaTunesPlayer/PlayerEngine.cpp'),
    read('src/adapters/PlayerVideoView.windows.js'),
  ].join('\n');
  assert.doesNotMatch(prod, /WebVideoEngine|ShakaDash|shaka/i);
  assert.doesNotMatch(view(), /Controls::WebView2/);
  // PO mint keeps its own isolated hidden WebView2.
  assert.match(read('native/LomaTunesPlayer/PoTokenEngine.cpp'),
    /WebView2/);
});

test('sync policy compiles: locked/nudge/seek bands, ack tolerance', (t) => {
  const compiler = ['g++', 'clang++', 'c++'].find(
    (cmd) => spawnSync(cmd, ['--version']).status === 0);
  if (!compiler) { t.skip('no host C++ compiler'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-clip-'));
  const harness = path.join(dir, 'policy_test.cpp');
  fs.writeFileSync(harness, `
#include "NativeClipPolicy.h"
#include <cassert>
#include <cmath>
using namespace lomatunes::native_clip;
int main() {
  assert(DecideSync(0, 1.0).action == SyncAction::kLocked);
  assert(DecideSync(40, 1.0).action == SyncAction::kLocked);
  auto nudge = DecideSync(200, 1.0);
  assert(nudge.action == SyncAction::kRateNudge);
  assert(nudge.videoRate < 1.0 && nudge.videoRate >= 0.98);
  auto fast = DecideSync(-1000, 1.0);
  assert(fast.action == SyncAction::kRateNudge);
  assert(fast.videoRate > 1.0 && fast.videoRate <= 1.05);
  assert(DecideSync(2000, 1.0).action == SyncAction::kSeekVideo);
  assert(DecideSync(-2000, 1.0).action == SyncAction::kSeekVideo);
  assert(DecideSync(100, 2.0).videoRate <= 2.04);
  assert(SizeWithinTolerance(1366, 1366));
  assert(SizeWithinTolerance(1364, 1366));
  assert(!SizeWithinTolerance(1200, 1366));
  assert(!SizeWithinTolerance(0, 1366));
  assert(!SizeWithinTolerance(1366, 0));
  FullscreenKeyDedupe dedupe;
  assert(dedupe.Accept(false, 1, 1000));
  assert(!dedupe.Accept(false, 2, 1050));
  assert(dedupe.Accept(false, 1, 1060));
  return 0;
}
`);
  const exe = path.join(dir, 'policy_test');
  execFileSync(compiler, ['-std=c++17', '-I',
    path.join(root, 'native/LomaTunesPlayer'), harness, '-o', exe]);
  execFileSync(exe);
});

test('native legs: muted element image, engine audio, master clock', () => {
  const src = clip();
  assert.match(src, /IsMuted\(true\)/);
  assert.match(src, /Volume\(0\)/);
  assert.doesNotMatch(src, /IsVideoFrameServerEnabled\(true\)/);
  assert.match(src, /presentedMediaTimeMs = videoMs/);
  assert.match(src, /AudioEngineFacade::Instance\(\)\.Load/);
  assert.match(src, /DecideSync\(/);
  assert.match(src, /clipRoute|native-media/);
  assert.match(src, /presentedFrames/);
  // Seek settles on frame at target, watchdog + one retry.
  assert.match(src, /seekGeneration/);
  assert.match(src, /seek watchdog/);
  // Buffering hold, ended by audio, occluded hold.
  assert.match(src, /hold audio video-buffering/);
  assert.match(src, /audio\.ended/);
  assert.match(src, /occluded/);
});

test('composition: no opaque ancestors, no permanent transform', () => {
  const nav = read('src/navigation/WindowsNavigators.js');
  const modal = nav.slice(nav.indexOf('function ModalScene'));
  assert.doesNotMatch(modal.slice(0, modal.indexOf('function ')),
    /backgroundColor: '#121212'/);
  assert.match(nav, /entryDone/);
  const app = read('src/App.js');
  assert.doesNotMatch(app, /navigationArea: \{[^}]*backgroundColor/);
  const adapter = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(adapter, /backgroundColor: 'transparent'/);
  // Surface reused across generations (no key remount).
  assert.doesNotMatch(adapter, /key=\{videoSource\.loadGeneration\}/);
  // Overlay until firstFrame AND surface; false honoured.
  assert.match(adapter, /surfaceVisible/);
  assert.match(adapter, /typeof status\?\.surfaceVisible === 'boolean'/);
  // Click wakes HUD; movement does not.
  assert.match(adapter, /pointerDownMs/);
  assert.doesNotMatch(adapter, /onMouseMove|document\.addEventListener\('mousemove'/);
  // Frozen-frame watchdog from heartbeat.
  assert.match(adapter, /presentedFrames/);
  assert.match(adapter, /frameFrozen/);
});

test('gate requires surfaceVisible on Windows, false invalidates', async () => {
  const gatePath = path.join(repo,
    'LomaTunes-app-for-Android/src/utils/videoLoadGate.js');
  const src = fs.readFileSync(gatePath, 'utf8')
    .replace(/export\s+/g, '');
  const mod = {};
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports',
    `${src}\nmodule.exports = {createVideoLoadGate};`)(mod, mod.exports = {});
  const {createVideoLoadGate} = mod.exports;
  const gate = createVideoLoadGate({
    requireSurfaceVisible: true, surfaceTimeoutMs: 50,
    loadTimeoutMs: 5000, firstFrameTimeoutMs: 5000,
  });
  gate.noteLoaded();
  gate.noteFirstFrame();
  let settled = false;
  gate.promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(settled, false, 'no settle without surface ack');
  gate.noteSurfaceVisible(true);
  await gate.promise;
  const gate2 = createVideoLoadGate({
    requireSurfaceVisible: true, surfaceTimeoutMs: 5000,
    loadTimeoutMs: 5000, firstFrameTimeoutMs: 5000,
  });
  gate2.noteLoaded();
  gate2.noteSurfaceVisible(true);
  gate2.noteSurfaceVisible(false);
  gate2.noteFirstFrame();
  let settled2 = false;
  gate2.promise.then(() => { settled2 = true; }, () => { settled2 = true; });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(settled2, false, 'false invalidates earlier ack');
  gate2.noteSurfaceVisible(true);
  await gate2.promise;
});

test('status signature carries click, heartbeat, drift, seek', () => {
  const logic = require('../src/adapters/playerLogic.cjs');
  const base = logic.normalizeStatus({
    isLoaded: true, positionMillis: 1000, durationMillis: 60000,
    mouseActivityMs: 10, pointerDownMs: 20, presentedFrames: 5,
    presentedMediaTimeMs: 1000, driftMs: 12, seekGeneration: 1,
    clipRoute: 'native-media',
  });
  const clicked = {...base, pointerDownMs: 99};
  assert.notEqual(logic.statusSignature(base),
    logic.statusSignature(clicked));
  const moved = {...base, mouseActivityMs: 55};
  assert.notEqual(logic.statusSignature(base),
    logic.statusSignature(moved));
  const frozen = {...base, presentedFrames: 6};
  assert.notEqual(logic.statusSignature(base),
    logic.statusSignature(frozen));
});

test('flip waits final frame; next extracts known counterpart', () => {
  const playback = readRepo(
    'LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /requireSurfaceVisible: Platform\.OS === 'windows'/);
  assert.match(playback, /PLAYER_FINAL_FRAME_TIMEOUT/);
  assert.match(playback, /officialClipCounterpart\(track\)\)/);
  const player = readRepo('LomaTunes-app-for-Android/src/screens/Player.js');
  assert.match(player, /Math\.max\(0, screenHeight - 52\)/);
  assert.doesNotMatch(player, /Math\.max\(240, screenHeight/);
});

test('F11 restores pre-fullscreen rect and revalidates surface', () => {
  const src = win();
  assert.match(src, /g_preFullscreenRect/);
  assert.match(src, /g_preFullscreenMaximized/);
  assert.match(src, /WM_LBUTTONDOWN/);
  assert.match(src, /ReportPointerDown/);
});

test('mint: final origin, visitor required, coalesced, budgets', () => {
  const mint = read('native/LomaTunesPlayer/PoTokenEngine.cpp');
  assert.match(mint, /finalOriginReady/);
  assert.match(mint, /mintSentOnFinalOrigin/);
  assert.match(mint, /www\.youtube\.com/);
  assert.match(mint, /visitor-missing/);
  assert.match(mint, /budgetMs/);
  assert.match(mint, /coalesce/);
  const media = readRepo(
    'LomaTunes-app-for-Android/src/services/mediaService.js');
  assert.match(media, /minted\.token && minted\.visitor/);
  assert.match(media, /poTokenMintInFlight/);
});

test('pop-up: reset per decision, loading mount, shell disabled', () => {
  const prompt = readRepo('LomaTunes-app-for-Android/src/components/UpdatePrompt.js');
  assert.match(prompt, /boxLaidOut/);
  assert.match(prompt, /setUpdatePromptOpen/);
  const home = readRepo('LomaTunes-app-for-Android/src/screens/Home.js');
  assert.ok((home.match(/<UpdatePrompt/g) || []).length >= 2,
    'mounted in loading and loaded branches');
  const app = read('src/App.js');
  assert.match(app, /isUpdatePromptOpen|promptOpen/);
  assert.match(app, /pointerEvents=\{promptOpen \? 'none'/);
});

test('CI harness: synthetic clip pixel/motion/click/drift gate', () => {
  const app = read('src/App.js');
  assert.match(app, /CiVideoHarness/);
  assert.match(app, /loma-ci:clip-video\.mp4/);
  assert.match(app, /ci-clip status/);
  const check = read('scripts/check-ui.ps1');
  assert.match(check, /native clip gate/);
  assert.match(check, /changedRatio/);
  assert.match(check, /maxAbsDriftMs/);
  assert.match(check, /centre click did not wake HUD/);
  assert.match(clip(), /loma-ci:/);
  // Remote route is the gate now: fragmented fixture via
  // range server, sentinel header, ranged-read evidence.
  assert.match(app, /127\.0\.0\.1:18765\/clip-frag\.mp4/);
  assert.match(app, /LomaTunes-CI/);
  assert.match(check, /range-server\.py/);
  assert.match(check, /ranged 206 hits/);
  const frag = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'scripts',
      'ci-synthetic', 'clip-frag.mp4'));
  for (const box of ['moof', 'sidx', 'mvex']) {
    assert.ok(frag.includes(Buffer.from(box)),
      `fragmented fixture must contain ${box}`);
  }
  // Stream exposes the combined interface MF queries for;
  // separate IRandomAccessStream+IContentTypeProvider gave
  // E_NOINTERFACE on Davi's machine (0.4.133Testing).
  const stream = read('native/LomaTunesPlayer/HttpRangeStream.h');
  assert.match(stream, /IRandomAccessStreamWithContentType/);
});

test('cover follows version: square studio beats proven clip thumb', () => {
  const vm = require('node:vm');
  const src = readRepo('LomaTunes-app-for-Android/src/utils/artworkUrl.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + `
    this.api = {buildArtworkCandidates, initialArtworkCandidateIndex,
      rememberArtworkLoaded, settledArtworkUrl};`, sandbox);
  const u = sandbox.api;
  const clipThumb = 'https://i.ytimg.com/vi/E8i32NXMxnc/maxresdefault.jpg';
  u.rememberArtworkLoaded(clipThumb, 16 / 9);
  const square = 'https://yt3.googleusercontent.com/abc=w1080-h1080-c';
  const candidates = u.buildArtworkCandidates(
    square, 'E8i32NXMxnc', clipThumb, true);
  // Square intent first, no guessed rectangular ytimg rival,
  // and the proven clip thumb does not jump the queue.
  assert.equal(candidates[0], square);
  assert.ok(!candidates.slice(0, -1).includes(clipThumb)
    || candidates.indexOf(clipThumb) > 0);
  assert.equal(u.initialArtworkCandidateIndex(candidates), 0);
  assert.equal(u.initialArtworkCandidateIndex([square, clipThumb]), 0);
});

test('clip click wakes HUD: pointer message + island PointerPressed', () => {
  // Davi 0.4.145: clip image finally paints, click never
  // woke the UI and clip mode had no exit until track end.
  // CI 0.4.142 log: centre click produced NO pointer-down
  // log -- legacy WM_LBUTTONDOWN is not delivered over a
  // WinUI/RNW Composition island; WM_POINTERDOWN and the
  // island root PointerPressed are the real input stages.
  const src = win();
  assert.match(src, /WM_POINTERDOWN/);
  assert.match(src, /ReportPointerDown\(\s*message == WM_POINTERDOWN/);
  const viewSrc = view();
  // Island press dispatch: WM_POINTERDOWN never reaches
  // the hook (0.4.149 CI), a HUD-shaped hole just dropped
  // button clicks (0.4.150/151 CI) and
  // ProcessesPointerInput(false) throws InvalidOperation
  // on the RNW-owned link (0.4.156-158 CI). So every press
  // is reported WITH coordinates and JS hit-tests the HUD
  // control rects, dispatching the real action.
  assert.match(viewSrc, /ApplyHudRect/);
  assert.match(viewSrc, /ReportPointerDown\("xaml", x, y\)/);
  assert.match(viewSrc, /GetCurrentPoint\(element\)/);
  const adapter3 = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(adapter3, /dispatchIslandPress/);
  assert.match(adapter3, /onControlLayout/);
  assert.match(adapter3, /player-media-toggle/);
  const spec = read('src/specs/LomaTunesVideoViewNativeComponent.ts');
  assert.match(spec, /hudWidth/);
  const adapter2 = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(adapter2, /onHudLayout/);
  assert.match(adapter2, /hudRect=\{hudRect\}/);
  // Element itself stays unfocusable/hit-test invisible.
  assert.match(viewSrc, /m_element\.IsHitTestVisible\(false\)/);
  // One physical click, one JS wake: dedupe + source log.
  const engine = clip();
  assert.match(engine, /pointer down source=/);
  assert.match(engine, /< 250\) return/);
  // HUD above surface, explicitly clickable.
  const adapter = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(adapter, /hud: \{zIndex: 10, pointerEvents: 'auto'\}/);
  // Exit without HUD: V flips, Esc closes, N next (App.js).
  const app = read('src/App.js');
  assert.match(app, /flipMediaType/);
  assert.match(app, /KeyV/);
  const player = readRepo('LomaTunes-app-for-Android/src/screens/Player.js');
  assert.match(player, /flipMediaType:/);
  // CI proves the HUD button receives a real mouse click.
  const checkUi = read('scripts/check-ui.ps1');
  assert.match(checkUi, /HUD button received mouse click/);
  assert.match(app, /ci-clip hud button/);
});
