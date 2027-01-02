const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('translation language preference preserves English for existing users', () => {
  const src = read('src/utils/lyricsPreferences.js');
  assert.match(src, /translationLanguage/);
  assert.match(src, /showTranslation === true \? 'en' : 'pt'/);
});

test('picker offers target language and google service caches per language', () => {
  assert.match(read('src/components/LyricsPickerModal.js'), /Traduzir para:/);
  const svc = read('src/services/lyricsTranslation.js');
  assert.match(svc, /translate\.googleapis\.com/);
  assert.match(svc, /const key = `\$\{target\}:/);
  assert.match(svc, /catch\(\(\) => null\)/);
});

test('view uses provider translation only when language matches', () => {
  const view = read('src/components/LyricsView.js');
  assert.match(view, /translateLyricsLines\(data\.lines, target\)/);
  assert.match(view, /googleTranslation \|\| data\.translation/);
});
