// Full Android interface on Windows: same screens/components/styles
// imported directly from the Android src (single source of truth),
// JS-only navigation preserving React Navigation contracts, and no
// native-stack/react-native-screens dependency.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const readAndroid = p =>
  fs.readFileSync(path.join(root, '..', 'LomaTunes-app-for-Android', p), 'utf8');

test('windows app mirrors Android structure with shared screens', () => {
  const app = read('src/App.js');
  for (const screen of ['Home', 'Search', 'Library', 'Profile', 'Player', 'AuthScreen']) {
    assert.match(
      app,
      new RegExp(`LomaTunes-app-for-Android/src/screens/${screen}`),
      `App.js must import shared ${screen}`,
    );
  }
  for (const route of ['Home', 'Search', 'Library', 'Profile', 'Main', 'Player', 'Auth']) {
    assert.match(app, new RegExp(`name="${route}"`), `route ${route} missing`);
  }
  // Original TopTabBar and RemoteControlProvider, not a Windows menu.
  assert.match(app, /components\/TopTabBar/);
  assert.match(app, /tabBar=\{props => <TopTabBar \{\.\.\.props\} \/>\}/);
  assert.match(app, /MAIN_NAV_HEIGHT \+ 8/);
  assert.match(app, /components\/RemoteControlProvider/);
  // Player/Auth modal presentation like Android.
  assert.match(app, /presentation: 'modal'/);
  assert.match(app, /animation: 'slide_from_bottom'/);
  // No Windows-only search shell left behind.
  assert.doesNotMatch(app, /Buscar música ou artista/);
  assert.doesNotMatch(app, /searchTracks/);
});

test('android-native routes stay unregistered on windows', () => {
  const app = read('src/App.js');
  assert.doesNotMatch(app, /screens\/BoxCompanion/);
  assert.doesNotMatch(app, /screens\/KioskWifiScreen/);
  assert.doesNotMatch(app, /name="BoxCompanion"/);
  assert.doesNotMatch(app, /name="KioskWifi"/);
  // Profile hides those entries itself when the native module is absent.
  const actions = readAndroid('src/screens/profile/ProfileActions.js');
  assert.match(actions, /NativeModules\.LomaKioskWifi/);
  assert.match(actions, /NativeModules\.LomaTunesBox/);
});

test('navigation is JS-only with react-navigation contracts preserved', () => {
  const nav = read('src/navigation/WindowsNavigators.js');
  assert.match(nav, /useNavigationBuilder\(TabRouter/);
  assert.match(nav, /useNavigationBuilder\(\s*StackRouter/);
  assert.match(nav, /createNavigatorFactory/);
  assert.doesNotMatch(nav, /from '[^']*(native-stack|react-native-screens)'/);
  const app = read('src/App.js');
  assert.doesNotMatch(app, /from '[^']*(native-stack|react-native-screens|bottom-tabs)'/);
  // Shared screens keep using navigate/goBack/params/useFocusEffect.
  const home = readAndroid('src/screens/Home.js');
  assert.match(home, /navigation\.navigate\('Player'/);
  assert.match(home, /navigation\.navigate\('Search', \{ query: artist\.artist \}\)/);
  const search = readAndroid('src/screens/Search.js');
  assert.match(search, /useFocusEffect/);
  assert.match(search, /navigation\.navigate\('Player', \{ track \}\)/);
  assert.match(search, /navigation\.setParams/);
  const auth = readAndroid('src/screens/AuthScreen.js');
  assert.match(auth, /navigation\.goBack\(\)/);
});

test('tab scenes stay mounted hidden; modal covers main', () => {
  const nav = read('src/navigation/WindowsNavigators.js');
  // Lazy first mount, visited tabs retained (bottom-tabs behavior).
  assert.match(nav, /visited\.has\(route\.key\)/);
  assert.match(nav, /setVisited/);
  // Inactive/covered scenes neither paint nor leak to UI Automation.
  assert.match(nav, /hiddenScene: \{flex: 0, opacity: 0, overflow: 'hidden'\}/);
  assert.match(nav, /accessibilityElementsHidden=\{!focused\}/);
  assert.match(nav, /importantForAccessibility=\{focused \? 'auto' : 'no-hide-descendants'\}/);
  assert.match(nav, /pointerEvents=\{focused \? 'auto' : 'none'\}/);
  // Modal layer above Main with slide-from-bottom entrance.
  assert.match(nav, /modalScene: \{/);
  assert.match(nav, /zIndex: 2/);
  assert.match(nav, /translateY/);
});

test('keyboard shell feeds shared focus without breaking text editing', () => {
  const app = read('src/App.js');
  assert.match(app, /FocusManager\.moveFocus\(direction\)/);
  assert.match(app, /FocusManager\.selectFocused\(\)/);
  assert.match(app, /FocusManager\.requestBack/);
  assert.match(app, /TEXT_INPUT_FOCUS_IDS/);
  assert.match(app, /'search-input'/);
  assert.match(app, /'auth-email'/);
  assert.match(app, /editingText && key === 'Backspace'/);
  // RNW handled keyboard events are keyed by code, not key.
  assert.match(app, /\{code: 'Space'\}/);
  assert.doesNotMatch(app, /\{key: 'ArrowUp'\}/);
});

test('metro keeps single source of truth and windows adapters', () => {
  const metro = read('metro.config.js');
  assert.match(metro, /watchFolders: \[sharedRoot\]/);
  assert.match(metro, /react-native-safe-area-context/);
  for (const adapter of ['YtDlpBridge.windows.js', 'streamMetadata.windows.js',
    'usePlayerControls.windows.js', 'PlayerAudioView.windows.js',
    'PlayerVideoView.windows.js', 'expo-av.windows.js']) {
    assert.ok(metro.includes(adapter), `metro missing ${adapter}`);
  }
});

test('player return is proven by UIA tree, capture renders window content', () => {
  const ui = read('scripts/check-ui.ps1');
  // Main is display:none under the modal: back glyph gone + Main
  // element on screen proves the modal closed, independent of a
  // stale screenshot frame on the runner.
  assert.match(ui, /function Test-PlayerClosed/);
  assert.match(ui, /Test-OnScreenByName 'Pesquisar'/);
  // Capture asks the window to render current content instead of
  // copying a possibly stale desktop surface.
  assert.match(ui, /PrintWindow\(\$proc\.MainWindowHandle, \$hdc, 2\)/);
  // Keys go to an explicitly focused app window.
  assert.match(ui, /function Focus-AppWindow/);
  assert.match(ui, /\$win\.SetFocus\(\)/);
  // App root takes native focus when the Player opens and logs
  // route/back-key evidence for startup.log diagnosis.
  const app = read('src/App.js');
  assert.match(app, /rootRef\.current\?\.focus\?\.\(\)/);
  assert.match(app, /Navigation route:/);
  assert.match(app, /Back key received:/);
});

test('ci gates on full interface screens, not only search shell', () => {
  const ui = read('scripts/check-ui.ps1');
  for (const marker of ['Biblioteca', 'Pesquisar', 'Perfil', 'Fazer Login',
    'Continuar como visitante', 'visual gate FAILED']) {
    assert.ok(ui.includes(marker), `check-ui missing ${marker}`);
  }
  const wf = fs.readFileSync(
    path.join(__dirname, '../../.github/workflows/lomatunes-windows.yml'), 'utf8');
  assert.match(wf, /Biblioteca/);
  assert.match(wf, /\\\[SEARCH\\\] type=music/);
});
