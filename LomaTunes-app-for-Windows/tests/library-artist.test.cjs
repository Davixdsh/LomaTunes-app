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

test('artist cards never use the song cover; official photo resolved', () => {
  const artists = model.deriveArtists([
    {id: 'a', title: 'Chk Chk Boom', artist: 'Stray Kids',
     artworkUrl: 'https://example/song.jpg',
     artistBrowseId: 'UCIMmuidNJdncfMEelOU08Fg'}]);
  assert.equal(artists[0].artworkUrl, null);
  assert.equal(artists[0].browseId, 'UCIMmuidNJdncfMEelOU08Fg');
  const library = read('LomaTunes-app-for-Android/src/screens/Library.js');
  assert.ok(library.includes("summary: true"));
  assert.ok(library.includes('@loma_artist_artwork_v2'));
  const py = read('shared/python/ytdlp/innertube.py');
  // Artists-filter search + audience ranking: official channel wins
  // over a same-name homonym (Stray Kids 84.2M vs 5.68k).
  assert.ok(py.includes('_MUSIC_ARTISTS_PARAMS'));
  assert.ok(py.includes('_audience_size'));
  assert.ok(py.includes('def artist_summary'));
  assert.ok(py.includes('_artist_refs_from_columns'));
});

test('search shows artist first and player artist name opens page', () => {
  const search = read('LomaTunes-app-for-Android/src/screens/Search.js');
  assert.ok(search.includes('search-artist-result'));
  assert.ok(search.includes('ListHeaderComponent={renderArtistHeader()}'));
  for (const rel of [
    'LomaTunes-app-for-Android/src/screens/player/PlayerAudioView.js',
    'LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js',
    'LomaTunes-app-for-Android/src/screens/player/PlayerVideoView.js',
    'LomaTunes-app-for-Windows/src/adapters/PlayerVideoView.windows.js']) {
    assert.ok(read(rel).includes('ArtistNameLink'), rel);
  }
  const link = read('LomaTunes-app-for-Android/src/components/ArtistNameLink.js');
  assert.ok(link.includes("push('Artist'"));
});

test('backdrop gradient is smooth, no band lines; save icon is + only', () => {
  const fade = read('LomaTunes-app-for-Android/src/components/BackdropFade.js');
  assert.ok(fade.includes('GRADIENT_PNG'));
  assert.ok(!fade.includes('BAND_COUNT'));
  assert.ok(fade.includes('data:image/png;base64,'));
  assert.ok(fade.includes('pointerEvents="none"'));
  assert.ok(fade.includes('resizeMode="stretch"'));
  assert.ok(fade.includes('scaleY'));
  assert.ok(fade.includes('smoothstep') || fade.includes('Smoothstep'));
  for (const rel of [
    'LomaTunes-app-for-Android/src/screens/PlaylistDetail.js',
    'LomaTunes-app-for-Android/src/screens/Artist.js']) {
    const src = read(rel);
    assert.ok(src.includes('BackdropFade'), rel);
    assert.ok(!src.includes('BACKDROP_FADE_BANDS'), rel);
    assert.ok(!src.includes('heroGradientMid'), rel);
  }
  const playlist = read('LomaTunes-app-for-Android/src/screens/PlaylistDetail.js');
  // Salvar na playlist: only the centered +, no three lines above it.
  assert.ok(playlist.includes("['＋', 'Salvar na playlist'"));
  assert.ok(!playlist.includes('☰＋'));
  assert.ok(playlist.includes("textAlign: 'center'"));
});

test('artist channel is always the official one, never a guess', () => {
  const py = read('shared/python/ytdlp/innertube.py');
  // No substring fallback and no refs[0] blind trust.
  assert.ok(!py.includes('pool = exact or fallback'));
  assert.ok(py.includes('OFFICIAL_ARTIST_BADGE'));
  assert.ok(py.includes('candidate["browseId"] != browse_id'));
  const link = read('LomaTunes-app-for-Android/src/components/ArtistNameLink.js');
  assert.ok(link.includes('matchedRef'));
  const home = read('LomaTunes-app-for-Android/src/screens/Home.js');
  assert.ok(home.includes("/^UC[\\w-]+$/"));
});

test('artist Mix only artist songs, logged personal, logged-out famous', async () => {
  const { buildArtistMix } = await import(
    '../../LomaTunes-app-for-Android/src/services/artistMix.js');
  const top = [
    { videoId: 'a1', artist: 'Stray Kids' },
    { videoId: 'a2', artist: 'Stray Kids' },
  ];
  const radio = [
    { videoId: 'x1', artist: 'BTS' },
    { videoId: 'a3', artists: [{ name: 'Stray Kids' }] },
  ];
  const library = [{ videoId: 'a9', artist: 'Stray Kids' }];
  const out = buildArtistMix({ artistName: 'Stray Kids',
    topTracks: top, radioTracks: radio, libraryTracks: library,
    loggedIn: false });
  assert.deepEqual(out.map((t) => t.videoId), ['a1', 'a2', 'a3']);
  const logged = buildArtistMix({ artistName: 'Stray Kids',
    topTracks: top, radioTracks: radio, libraryTracks: library,
    loggedIn: true });
  assert.equal(logged[0].videoId, 'a9');
  assert.ok(!logged.some((t) => t.videoId === 'x1'));
  const leak = buildArtistMix({ artistName: 'Kids', topTracks: [],
    radioTracks: [{ videoId: 's1', artist: 'Stray Kids' },
      { artist: 'Kids' }], loggedIn: true });
  assert.deepEqual(leak, []);
});

test('artist banner is full-width, complete image, smooth gradient', async () => {
  const { artistHeroHeight } = await import(
    '../../LomaTunes-app-for-Android/src/services/artistBanner.js');
  // Complete 2.4:1 banner inside the clamps: height follows width.
  assert.equal(artistHeroHeight(1200, 2.4), 500);
  assert.equal(artistHeroHeight(960, 2.4), 400);
  // Very wide window: capped, never an 800px hero.
  assert.equal(artistHeroHeight(1920, 2.4), 520);
  // Phone: floor keeps name/back usable.
  assert.equal(artistHeroHeight(390, 2.4), 260);
  // Square avatar / unknown aspect never makes a square hero.
  assert.equal(artistHeroHeight(1200, 1), 500);
  assert.equal(artistHeroHeight(1200, 0), 500);
  assert.equal(artistHeroHeight(0, undefined), 500);

  const artist = read('LomaTunes-app-for-Android/src/screens/Artist.js');
  // Banner bleeds edge to edge: the page column no longer caps
  // the hero at 1500px; only the text sections keep the cap.
  assert.ok(artist.includes("content: { paddingBottom: 46, width: '100%' }"));
  assert.ok(!artist.includes(
    "content: { paddingBottom: 46, width: '100%', maxWidth: 1500"));
  assert.ok(artist.includes('heroWidth || windowWidth, page?.thumbnailAspect'));
  // Hero photo fills the banner (cover, high-resolution rendition
  // with the other candidates as fallback), like the playlist
  // backdrop that Davi approved.
  // Back button layering lives on the Focusable wrapper (the
  // hero's child), not only on the inner TouchableOpacity.
  assert.match(artist,
    /<Focusable id="artist-back"[^>]*style=\{styles\.backWrap\}/s);
  assert.match(artist, /backWrap: \{ zIndex: 2, alignSelf: 'flex-start' \}/);
  assert.ok(artist.includes('extraUris={heroCandidates.slice(1)}'));
  assert.ok(artist.includes('highResolution transparentPlaceholder'));
  // Gradient spans the whole hero into the page background.
  assert.ok(artist.includes("heroFade: { height: '100%' }"));
  assert.ok(!artist.includes('bottom: undefined'));

  const fade = read('LomaTunes-app-for-Android/src/components/BackdropFade.js');
  // Explicit full width + paint order over the photo, top anchor
  // for the reversed fade; still the single stretched PNG.
  assert.ok(fade.includes("width: '100%'"));
  assert.ok(fade.includes('zIndex: 1'));
  assert.ok(fade.includes('styles.fadeTop'));
  assert.ok(fade.includes('resizeMode="stretch"'));

  const py = read('shared/python/ytdlp/innertube.py');
  assert.ok(py.includes('"thumbnailAspect"'));
  assert.ok(py.includes('wide_thumbs'));
});

test('artist hero follows the playlist backdrop recipe (0.4.29)', () => {
  // Davi 0.4.29: banner more complete, still no gradient. The
  // PNG and geometry were correct; the hero-only composition
  // (photo + reverse top fade + bottom fade as direct siblings
  // of the text) was the defect. Pin the playlist recipe:
  // in-flow spacer, one absolute pointerEvents-none backdrop
  // container keyed by artwork holding photo -> intermediate
  // layer -> ONE full-height BackdropFade, text outside it as
  // the following overlay sibling.
  const artist = read('LomaTunes-app-for-Android/src/screens/Artist.js');
  const playlist = read(
    'LomaTunes-app-for-Android/src/screens/PlaylistDetail.js');
  // Playlist reference order: artwork, tint, fade.
  const pArt = playlist.indexOf('styles.headerBackdropImage');
  const pTint = playlist.indexOf('styles.headerBackdropTint');
  const pFade = playlist.indexOf('<BackdropFade');
  assert.ok(pArt > 0 && pArt < pTint && pTint < pFade,
    'playlist order artwork<tint<fade');

  const hero = artist.slice(artist.indexOf('styles.hero,'),
    artist.indexOf('{!!description'));
  const spacerAt = hero.indexOf('{ height: heroHeight }');
  const backdropAt = hero.indexOf(
    '<View key={heroArtwork} style={styles.heroBackdrop}');
  const photoAt = hero.indexOf('<TrackArtwork uri={heroArtwork}');
  const tintAt = hero.indexOf('<View style={styles.heroTint} />');
  const fadeAt = hero.indexOf('<BackdropFade');
  const overlayAt = hero.indexOf('<View style={styles.heroOverlay}>');
  const backAt = hero.indexOf('id="artist-back"');
  const nameAt = hero.indexOf('styles.name');
  assert.ok(spacerAt > 0 && spacerAt < backdropAt, 'in-flow spacer first');
  assert.ok(backdropAt < photoAt && photoAt < tintAt && tintAt < fadeAt,
    'backdrop order photo<tint<fade');
  assert.ok(fadeAt < overlayAt && overlayAt < backAt && backAt < nameAt,
    'text outside backdrop, following overlay sibling');
  assert.match(hero, /pointerEvents="none"/);
  // Exactly one fade in the hero, no reverse top fade anywhere
  // in the screen; legibility comes from the back text shadow.
  assert.equal((artist.match(/<BackdropFade/g) || []).length, 1);
  assert.doesNotMatch(artist, /BackdropFade reverse|heroTopFade/);
  assert.match(artist, /heroFade: \{ height: '100%' \}/);
  assert.match(artist, /textShadowColor: 'rgba\(0,0,0,0\.65\)'/);
  // Backdrop container is absolute + clipped; spacer in flow;
  // name column keeps the 1500px alignment, banner edge-to-edge.
  assert.match(artist,
    /heroBackdrop: \{\s+\.\.\.StyleSheet\.absoluteFillObject, overflow: 'hidden',/);
  assert.match(artist, /heroOverlay: \{\s+\.\.\.StyleSheet\.absoluteFillObject,/);
  assert.match(artist, /maxWidth: 1500, alignSelf: 'center',\s+\},\s+name:/);
  assert.ok(artist.includes("content: { paddingBottom: 46, width: '100%' }"));
});

test('BackdropFade PNG alpha ramps transparent to page background', () => {
  // Decode the shipped asset: 1x512 RGBA, #121212 with alpha
  // rising smoothly 0 -> 255, so the gradient itself is sound
  // and only composition could hide it.
  const zlib = require('node:zlib');
  const fade = read('LomaTunes-app-for-Android/src/components/BackdropFade.js');
  const b64 = fade.match(/base64,'\s*\+\s*'([^']+)'/)[1];
  const data = Buffer.from(b64, 'base64');
  assert.deepEqual([...data.subarray(0, 8)],
    [137, 80, 78, 71, 13, 10, 26, 10], 'PNG signature');
  let pos = 8;
  let width = 0; let height = 0; let bitDepth = 0; let colorType = 0;
  const idat = [];
  while (pos < data.length) {
    const length = data.readUInt32BE(pos);
    const type = data.toString('ascii', pos + 4, pos + 8);
    const chunk = data.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
    } else if (type === 'IDAT') {
      idat.push(chunk);
    }
    pos += 12 + length;
  }
  assert.equal(width, 1);
  assert.equal(height, 512);
  assert.equal(bitDepth, 8);
  assert.equal(colorType, 6, 'RGBA');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  assert.equal(raw.length, height * (stride + 1));
  // Unfilter (bpp 4) and collect alpha + RGB.
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
      let value = row[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[y * stride + x] = value & 0xff;
    }
  }
  const alphas = [];
  for (let y = 0; y < height; y += 1) {
    assert.deepEqual([...pixels.subarray(y * stride, y * stride + 3)],
      [18, 18, 18], '#121212 at every row');
    alphas.push(pixels[y * stride + 3]);
  }
  assert.equal(alphas[0], 0, 'transparent at top');
  assert.equal(alphas[height - 1], 255, 'opaque page background at bottom');
  for (let y = 1; y < height; y += 1) {
    assert.ok(alphas[y] >= alphas[y - 1], `alpha monotonic at ${y}`);
    assert.ok(alphas[y] - alphas[y - 1] <= 2, `no band step at ${y}`);
  }
  // Smoothstep: quarter height is still mostly transparent,
  // three-quarter height mostly opaque.
  assert.ok(alphas[Math.floor(height / 4)] < 64);
  assert.ok(alphas[Math.floor(height * 3 / 4)] > 191);
});
