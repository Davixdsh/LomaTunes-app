// Home page scrolling on Windows (Davi, 0.6.0: "não está dando para
// rolar a tela" on Home). The vertical mouse wheel over one of Home's
// horizontal shelves was consumed by the shelf's native ScrollView
// (RNW OnPointerWheelChanged scrolls vertically regardless of the
// horizontal orientation), so the page never moved. The RNW patch
// makes wheel routing orientation-aware: vertical wheel bubbles from
// a horizontal shelf to the vertical page, horizontal wheel bubbles
// from the page to a shelf. Every main scene also shows a persistent
// vertical scrollbar so the page can be dragged by the bar.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const readAndroid = p =>
  fs.readFileSync(path.join(root, '..', 'LomaTunes-app-for-Android', p), 'utf8');

test('rnw patch routes the mouse wheel by scroll orientation', () => {
  const patch = read('patches/react-native-windows+0.85.4.patch');
  assert.match(patch, /ScrollViewComponentView\.cpp/);
  assert.match(patch, /IsHorizontalMouseWheel\(\) && horizontal/);
  assert.match(patch, /!ppp.IsHorizontalMouseWheel\(\) && !horizontal/);
  // patch-package must run on install for the patch to reach CI builds.
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.postinstall, /patch-package/);
  assert.strictEqual(pkg.dependencies['react-native-windows'], '0.85.4');
});

test('home page scrolls with a visible persistent bar, shelves stay horizontal', () => {
  const home = readAndroid('src/screens/Home.js');
  const page = home.slice(home.indexOf('<ScrollView'), home.indexOf('{/* Greeting */}'));
  assert.match(page, /scrollEnabled/);
  assert.match(page, /showsVerticalScrollIndicator/);
  assert.match(page, /persistentScrollbar/);
  // Horizontal shelves remain: delivered Home shelves (mapped), the
  // single fallback shelf, Most Played and Meu Mix.
  assert.strictEqual((home.match(/horizontal\r?\n/g) || []).length, 4);
  assert.match(home, /accountRecs/);
  assert.match(home, /Recomendado para você|recMeta\.title/);
});

test('sibling scenes show the same persistent vertical bar', () => {
  for (const screen of ['Search', 'Library', 'Profile', 'PlaylistDetail', 'DataManagement', 'Logs', 'AuthScreen']) {
    const src = readAndroid(`src/screens/${screen}.js`);
    assert.match(src, /showsVerticalScrollIndicator(?!\s*=\{false\})/, `${screen} bar hidden`);
    assert.match(src, /persistentScrollbar/, `${screen} bar not persistent`);
    assert.doesNotMatch(src, /showsVerticalScrollIndicator=\{false\}/, `${screen} bar disabled`);
  }
});
