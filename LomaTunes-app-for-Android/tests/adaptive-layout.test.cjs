const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure ESM util without a bundler (same pattern as playback-clock).
const source = fs.readFileSync(path.join(__dirname, '..', 'src/utils/adaptiveLayout.js'), 'utf8')
  .replace(/^export\s+/gm, '');
const layout = new Function(
  `${source}; return { BREAKPOINTS, getAdaptiveLayout, lyricsFontSize };`,
)();
const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8').replace(/\r\n/g, '\n');
// The Windows project only exists on windows-desktop; on main the shared
// Android view alone carries the contract.
const readWindows = (relative) => {
  const file = path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
};

test('wide Windows/TV keeps cover left and lyrics right', () => {
  const wide = layout.getAdaptiveLayout(1366, 768);
  assert.equal(wide.breakpoint, 'wide');
  assert.equal(wide.playerSideBySide, true);
  assert.equal(wide.playerStacked, false);
  assert.ok(wide.artworkSize >= 400);
});

test('narrowing the window stacks: lyrics top, identity bottom', () => {
  // Widths from Davi's recording as the window narrows: the old >=800
  // rule kept the fixed cover beside squeezed lyrics through all these.
  for (const width of [1279, 1181, 1100, 1000, 900, 800, 700]) {
    const narrowed = layout.getAdaptiveLayout(width, 768);
    assert.equal(narrowed.playerSideBySide, false, `${width}px must stack`);
    assert.equal(narrowed.stackedLyricsFirst, true);
    assert.ok(narrowed.lyricsArtworkSize <= 220, 'bottom cover is an identity thumbnail');
    assert.ok(narrowed.lyricsHeight >= 240);
  }
  // A short wide window also stacks instead of crushing both columns.
  assert.equal(layout.getAdaptiveLayout(1280, 1200).playerStacked, true);
});

test('Android portrait stacks with compact padding and cards', () => {
  const phone = layout.getAdaptiveLayout(390, 844);
  assert.equal(phone.breakpoint, 'compact');
  assert.equal(phone.isPortrait, true);
  assert.equal(phone.playerStacked, true);
  assert.equal(phone.pagePadding, 16);
  assert.ok(phone.cardSize <= 150);
  assert.ok(phone.lyricsArtworkSize >= 128 && phone.lyricsArtworkSize <= 180);
  assert.equal(phone.playlistHeaderWide, false);
  assert.ok(phone.playlistMosaicSize <= 232);
});

test('playlist header goes wide only with real room', () => {
  assert.equal(layout.getAdaptiveLayout(1366, 768).playlistHeaderWide, true);
  assert.equal(layout.getAdaptiveLayout(800, 768).playlistHeaderWide, false);
  assert.equal(layout.getAdaptiveLayout(900, 1200).playlistHeaderWide, false);
  assert.ok(layout.getAdaptiveLayout(390, 844).playlistTitleFontSize <
    layout.getAdaptiveLayout(1366, 768).playlistTitleFontSize);
});

test('lyrics font follows panel width, not window width', () => {
  assert.equal(layout.lyricsFontSize(360), 23);
  assert.equal(layout.lyricsFontSize(700), 42);
  assert.ok(layout.lyricsFontSize(420) < layout.lyricsFontSize(700));
  assert.equal(layout.lyricsFontSize(0), 23);
});

test('both player views render lyrics before bottom identity when stacked', () => {
  const views = [read('src/screens/player/PlayerAudioView.js')];
  const windowsView = readWindows('src/adapters/PlayerAudioView.windows.js');
  if (windowsView) views.push(windowsView);
  for (const view of views) {
    assert.match(view, /stackedLyrics = lyricsVisible && !controlsVisible && adaptiveLayout\?\.playerStacked/);
    assert.match(view, /styles\.identityRow/);
    assert.ok(
      view.indexOf('{lyricsVisible && !controlsVisible && autoLyrics}') <
        view.indexOf('{identityRow}'),
      'lyrics render before the bottom identity row',
    );
    assert.match(view, /!stackedLyrics && \(/);
  }
  const player = read('src/screens/Player.js');
  assert.match(player, /getAdaptiveLayout\(screenWidth, screenHeight, \{platformOS: Platform\.OS, isTV: Platform\.isTV === true\}\)/);
  assert.match(player, /adaptiveLayout=\{adaptiveLayout\}/);
  assert.match(player, /height=\{showNextLyrics \? adaptiveLayout\.lyricsHeight \* 0\.6 : adaptiveLayout\.lyricsHeight\}/);
  const lyrics = read('src/components/LyricsView.js');
  assert.match(lyrics, /lyricsFontSize\(viewportWidth \|\| width/);
  assert.doesNotMatch(lyrics, /width >= 800 && width > height/);
});

test('home and playlist consume the shared breakpoints', () => {
  assert.match(read('src/screens/Home.js'), /getAdaptiveLayout\(width, height, \{ isTV: Platform\.isTV === true, platformOS: Platform\.OS \}\)/);
  assert.match(read('src/screens/Home.js'), /adaptiveLayout\.cardSize/);
  assert.match(read('src/screens/PlaylistDetail.js'), /adaptiveLayout\.playlistHeaderWide/);
  assert.match(read('src/screens/PlaylistDetail.js'), /adaptiveLayout\.playlistMosaicSize/);
  assert.match(read('src/components/MusicCard.js'), /adaptiveLayout\.cardSize/);
});

test('0.3.1 narrow window: measured size stacks, cover never fills alone', () => {
  // Davi narrowed to ~970px then ~530px and the wide layout stayed:
  // useWindowDimensions reported the maximized size on Windows. The
  // screens now measure their own root view.
  const hook = read('src/components/useMeasuredDimensions.js');
  assert.match(hook, /onLayout/);
  assert.match(hook, /nativeEvent\?\.layout/);
  for (const screen of ['src/screens/Player.js', 'src/screens/Home.js', 'src/screens/PlaylistDetail.js']) {
    assert.match(read(screen), /useMeasuredDimensions\(\)/, screen);
    assert.match(read(screen), /onLayout=\{on\w+Layout\}/, screen);
  }
  for (const width of [970, 530]) {
    const narrowed = layout.getAdaptiveLayout(width, 768);
    assert.equal(narrowed.playerStacked, true, `${width}px stacks`);
    assert.ok(narrowed.artworkSize <= 340, 'stacked cover capped');
    assert.ok(narrowed.artworkSize <= width * 0.72 + 1, 'cover leaves room');
  }
});

test('player recommendations: grid of 4 per row below the cover', () => {
  const styles = read('src/screens/player/Player.styles.js');
  assert.match(styles, /queueCardWrap: \{ width: '25%'/, 'exactly 4 cards per row');
  assert.match(styles, /queueGrid: \{ flexDirection: 'row', flexWrap: 'wrap'/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  const card = queue.slice(queue.indexOf("variant === 'grid' ? ("));
  const order = ['queueCardArtwork', 'queueCardTitle', 'queueCardArtist', 'queueCardDuration']
    .map(name => card.indexOf(name));
  assert.ok(order.every((pos, i) => pos >= 0 && (i === 0 || pos > order[i - 1])),
    'card shows cover, then title, artist and duration');
  const view = read('src/screens/player/PlayerAudioView.js');
  assert.ok(view.indexOf('{queueContent}') > view.indexOf('</View>\n      {/* Recommendations'),
    'grid renders below the cover/panel layout, not inside the panel');
});

test('player recommendations: 2 bigger cards per row on narrow, 4 wide', () => {
  // Measured width decides, not platform: phone and narrow Windows
  // get 2 per row; tablet/TV/wide Windows keep Davi's 4 per row.
  assert.equal(layout.getAdaptiveLayout(390, 844, { platformOS: 'android' }).recommendationColumns, 2);
  assert.equal(layout.getAdaptiveLayout(530, 900, { platformOS: 'windows' }).recommendationColumns, 2);
  assert.equal(layout.getAdaptiveLayout(899, 768).recommendationColumns, 2);
  assert.equal(layout.getAdaptiveLayout(900, 768).recommendationColumns, 4);
  assert.equal(layout.getAdaptiveLayout(1366, 768).recommendationColumns, 4);
  assert.equal(layout.getAdaptiveLayout(1920, 1080, { platformOS: 'android', isTV: true }).recommendationColumns, 4);
  const styles = read('src/screens/player/Player.styles.js');
  // Narrow wrap is exactly twice the wide one: bigger covers/icons.
  assert.match(styles, /queueCardWrapNarrow: \{ width: '50%'/);
  assert.match(styles, /queueCardTitleNarrow: \{ fontSize: 17 \}/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  assert.match(queue, /recommendationColumns === 2 && styles\.queueCardWrapNarrow/);
  const player = read('src/screens/Player.js');
  assert.match(player, /recommendationColumns: adaptiveLayout\.recommendationColumns/);
});

test('Android phone and small/portrait Windows get bottom navigation (Davi 2026-12-26)', () => {
  const phone = layout.getAdaptiveLayout(390, 844, { platformOS: 'android', isTV: false });
  assert.equal(phone.isMobilePhone, true);
  assert.equal(phone.navPosition, 'bottom');
  assert.equal(phone.navHeight, 65); // 64 tabs + 1 border
  // Android TV and wide Android (tablet/landscape) keep the top bar.
  assert.equal(layout.getAdaptiveLayout(1920, 1080, { platformOS: 'android', isTV: true }).navPosition, 'top');
  assert.equal(layout.getAdaptiveLayout(800, 1280, { platformOS: 'android', isTV: false }).navPosition, 'top');
  assert.equal(layout.getAdaptiveLayout(844, 390, { platformOS: 'android', isTV: false }).navPosition, 'top');
  // Small or portrait Windows uses the Android phone interface.
  const winPhone = layout.getAdaptiveLayout(530, 900, { platformOS: 'windows', isTV: false });
  assert.equal(winPhone.navPosition, 'bottom');
  assert.equal(winPhone.isWindowsPhoneLike, true);
  assert.equal(winPhone.navHeight, 65); // 64 tabs + 1 border
  assert.equal(layout.getAdaptiveLayout(390, 500, { platformOS: 'windows' }).navPosition, 'bottom');
  assert.equal(layout.getAdaptiveLayout(800, 1200, { platformOS: 'windows' }).navPosition, 'bottom');
  // Wide/landscape Windows keeps the approved top bar.
  assert.equal(layout.getAdaptiveLayout(1366, 768, { platformOS: 'windows' }).navPosition, 'top');
  assert.equal(layout.getAdaptiveLayout(800, 600, { platformOS: 'windows' }).navPosition, 'top');
  assert.equal(layout.getAdaptiveLayout(1000, 1200, { platformOS: 'windows' }).navPosition, 'top');
  // No options (existing callers) keeps the top bar.
  assert.equal(layout.getAdaptiveLayout(390, 844).navPosition, 'top');
});

test('mobile bottom shell is wired without losing now-playing or Windows top bar', () => {
  const bar = read('src/components/TopTabBar.js');
  assert.match(bar, /navPosition === 'bottom'/);
  assert.match(bar, /styles\.bottomShell/);
  assert.doesNotMatch(bar, /miniNowPlaying/); // song lives in the bottom NowPlayingBar
  assert.match(bar, /keyboardDidShow/);
  const app = read('App.js');
  assert.match(app, /bottomNav/);
  assert.match(app, /paddingBottom: layout\.navHeight/);
  assert.match(app, /SafeAreaView style=\{styles\.frame\}/);
});

test('narrow top bar never truncates tab labels to Ho.../Pes.../Bib.../Pe...', () => {
  const bar = read('src/components/TopTabBar.js');
  // Shared bar: Windows imports this same component; Android phone
  // is bottom/full-width, TV/tablet/Windows-wide keep approved top.
  assert.match(bar, /const narrowTop = !bottomNav && width < 900;/);
  assert.match(bar, /const iconOnlyTabs = bottomNav \? width < 300 : narrowTop;/);
  assert.match(bar, /useMeasuredDimensions/);
  assert.match(bar, /narrowTop && styles\.tabFocusTargetNarrow/);
  assert.match(bar, /tabFocusTargetNarrow: \{\s+flex: 0,\s+flexShrink: 0,\s+minWidth: 0,/);
  assert.match(bar, /narrowTop && styles\.brandNarrow/);
  assert.match(bar, /brandNarrow: \{\s+minWidth: 0,/);
  // Icon-only still carries the full name for accessibility/focus.
  // Exception: the narrow Profile tab shows the person's name (manual
  // profile name wins, then the YouTube account, then the profile)
  // under the YouTube photo -- or the music note on the green circle
  // with no connection -- and reads "Perfil: <name>".
  assert.match(bar, /accessibilityLabel=\{narrowProfile\s+\? `Perfil: \$\{profilePersonName\}`/);
  assert.match(bar, /const showLabel = !iconOnlyTabs \|\| narrowProfile;/);
  assert.match(bar, /\{showLabel && \(/);
  assert.match(bar, /narrowProfile \? profilePersonName : \(labels\[route\.name\] \|\| route\.name\)/);
  assert.match(bar, /import \{ getProfilesSnapshot, onProfileChange \} from '..\/services\/profileService';/);
  assert.match(bar, /onProfileChange\(\(snapshot\) =>/);
  assert.match(bar, /const profilePersonName = manualProfileName \|\| youtubeAccountName/);
  assert.match(bar, /activeProfile\.nameEdited/);
  assert.match(bar, /ytConnected \? profileInitial : '♪'/);
  assert.match(bar, /profileNoteCircle: \{[\s\S]*?backgroundColor: '#1DB954',/);
  // Identity consts are computed before the returns that render the
  // tabs (they used to sit after the top-bar return, in the TDZ).
  assert.ok(bar.indexOf('const ytConnected') < bar.indexOf('if (bottomNav) {'),
    'ytConnected/profilePhoto/profileInitial before the returns');
  assert.ok(bar.indexOf('const profilePhoto') < bar.indexOf('if (bottomNav) {'));
  assert.ok(bar.indexOf('const profileInitial') < bar.indexOf('if (bottomNav) {'));
  // Wide bar keeps photo + "Perfil"; narrow rename is top-bar only, so
  // the Android bottom bar (narrowTop false there) is preserved.
  assert.match(bar, /const narrowProfile = route\.name === 'Profile' && narrowTop;/);
  // Wide/TV approved sizing untouched.
  assert.match(bar, /tabFocusTarget: \{\s+flex: 1,\s+maxWidth: 190,\s+minWidth: 74,/);
  assert.match(bar, /tabLabelTV: \{\s+fontSize: 16,/);
});

test('Windows portrait stacked: lyrics fill the tall window (0.5.3)', () => {
  // Davi rotated to portrait and the lyrics squeezed at the top:
  // generic stacked capped lyrics at 62%/720. Windows stacked
  // now subtracts only artwork + chrome (20 + 24 + 24).
  const portrait = layout.getAdaptiveLayout(768, 1366, {platformOS: 'windows'});
  assert.equal(portrait.playerStacked, true);
  assert.equal(portrait.lyricsArtworkSize, 220);
  assert.equal(portrait.lyricsHeight, 1078); // 1366 - 220 - 68
  const short = layout.getAdaptiveLayout(700, 600, {platformOS: 'windows'});
  assert.equal(short.lyricsArtworkSize, 144); // min(294, 144)
  assert.equal(short.lyricsHeight, 388); // 600 - 144 - 68
  // Compact Windows: chrome is 16 + 24 + 24, artwork floor 112.
  const compact = layout.getAdaptiveLayout(500, 500, {platformOS: 'windows'});
  assert.equal(compact.lyricsArtworkSize, 120);
  assert.equal(compact.lyricsHeight, 316); // 500 - 120 - 64
  // Floor: lyrics never below 240 even when chrome eats the rest.
  assert.equal(layout.getAdaptiveLayout(700, 320, {platformOS: 'windows'}).lyricsHeight, 240);
});

test('Android and wide layouts keep the exact previous lyrics numbers', () => {
  const android = layout.getAdaptiveLayout(768, 1366, {platformOS: 'android'});
  assert.equal(android.lyricsArtworkSize, 220);
  assert.equal(android.lyricsHeight, 720); // old clamp(1366*0.62, 240, 720)
  const noPlatform = layout.getAdaptiveLayout(768, 1366);
  assert.equal(noPlatform.lyricsHeight, 720);
  const phone = layout.getAdaptiveLayout(390, 844, {platformOS: 'android'});
  assert.ok(Math.abs(phone.lyricsArtworkSize - 163.8) < 1e-9);
  assert.ok(Math.abs(phone.lyricsHeight - 523.28) < 1e-9);
  // Wide Windows side-by-side is untouched by the stacked rule.
  const wide = layout.getAdaptiveLayout(1366, 768, {platformOS: 'windows'});
  assert.equal(wide.playerSideBySide, true);
  assert.equal(wide.lyricsArtworkSize, wide.artworkSize);
  assert.equal(wide.lyricsHeight, Math.max(220, 768 * 0.88));
  // Windows view mirrors the chrome the formula subtracts.
  const view = readWindows('src/adapters/PlayerAudioView.windows.js');
  if (view) {
    assert.match(view, /stackedIdentity: \{marginTop: 24\}/);
    assert.match(view, /stackedContent: \{paddingBottom: 24\}/);
    assert.match(view, /adaptiveLayout\?\.playerStacked && layerStyles\.stackedContent/);
  }
});
