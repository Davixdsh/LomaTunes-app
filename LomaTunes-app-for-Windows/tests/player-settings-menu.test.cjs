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

test('slider follows the pointer live while dragging, saves on release', () => {
  // Move/release position comes from pageX delta, not locationX:
  // on RNW/Fabric locationX does not track mouse moves, so the
  // thumb only jumped on mouse-up.
  assert.match(menu, /event\.nativeEvent\.pageX/);
  assert.match(menu, /onPanResponderMove: \(event\) => preview\(fromEvent\(event\)\)/);
  assert.match(menu, /onPanResponderRelease: \(event\) => finish\(fromEvent\(event\)\)/);
  assert.doesNotMatch(menu, /onPanResponderMove:[^\n]*locationX/);
  // Thumb/fill render the local drag value on every move.
  assert.match(menu, /const shownMs = dragMs != null \? dragMs : valueMs/);
  // No ancestor may claim move responder and fight the slider
  // once the pointer leaves the track bounds.
  assert.doesNotMatch(menu, /onMoveShouldSetResponder=/);
  // Panel scroll is locked for the duration of the drag so the
  // ScrollView cannot capture the pointer mid-drag.
  assert.match(menu, /scrollEnabled=\{!sliderDragging\}/);
  assert.match(menu, /onDraggingChange=\{setSliderDragging\}/);
});

test('menu anchors to the button and flips side to stay on screen', () => {
  assert.match(player, /measureInWindow/);
  assert.match(player, /anchor=\{playerSettingsAnchor\}/);
  assert.match(menu, /centerX > windowWidth \/ 2/);
  assert.match(menu, /spaceBelow >= spaceAbove/);
  assert.match(menu, /windowHeight - 112/);
});
