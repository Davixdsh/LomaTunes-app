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

test('menu anchors adjacent to the button, flipping side only to fit', () => {
  assert.match(player, /measureInWindow/);
  assert.match(player, /anchor=\{playerSettingsAnchor\}/);
  // Right edge aligned with the button's right edge (YouTube
  // dropdown), left-aligned only when right-aligning would run
  // off the left edge of the window.
  assert.match(menu, /const rightAlignedLeft = anchor\.x \+ anchor\.width - panelWidth/);
  assert.match(menu, /rightAlignedLeft >= 8 \? rightAlignedLeft : anchor\.x/);
  // Opens below the button with an 8 DIP gap when the panel
  // fits there; flips above only when it does not.
  assert.match(menu, /spaceBelow >= panelNeededHeight/);
  assert.match(menu, /top: anchor\.y \+ anchor\.height \+ 8/);
  assert.match(menu, /bottom: windowHeight - anchor\.y \+ 8/);
  // Fit is judged on the measured natural content height.
  assert.match(menu, /onContentSizeChange=/);
  assert.match(menu, /windowHeight - 112/);
});

test('panel position is converted from window to overlay-local coordinates', () => {
  // Regression (Davi 2026-12-26): the Windows audio view hosts
  // modals in a layer offset by -384/-384 overscan, so applying
  // the button's window coordinates directly inside the overlay
  // put the panel 384 DIP left and 384 DIP above the button.
  const audioView = read(
    'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js');
  assert.match(audioView, /modals: \{position: 'absolute', top: -384, left: -384/);
  // The menu measures its own overlay rect on open...
  assert.match(menu, /ref=\{overlayRef\}/);
  assert.match(menu, /node\.measureInWindow\(\(x, y, width, height\) => \{/);
  assert.match(menu, /setOverlayOrigin\(\{ x, y, width, height \}\)/);
  // ...and converts left/top/bottom through it instead of using
  // window coordinates raw.
  assert.match(menu, /left: panelStyle\.left - overlayOrigin\.x/);
  assert.match(menu, /top: panelStyle\.top - overlayOrigin\.y/);
  assert.match(
    menu,
    /bottom: panelStyle\.bottom\s*\+ overlayOrigin\.y \+ overlayOrigin\.height - windowHeight/);
  // No flash at the unconverted position before measuring, and
  // no stale rect reused on the next open.
  assert.match(menu, /opacity: overlayOrigin \? 1 : 0/);
  assert.match(menu, /pointerEvents=\{overlayOrigin \? 'auto' : 'none'\}/);
  assert.match(menu, /setOverlayOrigin\(null\)/);
});
