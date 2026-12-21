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
    `${artistSource}; return { getVideoId, normalizeName, cleanTitleText, parseArtistFromTrack, cleanArtistName, cleanNormalizedArtistKey };`,
  )(storage);
  const coverSource = read('src/services/coverCacheService.js')
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/export default \{[\s\S]*?\};?\s*$/, '')
    .replace(/^export\s+/gm, '');
  return new Function(
    'AsyncStorage', 'getVideoId', 'normalizeName', 'cleanTitleText', 'parseArtistFromTrack', 'cleanArtistName', 'cleanNormalizedArtistKey',
    `${coverSource}; return { COVER_CACHE_KEY, YOUTUBE_COVER_ONLY, coverKeysForTrack, warmCoverCache, getCachedCoverUrl, rememberCover, clearCoverCache, sizedCoverUrl };`,
  )(storage, artist.getVideoId, artist.normalizeName, artist.cleanTitleText, artist.parseArtistFromTrack, artist.cleanArtistName, artist.cleanNormalizedArtistKey);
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

test('cover is YouTube only for now: LRC.RED cover never stored or shown', async () => {
  const storage = fakeStorage();
  const service = loadService(storage);
  assert.equal(service.YOUTUBE_COVER_ONLY, true);
  assert.equal(await service.rememberCover(track, cover), false);
  await service.warmCoverCache();
  assert.equal(service.getCachedCoverUrl(track), null);
  assert.equal(storage.values.has(service.COVER_CACHE_KEY), false);
  // Player/Home keep the track's own YouTube artwork; lyrics do not
  // even fetch the clean cover while the switch is on.
  const player = read('src/screens/Player.js');
  assert.match(player, /const hiResCoverUrl = null;/);
  const lyrics = read('src/services/lyricsService.js');
  assert.match(lyrics, /isrc && !YOUTUBE_COVER_ONLY \? fetchCover/);
  // Explicit clear still works for covers cached before the switch.
  const seeded = loadService(fakeStorage({
    [service.COVER_CACHE_KEY]: JSON.stringify({'vid:abcdefghijk': {url: cover.url, savedAt: 1}}),
  }));
  const result = await seeded.clearCoverCache();
  assert.equal(result.success, true);
  assert.ok(result.removed >= 1);
});

test('data management screen: cache buttons moved from Profile, clear data/cache', () => {
  const profile = read('src/screens/profile/ProfileActions.js');
  assert.match(profile, /Gerenciamento de dados e cache/);
  assert.match(profile, /navigate\('DataManagement'\)/);
  assert.doesNotMatch(profile, /Limpar cache de/);
  const screen = read('src/screens/DataManagement.js');
  for (const label of ['Limpar todo o cache', 'Limpar cache de letras',
    'Limpar cache de músicas', 'Limpar cache de videoclipes',
    'Limpar cache de capas', 'Limpar dados do aplicativo']) {
    assert.ok(screen.includes(label), label);
  }
  // Storage usage must count the media cache FILES, not only
  // AsyncStorage keys, and offer deleting every download.
  assert.ok(screen.includes('Apagar todas as músicas baixadas'));
  assert.ok(screen.includes('Cache de músicas:'));
  assert.ok(screen.includes('Cache de videoclipes:'));
  assert.ok(screen.includes('Total:'));
  const usage = read('src/services/dataManagementService.js');
  assert.match(usage, /mediaCacheStats\(\)/);
  assert.match(usage, /totalBytes = downloads\.bytes \+ mediaCacheBytes \+ storageBytes/);
  const app = read('App.js');
  assert.match(app, /name="DataManagement"/);
});

test('NowPlayingBar: still cover + title/artist outside Player, click returns to Player', () => {
  const bar = read('src/components/NowPlayingBar.js');
  const top = read('src/components/TopTabBar.js');
  assert.match(bar, /onPlaybackStatusChange/);
  assert.match(bar, /getNowPlayingTrack\(\)/);
  // Davi discarded the rotating cover outside the Player (2026-12-18):
  // no animation loop, no rotate transform, cover shown still in the
  // bottom now-playing bar; the top brand never duplicates the song.
  assert.doesNotMatch(bar, /Animated\.loop/);
  assert.doesNotMatch(bar, /rotate:/);
  assert.doesNotMatch(bar, /SpinningCover|spinValue/);
  assert.doesNotMatch(top, /nowPlayingTrack/);
  assert.match(bar, /track\.title/);
  assert.match(bar, /track\.artist/);
  assert.match(bar, /navigate\?\.\('Player', \{ reattachTrackUri:/);
  // Idle brand stays exactly as before.
  assert.match(top, />LomaTunes<\/Text>/);
  assert.match(top, />♪<\/Text>/);
});

test('returning to Player reattaches instead of reloading from 0:00', () => {
  // 0.3.1 recording: clicking the now-playing cover remounted the Player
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
