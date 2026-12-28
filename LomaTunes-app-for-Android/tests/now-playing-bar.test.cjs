const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const readWindows = (file) => fs.readFileSync(
  path.join(root, '..', 'LomaTunes-app-for-Windows', file), 'utf8',
);

test('bottom now-playing bar: cover, identity, transport, seek, open Player', () => {
  const bar = read('src/components/NowPlayingBar.js');
  assert.match(bar, /export const NOW_PLAYING_BAR_HEIGHT = 76;/);
  assert.match(bar, /track\.title/);
  assert.match(bar, /track\.artist \|\| track\.author/);
  assert.match(bar, /useCachedCover\(track\)/);
  assert.match(bar, /buildArtworkCandidates/);
  // Still cover outside the Player, never rotating.
  assert.doesNotMatch(bar, /Animated\.loop|rotate:/);
  assert.match(bar, /requestPlaybackAction\('previous'\)/);
  assert.match(bar, /requestPlaybackAction\('toggle'\)/);
  assert.match(bar, /requestPlaybackAction\('next'\)/);
  assert.match(bar, /seekToFraction\(x \/ progressWidth\)/);
  assert.match(bar, /seekBy\(-10000\)/);
  assert.match(bar, /seekBy\(10000\)/);
  assert.match(bar, /navigate\?\.\('Player', \{ reattachTrackUri: track\?\.uri/);
  // Hidden where it would duplicate or cover: Player, Auth, picker.
  assert.match(bar, /HIDDEN_ROUTES = new Set\(\['Player', 'Auth', 'ProfilePicker'/);
  // Phone: above the bottom tabs, hidden while the keyboard is up.
  assert.match(bar, /bottomNav && Platform\.OS === 'android'/);
  assert.match(bar, /bottomNav && keyboardOpen/);
  // Progress re-renders are throttled, not per 50ms native sample.
  assert.match(bar, />= 250/);
});

test('top brand no longer duplicates the playing song', () => {
  const top = read('src/components/TopTabBar.js');
  assert.doesNotMatch(top, /nowPlayingTrack|tab-now-playing|miniNowPlaying/);
  assert.match(top, />LomaTunes<\/Text>/);
  assert.match(top, />♪<\/Text>/);
});

test('bar is global on Android and Windows, scenes reserve its height', () => {
  const app = read('App.js');
  assert.match(app, /<NowPlayingBar navigation=\{navigationRef\} routeName=\{currentRoute\}/);
  assert.match(app, /hasTrack \? NOW_PLAYING_BAR_HEIGHT : 0/);
  assert.match(app, /paddingBottom: NOW_PLAYING_BAR_HEIGHT \+ insets\.bottom/);
  const win = readWindows('src/App.js');
  assert.match(win, /<NowPlayingBar navigation=\{navigationRef\} routeName=\{currentRoute\}/);
  // Windows: in-flow slot below navigation (the global overlay was
  // covered on the main tabs); the slot reserves the exact height.
  // Phone-like main instead carries the bar as the tab
  // navigator's in-flow bottom accessory (scene, bar, tabs) and
  // the global slot is suppressed there -- the old
  // nowPlayingBarPhoneSlot negative-margin overlap painted grey
  // over the opaque main scene and must not come back.
  assert.match(win, /shouldShowNowPlayingBar\(currentRoute, hasTrack\)/);
  assert.doesNotMatch(win, /nowPlayingBarPhoneSlot/);
  assert.match(win, /showBar && !\(phoneLike && isMainRoute\)/);
  assert.match(win, /bottomAccessory=\{bottomNav && hasTrack \? \(/);
  assert.match(win, /nowPlayingBarAccessory: \{\n    height: NOW_PLAYING_BAR_HEIGHT,/);
  assert.match(win, /nowPlayingBarSlot: \{\n    height: NOW_PLAYING_BAR_HEIGHT,/);

  assert.match(win, /BarredScene component=\{PlaylistDetailScreen\}/);
});

test('transport drives the registered Player session, one queue only', () => {
  const service = read('src/services/miniPlayerService.js');
  assert.match(service, /export async function requestPlaybackAction/);
  assert.match(service, /dispatchAction\(parsed, false\)/);
  assert.match(service, /playerSession\.onAction\(parsed\)/);
  // No session: toggle/seek fall back to global audio, next/previous
  // never invent a queue.
  assert.match(service, /media\.pauseAudio\(\)/);
  assert.match(service, /media\.seekTo\(parsed\.positionMs\)/);
  const player = read('src/screens/Player.js');
  assert.match(player, /bottom now-playing bar sends its transport/);
  assert.doesNotMatch(player, /if \(!isMiniPlayerAvailable\(\)\) return undefined;\n    return onMiniPlayerAction/);
});

test('bar identity survives video mode and leaving the Player', () => {
  // Video unloads global audio (currentTrack clears) and leaving
  // the Player reloads audio async; the remembered track keeps the
  // bar present outside the Player in the installed app.
  const media = read('src/services/mediaService.js');
  assert.match(media, /export function getNowPlayingTrack\(\) \{ return currentTrack \|\| lastPlaybackTrack; \}/);
  assert.match(media, /lastPlaybackTrack = null;\n  await unloadCurrentSound\(\);/);
  assert.match(media, /\} finally \{\n    \/\/ Identity clears even if the native stop\/unload rejects/);
  const bar = read('src/components/NowPlayingBar.js');
  assert.match(bar, /getNowPlayingTrack\(\) \|\| trackState/);
  // Wrapper carries the stacking above navigator scenes.
  assert.match(bar, /overlay: \{\n    zIndex: 20,/);
  const win = readWindows('src/App.js');
  assert.match(win, /!!getNowPlayingTrack\(\)/);
  const app = read('App.js');
  assert.match(app, /!!getNowPlayingTrack\(\)/);
});
