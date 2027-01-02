// Stage 4: central session, queue, lyrics granularity, stale-event guards.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../src/player/playerSession.cjs');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const queue = [{id:'a',title:'A'},{id:'b',title:'B'},{id:'c',title:'C'}];

test('native status is truth: click alone never marks playing', () => {
  const s = S.createSession(); const g = S.beginLoad(s, queue[0], queue, 0);
  assert.equal(s.state, 'loading');
  S.applyNativeStatus(s, g, {isLoaded:true,isPlaying:false,positionMillis:10,durationMillis:1000});
  assert.equal(s.state, 'paused');
  S.applyNativeStatus(s, g, {isLoaded:true,isPlaying:true,positionMillis:20});
  assert.equal(s.state, 'playing'); assert.equal(s.positionMs, 20);
});

test('late events from previous track are discarded (rapid switching)', () => {
  const s = S.createSession();
  const g1 = S.beginLoad(s, queue[0], queue, 0);
  const g2 = S.beginLoad(s, queue[1], queue, 1);
  assert.equal(S.applyNativeStatus(s, g1, {isPlaying:true,positionMillis:999}), false);
  assert.equal(s.track.id, 'b'); assert.equal(s.positionMs, 0);
  assert.equal(S.applyNativeStatus(s, g2, {isPlaying:true,positionMillis:5}), true);
});

test('queue next/previous, bounds and restart rule', () => {
  const s = S.createSession(); S.beginLoad(s, queue[0], queue, 0);
  assert.equal(S.queueMove(s, 1).id, 'b');
  assert.equal(S.queueMove(s, 1).id, 'c');
  assert.equal(S.queueMove(s, 1), null); assert.equal(s.index, 2);
  s.positionMs = 9000; assert.equal(S.previousAction(s), 'restart');
  s.positionMs = 100; assert.equal(S.previousAction(s), 'previous');
});

test('mode switch keeps queue/index/track and lyrics identity', () => {
  const s = S.createSession();
  S.beginLoad(s, queue[1], queue, 1, 'audio');
  s.lyrics = {status:'ready', trackKey:'b', data:{lines:[]}};
  S.beginLoad(s, queue[1], queue, 1, 'video');
  assert.equal(s.index, 1); assert.equal(s.queue.length, 3);
  assert.equal(s.lyrics.status, 'ready'); // no needless refetch same track
});

test('expired URL renewal is bounded and friendly', () => {
  const s = S.createSession(); S.beginLoad(s, queue[0], queue, 0);
  const expired = {error:'x', errorCode:'STREAM_URL_EXPIRED', httpStatus:403};
  assert.equal(S.shouldRenew(s, expired), true);
  assert.equal(S.shouldRenew(s, expired), true);
  assert.equal(S.shouldRenew(s, expired), false);
  assert.match(S.friendlyError(expired), /expirou/);
  assert.equal(S.shouldRenew(s, {error:'network'}), false);
});

test('volume, mute restore and seek clamp', () => {
  const s = S.createSession();
  assert.equal(S.setVolume(s, 0.4), 0.4);
  assert.equal(S.toggleMute(s), 0);
  assert.equal(S.toggleMute(s), 0.4);
  assert.equal(S.clampSeek(99999, 1000), 1000);
  assert.equal(S.clampSeek(-5, 1000), 0);
});

test('SMTC repeated button de-duplicated, distinct accepted', () => {
  const s = S.createSession();
  assert.equal(S.acceptMediaButton(s, 'next', 1000), true);
  assert.equal(S.acceptMediaButton(s, 'next', 1100), false);
  assert.equal(S.acceptMediaButton(s, 'previous', 1150), true);
  assert.equal(S.acceptMediaButton(s, 'next', 2000), true);
});

test('lyrics granularity preserved, never invented', () => {
  assert.equal(S.normalizeLyrics({synced:true,lines:[{time:1,text:'a'}]}).syncLevel, 'line');
  assert.equal(S.normalizeLyrics({lines:[{time:1,text:'a',words:[{time:1,text:'a'}]}]}).syncLevel, 'word');
  assert.equal(S.normalizeLyrics({lines:[{time:1,text:'a',syllables:[{time:1,text:'a'}]}]}).syncLevel, 'syllable');
  assert.equal(S.normalizeLyrics({plainText:'a'}).syncLevel, 'plain');
});

test('lyric sync follows real position incl. pause/seek positions', () => {
  const lines = [{time:0,text:'a'},{time:10,text:'b'},{time:20,text:'c'}];
  assert.equal(S.activeLyricIndex(lines, 0), 0);
  assert.equal(S.activeLyricIndex(lines, 15000), 1);
  assert.equal(S.activeLyricIndex(lines, 5000), 0); // seek back
  assert.equal(S.activeLyricIndex(lines, 99999), 2);
});

test('app reuses shared Player/search and metro redirects python bridge', () => {
  const app = read('src/App.js');
  assert.match(app, /LomaTunes-app-for-Android\/src\/screens\/Player/);
  // Full Android interface: Search is the shared screen, not a
  // Windows-only search shell calling searchTracks directly.
  assert.match(app, /LomaTunes-app-for-Android\/src\/screens\/Search/);
  assert.match(app, /accessibilityLabel/);
  const metro = read('metro-resolver.cjs');
  assert.match(metro, /src\/native\/YtDlpBridge\.js/);
  assert.match(metro, /YtDlpBridge\.windows\.js/);
});

test('adapter generation guard, polling cleanup, no sensitive logs', () => {
  const a = read('src/adapters/expo-av.windows.js');
  assert.match(a, /beginLoad\(session/);
  assert.match(a, /applyNativeStatus\(session, generation/);
  assert.match(a, /clearInterval\(pollTimer\)/);
  assert.ok(!a.includes('console.log'));
});
