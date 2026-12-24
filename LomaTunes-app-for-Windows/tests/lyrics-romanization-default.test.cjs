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

test('prefetched audio URL reused on advance despite URI spelling/title drift', () => {
  const meta = read('LomaTunes-app-for-Android/src/utils/streamMetadata.js')
    .replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const sandbox = {cleanArtistName: (v) => v || ''};
  vm.runInNewContext(meta + '\nthis.api = {sameVideoUri};', sandbox);
  const {sameVideoUri} = sandbox.api;
  assert.equal(sameVideoUri('https://music.youtube.com/watch?v=aaaaaaaaaaa&list=x',
    'https://www.youtube.com/watch?v=aaaaaaaaaaa'), true);
  assert.equal(sameVideoUri('https://youtu.be/aaaaaaaaaaa',
    'https://www.youtube.com/watch?v=bbbbbbbbbbb'), false);
  const prefetch = read('LomaTunes-app-for-Android/src/services/prefetchService.js');
  // Identity is profile+type+videoId key; exact title/artist text no
  // longer discards a ready URL. Audio tasks precede clip tasks.
  assert.doesNotMatch(prefetch, /cleanArtistName\(state\.sourceArtist\) ===/);
  assert.match(prefetch, /Clip tasks after every audio task/);
  const media = read('LomaTunes-app-for-Android/src/services/mediaService.js');
  assert.match(media, /sameVideoUri\(prefetched\.mediaUrl, effectiveUri\)/);
});

test('fade layers: memoized opacity node, sibling order, no readiness re-render', () => {
  for (const rel of [
    'LomaTunes-app-for-Android/src/screens/player/PlayerAudioView.js',
    'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js']) {
    const view = read(rel);
    assert.match(view, /useMemo\(\(\) => mixProgress\.interpolate/, rel);
    assert.doesNotMatch(view, /lomamix-(current|outgoing)-(cover|backdrop)"[^>]*zIndex/, rel);
  }
  const hook = read('LomaTunes-app-for-Android/src/screens/player/useLomaMixTransition.js');
  assert.doesNotMatch(hook, /setReadinessTick/);
});
