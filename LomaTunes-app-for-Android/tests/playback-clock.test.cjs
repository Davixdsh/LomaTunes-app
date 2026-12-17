const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure ESM util without a bundler (same pattern as lyrics-engine).
const source = fs.readFileSync(path.join(__dirname, '..', 'src/utils/playbackClock.js'), 'utf8')
  .replace(/^export\s+/gm, '');
const clock = new Function(
  `${source}; return { interpolatedPosition, reanchorPosition, smoothDisplayPosition, isAtTrackEnd, createFinishGuard };`,
)();
const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative), 'utf8');

test('interpolatedPosition: per-frame extrapolation from the real sample', () => {
  const anchor = { pos: 10000, at: 5000 };
  // ~60fps frames like the reference JSON (median 16-17ms between updates).
  assert.equal(clock.interpolatedPosition(anchor, 5016, true, 200000), 10016);
  assert.equal(clock.interpolatedPosition(anchor, 5033, true, 200000), 10033);
  assert.equal(clock.interpolatedPosition(anchor, 5250, true, 200000), 10250);
  // Capped extrapolation: buffering cannot run away from the last sample.
  assert.equal(clock.interpolatedPosition(anchor, 9000, true, 200000), 11000);
  // Never past the duration, frozen while paused, no rewind before anchor.
  assert.equal(clock.interpolatedPosition({ pos: 199900, at: 5000 }, 5600, true, 200000), 200000);
  assert.equal(clock.interpolatedPosition(anchor, 9000, false, 200000), 10000);
  assert.equal(clock.interpolatedPosition(anchor, 4000, true, 200000), 10000);
});

test('reanchor/smooth: a late sample never steps the bar or lyrics backwards', () => {
  const anchor = { pos: 10000, at: 5000 };
  // Sample captured at 10.2s reaches JS at 5.25s wall time, when the frame
  // already painted 10.25s: keep painting from 10.25s, no backward step.
  const next = clock.reanchorPosition(anchor, 10200, 5250, true, 200000);
  assert.deepEqual(next, { pos: 10250, at: 5250 });
  assert.equal(clock.smoothDisplayPosition(10250, { pos: 10200, at: 5250 }, 5250, true, 200000), 10250);
  // A sample ahead of the paint applies immediately (real progress).
  assert.deepEqual(clock.reanchorPosition(anchor, 10400, 5250, true, 200000), { pos: 10400, at: 5250 });
  // A large drop is a seek/track change: snap, do not hold the old position.
  assert.deepEqual(clock.reanchorPosition(anchor, 2000, 5250, true, 200000), { pos: 2000, at: 5250 });
  assert.equal(clock.smoothDisplayPosition(10250, { pos: 2000, at: 5250 }, 5250, true, 200000), 2000);
  // Pausing freezes exactly at the sample.
  assert.deepEqual(clock.reanchorPosition(anchor, 10200, 5250, false, 200000), { pos: 10200, at: 5250 });
  assert.equal(clock.smoothDisplayPosition(10250, { pos: 10200, at: 5250 }, 9000, false, 200000), 10200);
});

test('isAtTrackEnd + finish guard: advance exactly once per finished load', () => {
  assert.equal(clock.isAtTrackEnd(199800, 200000), true);
  assert.equal(clock.isAtTrackEnd(200000, 200000), true);
  assert.equal(clock.isAtTrackEnd(195000, 200000), false);
  assert.equal(clock.isAtTrackEnd(200000, 0), false);

  const guard = clock.createFinishGuard();
  // Pause/resume at the end re-emitting didJustFinish: only the first claim
  // advances the queue; duplicates for the same load are ignored.
  assert.equal(guard.claim('7:audio:track-a'), true);
  assert.equal(guard.claim('7:audio:track-a'), false);
  assert.equal(guard.claim('7:audio:track-a'), false);
  // The next load (new generation) can finish normally.
  assert.equal(guard.claim('8:audio:track-b'), true);
  // Seeking back into the same track clears it so it can finish again.
  guard.clear('7:audio:track-a');
  assert.equal(guard.has('7:audio:track-a'), false);
  assert.equal(guard.claim('7:audio:track-a'), true);
});

test('progress bar and lyrics paint per frame from the shared clock', () => {
  const player = read('src/screens/Player.js');
  assert.match(player, /function SmoothProgressBar/);
  assert.match(player, /requestFrame\(loop\)/);
  assert.match(player, /smoothDisplayPosition/);
  assert.match(player, /reanchorPosition/);

  const lyrics = read('src/components/LyricsView.js');
  // Active line follows the interpolated clock per frame (index change
  // only), not the old 50ms tick; the green fill updates every frame.
  assert.doesNotMatch(lyrics, /setTimeout\(step, 50\)/);
  assert.match(lyrics, /requestFrame\(step\)/);
  assert.doesNotMatch(lyrics, />= 8 \? next : previous/);
});

test('finish handling is one-shot in shared JS, mediaService and Windows', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /createFinishGuard/);
  assert.match(playback, /advanceAfterFinish/);
  assert.match(playback, /isAtTrackEnd\(positionRef\.current/);

  const media = read('src/services/mediaService.js');
  // didJustFinish is an event, not state: it must not ride along on the
  // optimistic pause/resume/seek status callbacks.
  assert.match(media, /didJustFinish: false, isPlaying: false/);
  assert.match(media, /didJustFinish: false, isPlaying: true/);

  const adapter = readWindows('src/adapters/expo-av.windows.js');
  assert.match(adapter, /lastFinishedGeneration/);

  const engine = readWindows('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /m_endedGeneration/);
  // Play after MediaEnded must not restart the finished track.
  assert.match(engine, /EmitStatus\(true\); \/\/ re-report the end/);
});
