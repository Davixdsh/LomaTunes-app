// Home page scrolling on Windows (Davi, 0.6.3 item 2: "não está
// dando para rolar a tela"). The previous fix patched
// react-native-windows C++ in node_modules, but RNW ships as
// precompiled NuGet packages (UseExperimentalNuget=true), so the
// patched source never entered the installer. The wheel is now
// routed by code this app compiles: the main window subclass
// forwards WM_MOUSEWHEEL/WM_MOUSEHWHEEL to JS only while the Home
// route is active, and JS scrolls the page or the shelf under the
// pointer from cached layout geometry.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const readAndroid = p =>
  fs.readFileSync(path.join(root, '..', 'LomaTunes-app-for-Android', p), 'utf8');
const {resolveHomeWheel, resolveHomeKey} =
  require('../src/navigation/homeWheelScroll.cjs');

const geometry = () => ({
  page: {x: 0, y: 100, width: 1366, height: 600, offset: 200, contentHeight: 2400},
  shelves: [
    // Content y 300..540, visible at window y 200..440 at offset 200.
    {id: 'account-shelf-0', y: 300, height: 240, offset: 0, contentWidth: 3000, viewportWidth: 1300},
    {id: 'most-played', y: 900, height: 240, offset: 1700, contentWidth: 3000, viewportWidth: 1300},
  ],
});

test('vertical wheel over a shelf, title or space scrolls the page', () => {
  for (const y of [150, 320, 650]) {
    assert.deepStrictEqual(
      resolveHomeWheel({delta: -120, horizontal: false, shift: false, ctrl: false, x: 400, y}, geometry()),
      {type: 'page', offset: 320}, `y=${y}`);
    assert.deepStrictEqual(
      resolveHomeWheel({delta: 120, horizontal: false, shift: false, ctrl: false, x: 400, y}, geometry()),
      {type: 'page', offset: 80}, `y=${y} up`);
  }
});

test('horizontal wheel scrolls only the shelf under the pointer', () => {
  assert.deepStrictEqual(
    resolveHomeWheel({delta: 120, horizontal: true, shift: false, ctrl: false, x: 400, y: 320}, geometry()),
    {type: 'shelf', shelfId: 'account-shelf-0', offset: 120});
  // Over page space (no shelf): nothing scrolls.
  assert.deepStrictEqual(
    resolveHomeWheel({delta: 120, horizontal: true, shift: false, ctrl: false, x: 400, y: 150}, geometry()),
    {type: 'none'});
});

test('shift+vertical is horizontal, ctrl is never consumed, outside is inert', () => {
  assert.deepStrictEqual(
    resolveHomeWheel({delta: -120, horizontal: false, shift: true, ctrl: false, x: 400, y: 320}, geometry()),
    {type: 'shelf', shelfId: 'account-shelf-0', offset: 120});
  assert.deepStrictEqual(
    resolveHomeWheel({delta: -120, horizontal: false, shift: false, ctrl: true, x: 400, y: 320}, geometry()),
    {type: 'none'});
  for (const [x, y] of [[400, 50], [400, 760], [-5, 320], [1400, 320]]) {
    assert.deepStrictEqual(
      resolveHomeWheel({delta: -120, horizontal: false, shift: false, ctrl: false, x, y}, geometry()),
      {type: 'none'}, `outside ${x},${y}`);
  }
});

test('offsets clamp at both ends and rapid ticks accumulate', () => {
  const geo = geometry();
  geo.page.offset = 1750;
  assert.strictEqual(
    resolveHomeWheel({delta: -120, horizontal: false, x: 10, y: 320}, geo).offset,
    1800); // contentHeight 2400 - viewport 600
  geo.page.offset = 40;
  assert.strictEqual(
    resolveHomeWheel({delta: 120, horizontal: false, x: 10, y: 320}, geo).offset, 0);
  // Ten fast notches from 200 land exactly 1200 further: the caller
  // stores each result in its ref before the next tick resolves.
  let offset = 200;
  for (let i = 0; i < 10; i++) {
    const g = geometry();
    g.page.offset = offset;
    offset = resolveHomeWheel({delta: -120, horizontal: false, x: 10, y: 320}, g).offset;
  }
  assert.strictEqual(offset, 1400);
  // Shelf clamp at the right end.
  const shelfGeo = geometry();
  shelfGeo.page.offset = 800; // most-played visible at y 200..440
  assert.deepStrictEqual(
    resolveHomeWheel({delta: 120, horizontal: true, x: 10, y: 320}, shelfGeo),
    {type: 'shelf', shelfId: 'most-played', offset: 1700});
});

test('keyboard scrolls the Home page within limits', () => {
  assert.strictEqual(resolveHomeKey('PageDown', geometry()).offset, 740);
  assert.strictEqual(resolveHomeKey('PageUp', geometry()).offset, 0);
  assert.strictEqual(resolveHomeKey('ArrowDown', geometry()).offset, 280);
  assert.strictEqual(resolveHomeKey('ArrowUp', geometry()).offset, 120);
  assert.strictEqual(resolveHomeKey('Home', geometry()).offset, 0);
  assert.strictEqual(resolveHomeKey('End', geometry()).offset, 1800);
  assert.deepStrictEqual(resolveHomeKey('Enter', geometry()), {type: 'none'});
});

test('ineffective RNW patch is gone; wheel lives in compiled app code', () => {
  assert.strictEqual(
    fs.existsSync(path.join(root, 'patches/react-native-windows+0.85.4.patch')),
    false);
  const main = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(main, /WM_MOUSEWHEEL/);
  assert.match(main, /WM_MOUSEHWHEEL/);
  assert.match(main, /home_scroll::IsActive\(\)/);
  assert.match(main, /MK_CONTROL/);
  assert.match(main, /ForwardWheel/);
  assert.match(main, /LomaTunesHomeScrollModule\.h/);
  // F11 handling in the same subclass is untouched.
  assert.match(main, /VK_F11/);
});

test('turbo module, spec, codegen and VS project are linked', () => {
  const spec = read('src/specs/NativeLomaTunesHomeScroll.ts');
  assert.match(spec, /setHomeActive\(active: boolean\)/);
  assert.match(spec, /onHomeWheel: EventEmitter<string>/);
  assert.match(spec, /TurboModuleRegistry\.get<Spec>\('LomaTunesHomeScroll'\)/);
  const codegen = read('windows/LomaTunesWindows/codegen/NativeLomaTunesHomeScrollSpec.g.h');
  assert.match(codegen, /LomaTunesHomeScrollSpec/);
  assert.match(codegen, /L"setHomeActive"/);
  assert.match(codegen, /L"onHomeWheel"/);
  const module = read('native/LomaTunesHomeScroll/LomaTunesHomeScrollModule.h');
  assert.match(module, /REACT_TURBO_MODULE\(LomaTunesHomeScrollModule, L"LomaTunesHomeScroll"\)/);
  assert.match(module, /REACT_EVENT\(onHomeWheel\)/);
  assert.match(module, /NativeLomaTunesHomeScrollSpec\.g\.h/);
  const project = read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(project, /LomaTunesHomeScroll\\HomeScrollBridge\.h/);
  assert.match(project, /LomaTunesHomeScroll\\LomaTunesHomeScrollModule\.h/);
  assert.match(project, /codegen\\NativeLomaTunesHomeScrollSpec\.g\.h/);
  const pkg = JSON.parse(read('package.json'));
  assert.strictEqual(pkg.codegenConfig.jsSrcsDir, 'src/specs');
  assert.strictEqual(
    pkg.codegenConfig.windows.outputDirectory,
    'windows/LomaTunesWindows/codegen');
});

test('route gate, Home registration and Android no-op are wired', () => {
  const app = read('src/App.js');
  assert.match(app, /setHomeActive\?\.\(currentRoute === 'Home'\)/);
  assert.match(app, /__lomaHomeScrollKey/);
  assert.match(app, /PageUp.*PageDown.*Home.*End/s);
  const metro = read('metro-resolver.cjs');
  assert.match(metro, /src\/utils\/homeScroll\.js/);
  assert.match(metro, /homeScroll\.windows\.js/);
  const adapter = read('src/adapters/homeScroll.windows.js');
  assert.match(adapter, /onHomeWheel/);
  assert.match(adapter, /scrollToOffset/);
  assert.doesNotMatch(adapter, /setState\(|setInterval\(|setTimeout\(/);
  const androidContract = readAndroid('src/utils/homeScroll.js');
  assert.match(androidContract, /no-op/);
  assert.doesNotMatch(androidContract, /^import/m);
  const home = readAndroid('src/screens/Home.js');
  assert.match(home, /useHomeScroll\(\{/);
  assert.match(home, /account-shelf-\$\{shelfIndex\}/);
  assert.match(home, /shelfProps\('most-played'/);
  assert.match(home, /shelfProps\('my-mix'/);
  assert.match(home, /pageContentSize/);
});

test('home page scrolls with a visible persistent bar, shelves stay horizontal', () => {
  const home = readAndroid('src/screens/Home.js');
  const page = home.slice(home.indexOf('<ScrollView'), home.indexOf('{/* Greeting */}'));
  assert.match(page, /scrollEnabled/);
  assert.match(page, /showsVerticalScrollIndicator/);
  assert.match(page, /persistentScrollbar/);
  assert.strictEqual((home.match(/horizontal\r?\n/g) || []).length, 4);
});

test('sibling scenes show the same persistent vertical bar', () => {
  for (const screen of ['Search', 'Library', 'Profile', 'PlaylistDetail', 'DataManagement', 'Logs', 'AuthScreen']) {
    const src = readAndroid(`src/screens/${screen}.js`);
    assert.match(src, /showsVerticalScrollIndicator(?!\s*=\{false\})/, `${screen} bar hidden`);
    assert.match(src, /persistentScrollbar/, `${screen} bar not persistent`);
    assert.doesNotMatch(src, /showsVerticalScrollIndicator=\{false\}/, `${screen} bar disabled`);
  }
});
