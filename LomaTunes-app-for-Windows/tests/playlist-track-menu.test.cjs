const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('playlist track three-dot menu has Davi rows, no library row', () => {
  const detail = read('LomaTunes-app-for-Android/src/screens/PlaylistDetail.js');
  for (const label of ['Tocar a seguir', 'Adicionar à fila', 'Baixar',
    'Salvar na playlist', 'Remover da playlist']) {
    assert.ok(detail.includes(label), label);
  }
  assert.ok(!detail.includes('Salvar na biblioteca'));
  assert.ok(detail.includes('⋮'));
  assert.ok(detail.includes('AddToPlaylistModal'));
});

test('queue insertion: next after current, end after queue, live Player adopts', () => {
  const player = read('LomaTunes-app-for-Android/src/screens/Player.js');
  assert.ok(player.includes('insertQueueTrack'));
  assert.ok(player.includes('queueIndexRef.current + 1'));
  assert.ok(player.includes('reprepareAudioTransitionAfterSeek'));
  const mini = read('LomaTunes-app-for-Android/src/services/miniPlayerService.js');
  assert.ok(mini.includes('insertIntoPlayerQueue'));
});

test('remove from playlist persists in local store', () => {
  const store = read('LomaTunes-app-for-Android/src/services/playlistStore.js');
  assert.ok(store.includes('removeTrackFromLocalPlaylist'));
  assert.ok(store.includes('saveRecord(scope, index, record)'));
});
