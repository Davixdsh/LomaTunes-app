const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';

test('LomaMix stage 1: TransitionPlan contract, 900ms visual', () => {
  const util = read(A + 'src/utils/lomaMixTransition.js');
  assert.match(util, /LOMAMIX_VISUAL_DURATION_MS = 900/);
  assert.match(util, /outgoingTrackId/);
  assert.match(util, /incomingTrackId/);
  assert.match(util, /generation/);
  assert.match(util, /source: 'visual'/);
  // Flip safety: same identity never transitions.
  assert.match(util, /prev !== next/);
});

test('LomaMix stage 1: one progress drives cover and backdrop layers', () => {
  const view = read(A + 'src/screens/player/PlayerAudioView.js');
  assert.match(view, /useLomaMixTransition\(currentTrack\)/);
  // Outgoing cover foreground + outgoing backdrop, same opacity.
  assert.equal((view.match(/opacity: outgoingOpacity/g) || []).length, 2);
  assert.match(view, /blurRadius=\{24\}/);
  const hook = read(A + 'src/screens/player/useLomaMixTransition.js');
  assert.match(hook, /Animated\.timing\(progress/);
  assert.match(hook, /useNativeDriver: true/);
  assert.match(hook, /shouldTransition\(previous, currentTrack\)/);
  // No zoom/movement exaggeration.
  assert.doesNotMatch(hook, /scale|translate/);
});
