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
  assert.match(menu, /applyOverlayOrigin\(\{ x, y, width, height \}\)/);
  // ...and converts left/top/bottom through it instead of using
  // window coordinates raw.
  assert.match(menu, /left: panelStyle\.left - overlayOrigin\.x/);
  assert.match(menu, /top: panelStyle\.top - overlayOrigin\.y/);
  assert.match(
    menu,
    /bottom: panelStyle\.bottom\s*\+ overlayOrigin\.y \+ overlayOrigin\.height - windowHeight/);
  // No flash at the unconverted position before measuring, and
  // no stale rect reused on the next open.
  assert.match(menu, /opacity: overlayOrigin && settingsLoaded \? 1 : 0/);
  assert.match(menu, /pointerEvents=\{overlayOrigin && settingsLoaded \? 'auto' : 'none'\}/);
  assert.match(menu, /applyOverlayOrigin\(null\)/);
});

test('slider grant rejects insane locationX instead of jumping to an extreme', () => {
  // A track-local locationX is a finite offset inside the
  // track; missing/NaN/negative/window-sized values keep the
  // current (or last dragged) value and let the pageX delta
  // drive the drag, instead of clamping into min/max on grant.
  assert.match(menu, /!Number\.isFinite\(x\)/);
  assert.match(menu, /x < 0 \|\| x > widthRef\.current/);
  assert.match(menu, /return dragRef\.current \? dragRef\.current\.lastMs : value/);
  assert.match(menu, /onPanResponderGrant: \(event\) => \{\s*const value = fromLocationX\(event\.nativeEvent\.locationX\);/);
});

test('menu shows no Crossfade check/slider before persisted settings load', () => {
  // Initial state is the new-profile default (Crossfade), so
  // the panel stays invisible until this open's settings load;
  // an off/AutoMix profile must not flash Crossfade first.
  assert.match(menu, /const \[settingsLoaded, setSettingsLoaded\] = useState\(false\)/);
  // Reset synchronously on the visible transition (an effect
  // would run after the first visible frame), so reopening --
  // e.g. after a profile switch -- cannot flash stale state.
  assert.match(menu, /if \(visible !== wasVisible\) \{/);
  assert.match(menu, /if \(visible\) \{\s*setSettingsLoaded\(false\);/);
  assert.match(menu, /applyPlayerSettings\(settings\);\s*setSettingsLoaded\(true\);/);
  // A storage failure still reveals the panel with defaults.
  assert.match(menu, /\.catch\(\(\) => \{[^}]*setSettingsLoaded\(true\);/);
  assert.match(menu, /opacity: overlayOrigin && settingsLoaded \? 1 : 0/);
});

test('scroll lock resets on slider unmount and on menu close', () => {
  // Unmounting mid-drag never delivers release/terminate.
  assert.match(menu, /useEffect\(\(\) => \(\) => \{\s*if \(dragRef\.current\) \{/);
  assert.match(menu, /latestRef\.current\.onDraggingChange\?\.\(false\)/);
  // Closing mid-drag drops the lock synchronously on the
  // visible transition and again in the visibility effect, so
  // it cannot survive into the next open.
  assert.match(menu, /\} else \{\s*setSliderDragging\(false\);\s*\}/);
  assert.match(menu, /if \(!visible\) \{\s*\/\/ Closed mid-drag[^\n]*\n[^\n]*\n\s*setSliderDragging\(false\);/);
});

test('measureInWindow that never answers falls back instead of hanging', () => {
  // Button measure (Player): timeout opens unanchored (the
  // menu's bottom-right fallback); a late callback still
  // anchors, but only for the attempt that is still current --
  // closing invalidates it so it cannot reopen the menu.
  assert.match(player, /const timer = setTimeout\(\(\) => open\(null\), 400\);/);
  assert.match(player, /if \(attempt !== playerSettingsMenuAttemptRef\.current\) return;/);
  assert.match(player, /const closePlayerSettingsMenu = \(\) => \{\s*\/\/ Invalidate any measure still in flight[^\n]*\n[^\n]*\n\s*playerSettingsMenuAttemptRef\.current \+= 1;/);
  assert.match(player, /onClose=\{closePlayerSettingsMenu\}/);
  // Invalid rects are treated as unanchored, never as NaN
  // panel coordinates.
  assert.match(player, /\[x, y, width, height\]\.every\(Number\.isFinite\) && width > 0/);
  // Overlay measure (menu): timeout applies the window-fill
  // origin so the panel becomes visible/touchable; a late
  // callback corrects it, and a resize remeasure that times
  // out keeps the previous origin instead of the guess.
  assert.match(menu, /timer = setTimeout\(fallback, 400\);/);
  assert.match(menu, /const fallback = \(\) => \{\s*if \(!alive \|\| answered\) return;/);
  assert.match(menu, /if \(!overlayOriginRef\.current\) \{\s*applyOverlayOrigin\(\{\s*x: 0, y: 0, width: windowWidth, height: windowHeight,\s*\}\);/);
  assert.match(menu, /answered = true;\s*clearTimeout\(timer\);/);
});

test('anchor is remeasured when the container resizes while open', () => {
  // The anchor rect is measured at open; resize/F11/rotation
  // moves the button, so the effect keyed on the measured
  // container size remeasures it (skipping when the size the
  // anchor was taken at is still current).
  assert.match(player, /playerSettingsAnchorDimsRef\.current = dims;/);
  assert.match(player, /if \(dims && dims\.width === screenWidth\s*&& dims\.height === screenHeight\) \{\s*return undefined;\s*\}/);
  assert.match(player, /\}, \[playerSettingsMenuVisible, screenWidth, screenHeight\]\);/);
  // A remeasure that never answers drops the stale rect to
  // the unanchored fallback instead of positioning from it.
  assert.match(player, /setTimeout\(\(\) => \{\s*if \(attempt !== playerSettingsMenuAttemptRef\.current\) return;[\s\S]*?setPlayerSettingsAnchor\(null\);\s*\}, 400\);/);
});
