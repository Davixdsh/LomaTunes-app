const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';

function loadUtil() {
  const src = read(A + 'src/utils/trackStartWork.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + `
    this.api = {trackStartDeferMs, TRACK_START_QUIET_MS,
      TRACK_START_URGENT_REMAINING_MS, COUNTERPART_GAP_MS};`, sandbox);
  return sandbox.api;
}

test('track-start quiet window defers background work on first lines', () => {
  const u = loadUtil();
  assert.equal(u.TRACK_START_QUIET_MS, 12000);
  // At track start: full quiet window.
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 100000, remainingMs: 180000,
  }), 12000);
  // Halfway through the window.
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 106000, remainingMs: 174000,
  }), 6000);
  // Window over: no deferral.
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 112000, remainingMs: 168000,
  }), 0);
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 200000, remainingMs: 80000,
  }), 0);
});

test('near track end is urgent: no deferral, next stays ready', () => {
  const u = loadUtil();
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 101000, remainingMs: 40000,
  }), 0);
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 101000,
    remainingMs: u.TRACK_START_URGENT_REMAINING_MS,
  }), 0);
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 101000, remainingMs: 180000,
    urgent: true,
  }), 0);
  // Unknown remaining still respects the quiet window.
  assert.equal(u.trackStartDeferMs({
    startedAtMs: 100000, nowMs: 103000, remainingMs: null,
  }), 9000);
});

test('non-essential start work is deferred; playback and lyrics are not', () => {
  const queue = read(A + 'src/screens/player/usePlayerQueue.js');
  // Prefetch window, counterpart fetches, cache maintenance and
  // recommendation rebuild all wait out the quiet window.
  assert.match(queue, /trackStartDeferMs/);
  assert.match(queue, /prefetchDeferTimerRef/);
  assert.match(queue, /counterpartTimerRef/);
  assert.match(queue, /COUNTERPART_GAP_MS/);
  assert.match(queue, /maintenanceTimer = setTimeout\(runCacheMaintenance, waitMs\)/);
  assert.match(queue, /upcomingCount >= 3 \? deferMs\(\) : 0/);
  // Next artwork warm-up deferred in the transition hook.
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /trackStartDeferMs/);
  assert.match(hook, /warmNextArtwork/);
  // Current lyrics fetch stays immediate on track change.
  const player = read(A + 'src/screens/Player.js');
  assert.match(player, /if \(currentTrack\) requestLyrics\(currentTrack\);/);
  assert.doesNotMatch(player, /trackStartDeferMs/);
});
