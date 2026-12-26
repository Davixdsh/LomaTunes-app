const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const model = require('../../LomaTunes-app-for-Android/src/screens/libraryModel.js');

test('library chips match the reference format', () => {
  assert.deepEqual(model.LIBRARY_FILTERS.map((f) => f.label),
    ['Playlists', 'Músicas', 'Álbuns', 'Artistas', 'Perfis', 'Podcasts']);
  const library = read('LomaTunes-app-for-Android/src/screens/Library.js');
  assert.ok(library.includes('BIBLIOTECA'));
  assert.ok(library.includes('DOWNLOADS'));
  assert.ok(library.includes('Atividade recente'));
  // No chip selected mixes playlists with most listened artists.
  assert.ok(library.includes('[...playlistCards, ...artistCards'));
});

test('most listened artists derive from history with counts', () => {
  const songs = model.dedupeSongs(
    [{ id: 'a', title: 'One', artist: 'Stray Kids' },
     { id: 'b', title: 'Two', artist: 'BTS' }],
    [{ id: 'a', title: 'One', artist: 'Stray Kids' },
     { id: 'c', title: 'Three', artist: 'Stray Kids', album: 'ATE' }]);
  assert.equal(songs.length, 3);
  const artists = model.deriveArtists(songs);
  assert.equal(artists[0].name, 'Stray Kids');
  assert.equal(artists[0].plays, 2);
  const albums = model.deriveAlbums(songs);
  assert.equal(albums.length, 1);
  assert.equal(albums[0].title, 'ATE');
});

test('artist page registered on Android and Windows, Home opens it', () => {
  assert.ok(read('LomaTunes-app-for-Android/App.js')
    .includes('name="Artist"'));
  assert.ok(read('LomaTunes-app-for-Windows/src/App.js')
    .includes('name="Artist"'));
  assert.ok(read('LomaTunes-app-for-Android/src/screens/Home.js')
    .includes("navigate('Artist'"));
  const artist = read('LomaTunes-app-for-Android/src/screens/Artist.js');
  assert.ok(artist.includes("search(name, 30, 'music')"));
  for (const label of ['Aleatório', 'Mix', 'Inscrito', 'Principais faixas',
    'Mostrar tudo', 'Álbuns', 'Singles e EPs', 'Vídeos',
    'Apresentações ao vivo', 'Da sua biblioteca', 'MAIS']) {
    assert.ok(artist.includes(label), label);
  }
  const py = read('shared/python/ytdlp/innertube.py');
  assert.ok(py.includes('def artist_page'));
  assert.ok(py.includes('monthlyListenerCount'));
  assert.ok(artist.includes("navigation.navigate('Player'"));
});
