// Whole Home shelf by shelf (Davi: Home inteira separada em fileiras
// como o YouTube Music entrega, nao so Ouvir de novo). Titles/order
// are the server's, items tappable by kind, anonymous shelves only
// under the honest starter label, previous account shelves cleared.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const readAndroid = p =>
  fs.readFileSync(path.join(root, '..', 'LomaTunes-app-for-Android', p), 'utf8');

test('both bridges carry shelves and shelf diagnostics', () => {
  for (const src of [readAndroid('src/native/YtDlpBridge.js'),
                     read('src/adapters/YtDlpBridge.windows.js')]) {
    assert.match(src, /export function sanitizeHomeShelves/);
    assert.match(src, /shelves: sanitizeHomeShelves\(result\?\.shelves\)/);
    assert.match(src, /shelfCount: Number\(diagnostics\?\.shelfCount\)/);
    assert.match(src, /\['song', 'playlist', 'artist'\]/);
  }
});

test('home renders delivered shelves in order, items tappable by kind', () => {
  const home = readAndroid('src/screens/Home.js');
  assert.match(home, /accountShelves\.map\(\(shelf, shelfIndex\)/);
  assert.match(home, /\{shelf\.title\}/);
  assert.match(home, /openShelfItem/);
  assert.match(home, /kind === 'playlist'/);
  assert.match(home, /youtubePlaylistId: item\.playlistId/);
  assert.match(home, /kind === 'artist'/);
  // Local shelves stay below, after the delivered ones.
  assert.ok(home.indexOf('accountShelves.map')
    < home.indexOf('Suas Mais Tocadas'));
  assert.ok(home.indexOf('Suas Mais Tocadas')
    < home.indexOf('>Meu Mix</Text>'));
});

test('no generic shelf disguised as account; account change clears', () => {
  const home = readAndroid('src/screens/Home.js');
  // Account shelves only when the source is the account.
  assert.match(home, /accountSource && \(\(result\?\.tracks/);
  // Anonymous starter keeps its honest label.
  assert.match(home, /'Para começar'/);
  assert.match(home, /starter\?\.shelves/);
  // Previous account shelves never stay on screen.
  assert.match(home, /setAccountShelves\(\[\]\);\s*\n\s*setAccountRecs\(\[\]\);/);
});

test('shelf artwork keeps delivered proportion: video 16:9, album square', () => {
  // Davi 0.6.1 photo: Favoritos antigos video covers letterboxed in
  // the square album box with a grey band on top.
  for (const src of [readAndroid('src/native/YtDlpBridge.js'),
                     read('src/adapters/YtDlpBridge.windows.js')]) {
    assert.match(src, /artworkAspect: Number\(track\?\.artworkAspect\) \|\| 0/);
    assert.match(src, /artworkAspect: Number\(item\?\.artworkAspect\) \|\| 0/);
  }
  const home = readAndroid('src/screens/Home.js');
  assert.match(home, /wideCount \* 2 > shelf\.items\.length/);
  assert.match(home, /artworkAspect=\{shelfAspect\}/);
  const card = readAndroid('src/components/MusicCard.js');
  assert.match(card, /wideArtwork \? 16 \/ 9 : 1/);
  // Video covers: same height as square covers, wider card.
  assert.match(card, /const artworkHeight = isCompact \? compactSize : undefined;/);
  assert.match(card, /Math\.round\(compactSize \* \(wideArtwork \? 16 \/ 9 : 1\)\)/);
  assert.match(card, /resizeMode="cover"/);
  const py = fs.readFileSync(path.join(root, '..', 'shared', 'python',
    'ytdlp', 'innertube.py'), 'utf8');
  assert.match(py, /def _thumbnail_aspect/);
  assert.match(py, /"artworkAspect": aspect/);
});
