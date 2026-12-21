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

test('progress bar and karaoke fill animate natively without React state or JS per frame', () => {
  const player = read('src/screens/Player.js');
  assert.match(player, /function SmoothProgressBar/);
  // No JS rAF paint loop: every JS Animated write was a Fabric
  // commit over the full-screen backdrop while playing (0.6.3:
  // 40-50% CPU playing, 0-0.7% paused). Native driver only.
  assert.doesNotMatch(player, /requestFrame\(/);
  assert.match(player, /Animated\.timing\(fillValue, \{[\s\S]*?useNativeDriver: true/);
  assert.match(player, /smoothDisplayPosition/);
  assert.match(player, /reanchorPosition/);
  assert.doesNotMatch(player, /setDisplayMs/);

  // LyricsView is split into siblings; karaoke fill lives in LyricsKaraoke.
  const lyrics = read('src/components/LyricsView.js') + read('src/components/LyricsKaraoke.js');
  // Karaoke fill is a counter-translated transform clip driven by
  // one native-driver timing per segment (no per-frame React state,
  // no layout property animated, no JS writes per frame).
  assert.doesNotMatch(lyrics, /requestFrame\(loop\)/);
  assert.doesNotMatch(lyrics, /width: fillValue/);
  assert.match(lyrics, /outputRange: \[-width, 0\]/);
  assert.match(lyrics, /outputRange: \[width, 0\]/);
  assert.match(lyrics, /Animated\.timing\(value, \{[\s\S]*?useNativeDriver: true/);
  assert.doesNotMatch(lyrics, /setDisplayMs/);
  // Active line wakes at the next line boundary, not every frame.
  assert.doesNotMatch(lyrics, /requestFrame\(step\)/);
  assert.match(lyrics, /setTimeout\(step, Math\.min\(1000/);
  // Line scroll is the native animation, not a JS scrollTo per frame.
  assert.match(lyrics, /scroll\.scrollTo\(\{ y: desired, animated: !reduceMotion \}\)/);
  assert.doesNotMatch(lyrics, /position\.addListener/);

  // No cover-rotation loop outside the Player competing with the
  // karaoke fill; backdrop uses a small rendition, position 1000ms.
  const bar = read('src/components/TopTabBar.js');
  assert.doesNotMatch(bar, /Animated\.loop/);
  assert.doesNotMatch(bar, /rotate:/);
  const audioView = read('src/screens/player/PlayerAudioView.js');
  assert.match(audioView, /backdropArtworkUrl\(currentTrack\.artworkUrl\)/);
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /publishNow - lastPublished\.at >= 1000/);
  // Shared clock anchored every native sample; segment fills are
  // scheduled from it and drift-checked twice a second.
  assert.match(playback, /playbackClockRef\.current = reanchorPosition/);
  assert.match(lyrics, /Math\.abs\(actual - expected\) > 180/);
  assert.match(lyrics, /playbackClockRef/);
  // Queue advance autoplays; stale paused flip seek cannot pause next song.
  assert.match(playback, /loadAndPlay\(q\[nextIndex\], 'audio', \{ autoplay: true \}\)/);
  assert.match(playback, /opts\.autoplay === true/);
  assert.match(playback, /getPrefetchedStream\(track, 'video'\)/);
});

test('finish handling is one-shot in shared JS and mediaService', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /createFinishGuard/);
  assert.match(playback, /advanceAfterFinish/);
  assert.match(playback, /isAtTrackEnd\(positionRef\.current/);

  const media = read('src/services/mediaService.js');
  // didJustFinish is an event, not state: it must not ride along on the
  // optimistic pause/resume/seek status callbacks.
  assert.match(media, /didJustFinish: false, isPlaying: false/);
  assert.match(media, /didJustFinish: false, isPlaying: true/);

});

test('native position samples every 50ms, React publish stays 1000ms', () => {
  const media = read('src/services/mediaService.js');
  assert.match(media, /progressUpdateIntervalMillis: 50/);
  const video = read('src/screens/player/PlayerVideoView.js');
  assert.match(video, /progressUpdateIntervalMillis=\{50\}/);
  const playback = read('src/screens/player/usePlayerPlayback.js');
  // Anchor re-anchors per sample; state publishes only on change/1000ms.
  assert.match(playback, /publishNow - lastPublished\.at >= 1000/);
  assert.match(playback, /status\.isPlaying !== isPlayingRef\.current/);
});
