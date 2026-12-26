const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const menu = read('LomaTunes-app-for-Android/src/screens/player/PlayerSettingsMenu.js');
const player = read('LomaTunes-app-for-Android/src/screens/Player.js');

test('three-dot menu is a YouTube-like compact dropdown with only our rows', () => {
  assert.match(menu, /Configurar letras/);
  assert.match(menu, /'Desligada'/);
  assert.match(menu, /'Crossfade'/);
  assert.match(menu, /'AutoMix'/);
  assert.doesNotMatch(menu, /Denunciar/);
  assert.match(menu, /backgroundColor: '#212121'/);
});

test('durations use a draggable slider wired to the same setters', () => {
  assert.match(menu, /PanResponder\.create/);
  assert.match(menu, /Duração do Crossfade/);
  assert.match(menu, /Duração máxima do AutoMix/);
  assert.match(menu, /setCrossfadeDurationMs/);
  assert.match(menu, /setAutoMixMaxDurationMs/);
  // Slider children must not steal locationX from the track.
  assert.equal((menu.match(/pointerEvents="none"/g) || []).length, 3);
  assert.match(menu, /onPanResponderTerminationRequest: \(\) => false/);
});

test('menu anchors to the button and flips side to stay on screen', () => {
  assert.match(player, /measureInWindow/);
  assert.match(player, /anchor=\{playerSettingsAnchor\}/);
  assert.match(menu, /centerX > windowWidth \/ 2/);
  assert.match(menu, /spaceBelow >= spaceAbove/);
  assert.match(menu, /windowHeight - 112/);
});
