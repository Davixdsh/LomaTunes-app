const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function loadPreferences() {
  const src = read('LomaTunes-app-for-Android/src/utils/lyricsPreferences.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + '\nthis.api = {normalizeLyricsDisplay};', sandbox);
  return sandbox.api;
}

test('romanization is off by default for new profiles / no stored preference', () => {
  const {normalizeLyricsDisplay} = loadPreferences();
  assert.equal(normalizeLyricsDisplay().script, 'original');
  assert.equal(normalizeLyricsDisplay({}).script, 'original');
  assert.equal(normalizeLyricsDisplay(null).script, 'original');
  assert.equal(normalizeLyricsDisplay({script: 'invalid'}).script, 'original');
  // Other display defaults are unchanged.
  assert.deepEqual({...normalizeLyricsDisplay()},
    {fontScale: 1, contrast: 'normal', script: 'original', language: 'auto'});
});

test('explicit stored romanization choice is preserved', () => {
  const {normalizeLyricsDisplay} = loadPreferences();
  assert.equal(normalizeLyricsDisplay({script: 'both'}).script, 'both');
  assert.equal(normalizeLyricsDisplay({script: 'romanized'}).script, 'romanized');
  assert.equal(normalizeLyricsDisplay({script: 'original'}).script, 'original');
});

test('original script does not run romanization work in LyricsView', () => {
  const view = read('LomaTunes-app-for-Android/src/components/LyricsView.js');
  assert.match(view, /if \(!data \|\| display\.script === 'original'\) return undefined;/);
});
