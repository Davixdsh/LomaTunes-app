const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const RUNTIME_FILES = [
  'LomaTunes-app-for-Android/src/native/YtDlpBridge.js',
  'LomaTunes-app-for-Android/src/services/mediaService.js',
  'LomaTunes-app-for-Android/src/services/streamService.js',
  'LomaTunes-app-for-Android/src/services/searchService.js',
  'LomaTunes-app-for-Android/src/services/prefetchService.js',
  'LomaTunes-app-for-Android/src/services/diagnosticsService.js',
  'LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js',
  'LomaTunes-app-for-Android/src/utils/errors.js',
  'shared/python/ytdlp/main.py',
  'shared/python/ytdlp/stream.py',
  'shared/python/ytdlp/innertube.py',
];

test('InnerTube operations are never logged with YT-DLP identifiers', () => {
  for (const file of RUNTIME_FILES) {
    const text = read(file);
    assert.ok(!/YTDLP_/.test(text), `${file} still emits a YTDLP_* code`);
    assert.ok(!text.includes('local-ytdlp'), `${file} still logs source=local-ytdlp`);
    assert.ok(!text.includes('ytdlp-result'), `${file} still logs ytdlp-result`);
  }
});

test('extraction source and error codes use InnerTube naming', () => {
  assert.ok(read('LomaTunes-app-for-Android/src/services/mediaService.js')
    .includes("source: 'youtube-innertube'"));
  assert.ok(read('shared/python/ytdlp/innertube.py')
    .includes('"INNERTUBE_FORMAT_NOT_FOUND"'));
  assert.ok(read('LomaTunes-app-for-Android/src/utils/errors.js')
    .includes('translateInnerTubeError'));
});
