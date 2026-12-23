const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';

test('recommendation source choice: setting, plumbing, honest label', () => {
  const service = read(A + 'src/services/recommendationSourceService.js');
  assert.match(service, /profileScopedKey\(KEY\)/);
  assert.match(service, /'youtube-music'/);
  assert.match(service, /value === 'youtube'/);

  const actions = read(A + 'src/screens/profile/ProfileActions.js');
  assert.match(actions, /Recomendações: YouTube Music/);
  assert.match(actions, /Recomendações: YouTube'/);
  assert.match(actions, /setRecommendationSource/);

  const bridge = read(A + 'src/native/YtDlpBridge.js');
  assert.match(bridge, /clean\.recommendationSource/);

  const rec = read(A + 'src/services/recommendationService.js');
  assert.match(rec, /getRecommendationSource/);
  assert.match(rec, /recommendationSource: sourceChoice/);
  assert.match(rec, /isAccountQueueSource/);
  assert.match(rec, /'web-youtube'/);
  // Music search unchanged: no search surface reads the choice.
  const search = read(A + 'src/services/searchService.js');
  assert.doesNotMatch(search, /recommendationSource/);

  // Counterpart metadata still fetched from YouTube Music only.
  const queue = read(A + 'src/screens/player/usePlayerQueue.js');
  assert.match(queue, /recommendationSource: 'youtube-music'/);

  const py = read('shared/python/ytdlp/innertube.py');
  assert.match(py, /_youtube_radio_queue/);
  assert.match(py, /"www\.youtube\.com", "next", "WEB"/);
  assert.match(py, /"web-youtube"/);
  assert.match(py, /"RD" \+ seed/);
});

test('web-session manual button discreet top-right, Já fiz login', () => {
  const cpp = read(
    'LomaTunes-app-for-Windows/native/LomaTunesWebSession/WebSessionWindow.cpp');
  assert.match(cpp, /L"Já fiz login"/);
  assert.doesNotMatch(cpp, /Concluir e confirmar conta/);
  assert.match(cpp, /MoveWindow\(concludeButton, width > 142 \? width - 126/);
  assert.match(cpp, /L"Voltar"/);
  assert.match(cpp, /L"Cancelar"/);
});
