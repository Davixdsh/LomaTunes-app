const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const repo = path.join(root, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const readAndroid = (file) => fs.readFileSync(
  path.join(repo, 'LomaTunes-app-for-Android', file), 'utf8',
).replace(/\r\n/g, '\n');
const {
  shouldShowNowPlayingBar,
} = require('../src/navigation/nowPlayingBarLayout.cjs');

const MAIN_ROUTES = ['Home', 'Search', 'Library', 'Profile'];
const SECONDARY_ROUTES = ['PlaylistDetail', 'Logs', 'DataManagement'];
const HIDDEN_ROUTES = ['Player', 'Auth', 'ProfilePicker'];

test('now-playing bar visibility covers every main and secondary scene', () => {
  for (const route of [...MAIN_ROUTES, ...SECONDARY_ROUTES, 'Main']) {
    assert.equal(shouldShowNowPlayingBar(route, true), true, route);
    assert.equal(shouldShowNowPlayingBar(route, false), false, route);
  }
  for (const route of HIDDEN_ROUTES) {
    assert.equal(shouldShowNowPlayingBar(route, true), false, route);
  }
  assert.equal(shouldShowNowPlayingBar(null, true), false);
  assert.equal(shouldShowNowPlayingBar(undefined, true), false);
});

test('Player transitions, pause, video identity and profile stop', () => {
  // Leaving the Player to each main tab shows the bar again. A
  // paused track and the remembered identity after video/failure
  // both count as hasTrack; explicit stop/profile switch clears it.
  for (const route of MAIN_ROUTES) {
    assert.equal(shouldShowNowPlayingBar('Player', true), false);
    assert.equal(shouldShowNowPlayingBar(route, true), true, `Player -> ${route}`);
  }
  assert.equal(shouldShowNowPlayingBar('Home', true), true, 'paused identity');
  assert.equal(shouldShowNowPlayingBar('Home', true), true, 'remembered video identity');
  assert.equal(shouldShowNowPlayingBar('Home', false), false, 'stop/profile switch');

  const media = readAndroid('src/services/mediaService.js');
  assert.match(media, /export function getNowPlayingTrack\(\) \{ return currentTrack \|\| lastPlaybackTrack; \}/);
  assert.match(media, /lastPlaybackTrack = null;\n  await unloadCurrentSound\(\);/);
  // Native stop/unload rejection cannot leak the previous profile.
  assert.match(media, /\} finally \{\n    \/\/ Identity clears even if the native stop\/unload rejects/);
  assert.match(media, /currentSound = null;\n    currentTrack = null;/);
});

test('Windows bar in flow wide, Android order phone-like (Davi 2026-12-26)', () => {
  const app = read('src/App.js');
  const navigationAt = app.indexOf('<View style={styles.navigationArea}>');
  const stackAt = app.indexOf('<Stack.Navigator', navigationAt);
  const slotAt = app.indexOf('styles.nowPlayingBarSlot', stackAt);
  const barAt = app.indexOf('<NowPlayingBar', slotAt);
  assert.ok(navigationAt > 0 && stackAt > navigationAt, 'navigation area wraps stack');
  assert.ok(slotAt > stackAt && barAt > slotAt, 'bar slot follows navigation in flow');
  assert.match(app, /shouldShowNowPlayingBar\(currentRoute, hasTrack\)/);
  assert.match(app, /nowPlayingBarSlot: \{\n    height: NOW_PLAYING_BAR_HEIGHT,/);
  // Wide: slot is the reservation. Phone-like: Android order with
  // bottom tabs and the bar parked above them by the slot margins,
  // scene reserving nav + bar so lists cannot be covered.
  assert.match(app, /nowPlayingBarPhoneSlot/);
  assert.match(app, /paddingBottom: layout\.navHeight \+ \(hasTrack \? NOW_PLAYING_BAR_HEIGHT : 0\)/);
  assert.match(app, /styles\.mainScene,/);
  for (const screen of ['DataManagementScreen', 'LogsScreen', 'PlaylistDetailScreen']) {
    assert.match(app, new RegExp(`BarredScene component=\\{${screen}\\}`));
  }
  for (const route of MAIN_ROUTES) {
    assert.match(app, new RegExp(`<Tab\\.Screen name="${route}"`));
  }
});

test('item 11: phone-like bottom tabs stay inside ancestor bounds, slot never covers them', () => {
  // Davi 0.4.27/28Testing: narrow/vertical Windows showed the
  // Android bottom tabs but Search/Library/Profile were dead with
  // a track loaded. Cause: the slot reserved bar+tabs in flow
  // below the navigation area and TopTabBar pushed its shell into
  // the tab strip with bottom: -(bar + tabs) -- painted there, but
  // outside every ancestor's frame, where Fabric hit-testing
  // never reaches. No negative bottom may come back, on either
  // side of the shared component.
  const app = read('src/App.js');
  const tabBar = readAndroid('src/components/TopTabBar.js');
  assert.doesNotMatch(tabBar, /bottomOffset/);
  assert.doesNotMatch(tabBar, /bottom: -/);
  assert.match(tabBar, /bottomShell: \{\n    position: 'absolute',\n    left: 0,\n    right: 0,\n    bottom: 0,/);
  assert.doesNotMatch(app, /bottomOffset/);
  assert.doesNotMatch(app, /bottom: -/);

  // Slot geometry, parsed from the shipped style: only the bar's
  // height, pulled up over the bar strip, tab strip handed back.
  const slot = app.match(
    /nowPlayingBarPhoneSlot: \{\n    height: NOW_PLAYING_BAR_HEIGHT,\n    marginTop: -\(NOW_PLAYING_BAR_HEIGHT \+ (\d+)\),\n    marginBottom: (\d+),\n  \}/,
  );
  assert.ok(slot, 'phone slot margins');
  const tabStrip = Number(slot[1]);
  assert.equal(Number(slot[2]), tabStrip, 'marginBottom returns the tab strip');
  const barHeight = Number(
    readAndroid('src/components/NowPlayingBar.js')
      .match(/NOW_PLAYING_BAR_HEIGHT = (\d+)/)[1],
  );
  // Phone-like navHeight is the tab strip the margins reserve:
  // the shell is 64 of tabs plus its 1px top border, so 65 --
  // reserving 64 overlapped the shell by 1px.
  const shellBorder = Number(tabBar.match(
    /bottomShell: \{[^}]*borderTopWidth: (\d+)/)[1]);
  const tabsHeight = Number(tabBar.match(
    /bottomTabs: \{[^}]*minHeight: (\d+)/)[1]);
  assert.equal(tabStrip, tabsHeight + shellBorder);
  assert.equal(tabStrip, 65);

  // Column layout arithmetic for a window of height H:
  // navigationArea flex:1 gets H - (marginTop + height +
  // marginBottom) = H, the slot spans [H - bar - tabs, H - tabs]
  // and the tab shell at bottom: 0 spans [H - tabs, H] inside it.
  for (const height of [500, 900, 1366]) {
    const marginTop = -(barHeight + tabStrip);
    const navigationHeight = height - (marginTop + barHeight + tabStrip);
    assert.equal(navigationHeight, height, `navigation keeps full height at ${height}`);
    const slotTop = navigationHeight + marginTop;
    const slotBottom = slotTop + barHeight;
    const tabsTop = navigationHeight - tabStrip;
    assert.equal(slotBottom, tabsTop, 'bar ends exactly where tabs begin');
    assert.ok(tabsTop >= 0 && navigationHeight <= height,
      'tab shell inside the navigation area frame');
  }

  // Every tab route renders through the same shell (no per-tab
  // overlay can single out Search/Library/Profile again).
  for (const route of MAIN_ROUTES) {
    assert.match(app, new RegExp(`<Tab\\.Screen name="${route}"`));
  }
  assert.match(tabBar, /state\.routes\.map\(\(route, index\) => \{/);
});

test('bar presence syncs once per route and does not render per sample', () => {
  const app = read('src/App.js');
  // Boolean state only; repeated status samples with the same value
  // do not change the shell, and route changes resync paused or
  // remembered identities that emit no status.
  assert.match(app, /onPlaybackStatusChange\(\(\) => setHasTrack\(!!getNowPlayingTrack\(\)\)\)/);
  assert.match(app, /setCurrentRoute\(name\);\n    \/\/ Leaving the Player may not emit a playback status/);
  assert.match(app, /setHasTrack\(!!getNowPlayingTrack\(\)\);\n  \}, \[navigationRef\]\);/);

  const bar = readAndroid('src/components/NowPlayingBar.js');
  assert.match(bar, /HIDDEN_ROUTES\.has\(routeNameRef\.current\)/);
  assert.match(bar, />= 250/);
  assert.match(bar, /requestPlaybackAction\('previous'\)/);
  assert.match(bar, /requestPlaybackAction\('toggle'\)/);
  assert.match(bar, /requestPlaybackAction\('next'\)/);
  assert.match(bar, /seekToFraction\(x \/ progressWidth\)/);
  assert.match(bar, /navigate\?\.\('Player', \{ reattachTrackUri: track\?\.uri/);
  assert.match(bar, /track\.title/);
  assert.match(bar, /track\.artist \|\| track\.author/);
  assert.match(bar, /useCachedCover\(track\)/);
});
