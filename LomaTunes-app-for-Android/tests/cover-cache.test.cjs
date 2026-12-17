const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

// Load the ESM services without a bundler (same pattern as mini-player).
function loadService(storage) {
  const artistSource = read('src/services/artistService.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/export default \{[\s\S]*?\};?\s*$/, '')
    .replace(/^export\s+/gm, '');
  const artist = new Function(
    'AsyncStorage',
    `${artistSource}; return { getVideoId, normalizeName, cleanTitleText, parseArtistFromTrack };`,
  )(storage);
  const coverSource = read('src/services/coverCacheService.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/export default \{[\s\S]*?\};?\s*$/, '')
    .replace(/^export\s+/gm, '');
  return new Function(
    'AsyncStorage', 'getVideoId', 'normalizeName', 'cleanTitleText', 'parseArtistFromTrack',
    `${coverSource}; return { COVER_CACHE_KEY, coverKeysForTrack, warmCoverCache, getCachedCoverUrl, rememberCover, clearCoverCache, sizedCoverUrl };`,
  )(storage, artist.getVideoId, artist.normalizeName, artist.cleanTitleText, artist.parseArtistFromTrack);
}

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async getItem(key) { return values.has(key) ? values.get(key) : null; },
    async setItem(key, value) { values.set(key, value); },
    async removeItem(key) { values.delete(key); },
  };
}

const track = {
  id: 'abcdefghijk',
  title: 'DIVINE',
  artist: 'Stray Kids',
  artworkUrl: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg',
};
const cover = { url: 'https://lrc.red/s/USXXX.webp?size=2000', source: 'lrc.red' };

test('cover cache: remember by video id and artist/title, Home lookup hits', async () => {
  const storage = fakeStorage();
  const service = loadService(storage);
  await service.rememberCover(track, cover);
  assert.equal(service.getCachedCoverUrl(track), cover.url);
  // Same song without the video id (Home history shape) still hits.
  assert.equal(
    service.getCachedCoverUrl({ title: 'DIVINE', artist: 'Stray Kids' }),
    cover.url,
  );
  assert.equal(service.getCachedCoverUrl({ title: 'Other', artist: 'Stray Kids' }), null);
  // Persisted under its own key, separate from the lyrics cache.
  assert.ok(storage.values.has(service.COVER_CACHE_KEY));
  assert.equal(service.sizedCoverUrl(cover.url), 'https://lrc.red/s/USXXX.webp?size=500');
});

test('cover cache: seeds from covers already in the lyrics cache', async () => {
  const storage = fakeStorage({
    '@loma_lyrics_cache_v2': JSON.stringify({
      'lrc:stray kids::divine': {
        savedAt: 1,
        value: { queriedArtist: 'Stray Kids', queriedTitle: 'DIVINE', coverUrl: cover.url },
      },
    }),
  });
  const service = loadService(storage);
  await service.warmCoverCache();
  assert.equal(service.getCachedCoverUrl(track), cover.url);
});

test('cover cache: only the explicit clear removes covers', async () => {
  const storage = fakeStorage();
  const service = loadService(storage);
  await service.rememberCover(track, cover);
  const result = await service.clearCoverCache();
  assert.equal(result.success, true);
  assert.ok(result.removed >= 1);
  assert.equal(service.getCachedCoverUrl(track), null);
  assert.equal(storage.values.has(service.COVER_CACHE_KEY), false);
});

test('wiring: lyrics feed the cover cache, Profile button, Home prefers it', () => {
  const lyrics = read('src/services/lyricsService.js');
  assert.match(lyrics, /rememberCover\(track, cover/);
  assert.match(lyrics, /rememberCover\(track, data\.cover/);
  // Clearing lyrics must not clear covers.
  const clearLyrics = lyrics.slice(lyrics.indexOf('clearLyricsCache'), lyrics.indexOf('function writeCache'));
  assert.doesNotMatch(clearLyrics, /cover/i);

  const profile = read('src/screens/profile/ProfileActions.js');
  assert.match(profile, /label: 'Limpar cache de capas', run: clearCoverCache/);

  const card = read('src/components/MusicCard.js');
  assert.match(card, /useCachedCover\(track\)/);
  assert.match(card, /sizedCoverUrl\(cachedCoverUrl\) \|\| track\.artworkUrl/);
});

test('TopTabBar: spinning cover + title/artist while playing, click returns to Player', () => {
  const bar = read('src/components/TopTabBar.js');
  assert.match(bar, /onPlaybackStatusChange/);
  assert.match(bar, /getCurrentTrack\(\)/);
  assert.match(bar, /Animated\.loop/);
  assert.match(bar, /outputRange: \['0deg', '360deg'\]/);
  assert.match(bar, /nowPlaying\.track\.title/);
  assert.match(bar, /nowPlaying\.track\.artist/);
  assert.match(bar, /navigate\('Player', \{ reattachTrackUri:/);
  // Idle brand stays exactly as before.
  assert.match(bar, />LomaTunes<\/Text>/);
  assert.match(bar, />♪<\/Text>/);
});

test('returning to Player reattaches instead of reloading from 0:00', () => {
  // 0.3.1 recording: clicking the spinning cover remounted the Player
  // with the route's old params, reloaded the playing track, showed
  // 0:00 + empty green disc, then jumped to the real position.
  const player = read('src/screens/Player.js');
  assert.match(player, /const reattaching =/);
  assert.match(player, /sameTrack\(initialTrack, ongoingTrack\)/);
  assert.match(player, /useState\(reattaching \? ongoingStatus\.position \|\| 0 : 0\)/);
  assert.match(player, /useState\(reattaching \? ongoingStatus\.isPlaying === true : false\)/);
  const mount = player.slice(player.indexOf('if (reattaching) {'));
  assert.ok(mount.indexOf('setPosition(existingStatus.position') <
    mount.indexOf('loadAndPlay(initialTrack'), 'reattach branch precedes reload');
});
