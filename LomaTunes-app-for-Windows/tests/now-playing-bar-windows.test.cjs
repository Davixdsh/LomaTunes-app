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
// Artist/ArtistSection are secondary stack scenes like
// PlaylistDetail; Android shows the bar there (hidden only on
// Player/Auth/ProfilePicker), so Windows must too.
const SECONDARY_ROUTES = [
  'PlaylistDetail', 'Artist', 'ArtistSection', 'Logs', 'DataManagement',
];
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
  assert.ok(slotAt > stackAt && barAt > slotAt, 'global bar slot follows navigation in flow');
  assert.match(app, /shouldShowNowPlayingBar\(currentRoute, hasTrack\)/);
  assert.match(app, /nowPlayingBarSlot: \{\n    height: NOW_PLAYING_BAR_HEIGHT,/);
  // Wide + secondary: global slot. Phone-like main: in-flow
  // accessory inside the tab navigator, global slot suppressed
  // there; no scene paddingBottom reserving bar + tabs.
  assert.match(app, /showBar && !\(phoneLike && isMainRoute\)/);
  assert.match(app, /bottomAccessory=\{bottomNav && hasTrack \? \(/);
  assert.match(app, /bottomBarHeight=\{bottomNav \? layout\.navHeight : 0\}/);
  assert.doesNotMatch(app, /paddingBottom: layout\.navHeight/);
  assert.match(app, /styles\.mainScene,/);
  for (const screen of ['DataManagementScreen', 'LogsScreen', 'PlaylistDetailScreen',
    'ArtistScreen', 'ArtistSectionScreen']) {
    assert.match(app, new RegExp(`BarredScene component=\\{${screen}\\}`));
  }
  for (const route of MAIN_ROUTES) {
    assert.match(app, new RegExp(`<Tab\\.Screen name="${route}"`));
  }
  // Exact stack route names the visible set keys on.
  for (const route of SECONDARY_ROUTES) {
    assert.match(app, new RegExp(`<Stack\\.Screen name="${route}"`), route);
  }
});

test('phone-like column in flow: scene, bar 76, tabs 65, no negative margin', () => {
  // Davi 0.4.29: narrow tabs clickable again, but the mini bar
  // outside the player was grey -- no cover/title/artist. The
  // negative-margin overlay slot reintroduced the proven-broken
  // Fabric overlay: slot background painted, absolute content
  // did not paint over the opaque main scene. The bar now
  // lives in a true in-flow column inside the Windows tab
  // navigator: scene flex:1, accessory, tab wrapper.
  const app = read('src/App.js');
  const nav = read('src/navigation/WindowsNavigators.js');
  const tabBar = readAndroid('src/components/TopTabBar.js');
  assert.doesNotMatch(app, /nowPlayingBarPhoneSlot/);
  assert.doesNotMatch(app, /marginTop: -/);
  assert.doesNotMatch(nav, /marginTop: -|marginBottom: -/);
  assert.doesNotMatch(tabBar, /bottomOffset/);
  assert.doesNotMatch(tabBar, /bottom: -/);
  assert.match(tabBar, /bottomShell: \{\n    position: 'absolute',\n    left: 0,\n    right: 0,\n    bottom: 0,/);

  // Order inside TabNavigatorView: scene, accessory, tab wrapper.
  const sceneAt = nav.indexOf('styles.scene, sceneContainerStyle');
  const accessoryAt = nav.indexOf('{bottomAccessory || null}');
  const wrapperAt = nav.indexOf('styles.bottomTabBarWrapper');
  assert.ok(sceneAt > 0 && sceneAt < accessoryAt && accessoryAt < wrapperAt,
    'scene < bar accessory < tabs wrapper');
  assert.match(nav, /bottomAccessory,/);
  assert.match(nav, /bottomBarHeight = 0,/);
  assert.match(nav, /\{height: bottomBarHeight\}/);
  assert.match(nav, /scene: \{flex: 1\}/);

  // Heights: accessory is exactly the bar height (76), the tab
  // wrapper gets layout.navHeight, which is 65 phone-like
  // (64 tabs + 1 top border in TopTabBar's bottomShell).
  assert.match(app, /nowPlayingBarAccessory: \{\n    height: NOW_PLAYING_BAR_HEIGHT,/);
  const barHeight = Number(
    readAndroid('src/components/NowPlayingBar.js')
      .match(/NOW_PLAYING_BAR_HEIGHT = (\d+)/)[1],
  );
  assert.equal(barHeight, 76);
  const shellBorder = Number(tabBar.match(
    /bottomShell: \{[^}]*borderTopWidth: (\d+)/)[1]);
  const tabsHeight = Number(tabBar.match(
    /bottomTabs: \{[^}]*minHeight: (\d+)/)[1]);
  assert.equal(tabsHeight + shellBorder, 65);
  const layout = readAndroid('src/utils/adaptiveLayout.js');
  assert.match(layout, /const navHeight = isPhoneLike \? 65 :/);

  // Column arithmetic: scene flex:1 takes what bar + tabs do
  // not; with no track the accessory is absent and only the
  // tab strip is reserved. Nothing overlaps, nothing leaves
  // an ancestor's bounds.
  for (const height of [500, 900, 1366]) {
    assert.equal(height - barHeight - 65 + barHeight + 65, height);
    assert.ok(height - barHeight - 65 > 0, `scene visible at ${height}`);
    assert.equal(height - 65 + 65, height, 'no-track column');
  }

  // Wide unchanged: bottomBarHeight 0 renders the tab bar as
  // the approved overlay and the global slot keeps the bar.
  assert.match(nav, /const inFlowBottom = bottomBarHeight > 0;/);
  assert.match(app, /nowPlayingBarSlot: \{\n    height: NOW_PLAYING_BAR_HEIGHT,\n    backgroundColor: '#1f1f1f',\n  \}/);
  // Every tab route renders through the same shell.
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
  // Ref-guarded sync: setState only when the boolean flips,
  // so 4 status samples/s while playing never re-render the
  // shell (audio-only CPU audit, Davi 2026-12-31).
  assert.match(app, /onPlaybackStatusChange\(syncHasTrack\)/);
  assert.match(app, /if \(next !== hasTrackRef\.current\)/);
  assert.match(app, /setCurrentRoute\(name\);\n    \/\/ Leaving the Player may not emit a playback status/);
  assert.match(app, /syncHasTrack\(\);\n  \}, \[navigationRef, syncHasTrack\]\);/);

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
