/* Category-prefix defence: a shelf subtitle ("Música • Artist • Album",
 * the category alone, or the whole subtitle as the artist) must never
 * reach the clip query, lyrics, preferences, recommendations or any
 * stored surface. Run: node tests/artist-prefix.test.cjs */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { harness } = require('./regression.cjs');
const { environment, song, studio } = require('./preferences.test.cjs');

let count = 0;
async function test(name, fn) { await fn(); count++; console.log(`PASS ${name}`); }
const tick = () => new Promise(r => setTimeout(r, 0));

const contaminated = (extra = {}) => ({
  id: 'original123', videoId: 'original123',
  uri: 'https://youtube.com/watch?v=original123',
  title: 'MANIAC', artist: 'Música • Stray Kids',
  artists: [{ name: 'Música • Stray Kids' }],
  channel: 'Música • Stray Kids', resultType: 'song',
  videoType: 'MUSIC_VIDEO_TYPE_ATV', duration: '03:00', ...extra,
});

(async () => {
await test('cleanArtistName: category, subtitle, alone, real Music artist', async () => {
  const h = harness();
  const a = h.load('src/services/artistService.js');
  const cases = [
    ['Música • Stray Kids', 'Stray Kids'],
    ['Song • BTS • BE • 3:19', 'BTS'],
    ['Vídeo | Stray Kids | 2022', 'Stray Kids'],
    ['Single · IU', 'IU'],
    ['Álbum • IU', 'IU'],
    ['EP • NewJeans', 'NewJeans'],
    ['Playlist • Various Artists', 'Various Artists'],
    ['Canción • Shakira', 'Shakira'],
    ['Chanson • Stromae', 'Stromae'],
    ['Clip • ATEEZ', 'ATEEZ'],
    ['Música', ''],
    ['Song', ''],
    ['EP', ''],
    ['Música • Álbum', ''],
    ['Stray Kids • Album Name • 2022', 'Stray Kids'],
    // No separator: a real artist is never erased.
    ['Music Travel Love', 'Music Travel Love'],
    ['Single Mothers', 'Single Mothers'],
    ['The Album Leaf', 'The Album Leaf'],
    ['Stray Kids', 'Stray Kids'],
    ['', ''],
    [null, ''],
  ];
  for (const [input, expected] of cases) {
    assert.equal(a.cleanArtistName(input), expected, JSON.stringify(input));
  }
  assert.equal(a.getChannelName({ channel: 'Música', artist: 'Song • BTS' }), 'BTS');
  const enriched = a.enrichTrack(contaminated());
  assert.equal(enriched.artist, 'Stray Kids');
  assert.equal(enriched.channel, 'Stray Kids');
  assert.equal(enriched.artists.map(a => a.name).join(','), 'Stray Kids');
  const identity = a.resolveQueryIdentity(contaminated({ artist: 'Música' }));
  assert.equal(identity.artist, 'Stray Kids');
  assert.equal(a.resolveQueryIdentity(contaminated()).artist, 'Stray Kids');
});

await test('flip: contaminated song resolves the OMV with a clean query', async () => {
  const h = harness();
  const queries = [];
  h.remote(async (url) => {
    queries.push(new URL(url).searchParams.get('q'));
    return { tracks: [{
      id: 'abcdefghijk', uri: 'https://youtube.com/watch?v=abcdefghijk',
      title: 'Stray Kids "MANIAC" M/V', artist: 'Vídeo • Stray Kids',
      channel: 'JYP Entertainment', duration: 180,
      videoType: 'MUSIC_VIDEO_TYPE_OMV',
    }] };
  });
  const resolver = h.load('src/services/audioSourceService.js');
  for (const track of [
    contaminated(),
    contaminated({ artist: 'Música', channel: 'Música' }),
    contaminated({ artist: 'Música • Stray Kids • ODDINARY • 2022' }),
    contaminated({ artist: 'Stray Kids • ODDINARY' }),
  ]) {
    resolver.clearAudioSourceCache();
    const result = await resolver.resolveVideoSource(track);
    assert.equal(result.fallback, false, track.artist);
    assert.equal(result.videoId, 'abcdefghijk');
    assert.equal(result.artist, 'Stray Kids');
  }
  assert.ok(queries.length > 0);
  assert.ok(queries.every(q => q.startsWith('Stray Kids MANIAC')), queries.join(' | '));
  // A cached clip resolved under contamination is never served again:
  // resolve clean, then ask with the same video but a different clean
  // artist/title identity -- the entry must be revalidated away.
  const cached = resolver.getCachedVideoSource(contaminated());
  assert.equal(cached.videoId, 'abcdefghijk');
  assert.equal(resolver.getCachedVideoSource(
    contaminated({ artist: 'Song • BTS', title: 'Dynamite' })), null);
});

await test('search normalize cleans channel/author/uploader and cache is v4', async () => {
  const h = harness();
  h.bridge.search = async () => ({ success: true, tracks: [{
    ...contaminated(), channel: 'Música • Stray Kids',
    channelTitle: 'Song • Stray Kids', uploader: 'Vídeo • Stray Kids',
    author: 'Música',
  }] });
  const service = h.load('src/services/searchService.js');
  assert.equal(service.SEARCH_CACHE_VERSION, 'v4');
  const result = await service.searchTracks('maniac');
  const track = result.tracks[0];
  assert.equal(track.artist, 'Stray Kids');
  assert.equal(track.channel, 'Stray Kids');
  assert.equal(track.channelTitle, 'Stray Kids');
  assert.equal(track.uploader, 'Stray Kids');
  assert.equal(track.author, 'Stray Kids');
  assert.ok(service.getCacheStats().keys.every(k => k.startsWith('search:v4:')));
});

await test('bridges sanitize home/queue/history/playlist tracks', async () => {
  const nativeModule = {
    youtubeHistory: async () => ({ success: true, tracks: [contaminated()] }),
    youtubePlaylist: async () => ({ success: true, title: 'P', tracks: [contaminated()] }),
    youtubePlaylists: async () => ({ success: true, playlists: [{ id: 'x', name: 'P', artist: 'Música • BTS' }] }),
  };
  const h = harness({ 'react-native': {
    Platform: { OS: 'android' }, NativeModules: { YtDlpModule: nativeModule },
  } });
  const bridge = h.load('src/native/YtDlpBridge.js');
  const [track] = bridge.sanitizeAccountTracks([contaminated()]);
  assert.equal(track.artist, 'Stray Kids');
  assert.equal(track.artists.map(a => a.name).join(','), 'Stray Kids');
  assert.equal(track.channel, 'Stray Kids');
  assert.equal((await bridge.youtubeHistory(10)).tracks[0].artist, 'Stray Kids');
  assert.equal((await bridge.youtubePlaylist('PLx')).tracks[0].artist, 'Stray Kids');
  assert.equal((await bridge.youtubePlaylists(10)).playlists[0].artist, 'BTS');
  // Windows bridge carries the same sanitize shape.
  const windows = fs.readFileSync(path.join(__dirname,
    '../../LomaTunes-app-for-Windows/src/adapters/YtDlpBridge.windows.js'), 'utf8');
  assert.match(windows, /export function sanitizeAccountTracks/);
  assert.match(windows, /sanitizeTrackList\(await request\('youtube_history'/);
  assert.match(windows, /sanitizeTrackList\(await request\('youtube_playlist'/);
  assert.match(windows, /cleanTrackArtistFields/);
});

await test('radio filter, pick query and recommendation profile merge', async () => {
  const h = harness({
    './musicService': {
      getMostPlayed: async () => ({ tracks: [] }),
      getHistory: async () => ({ history: [] }),
      getPlaylists: async () => ({ playlists: [] }),
      getPlaylistTracks: async () => ({ tracks: [] }),
    },
  });
  const rec = h.load('src/services/recommendationService.js');
  const filtered = await rec.filterRadioTracks([contaminated()], {});
  assert.equal(filtered[0].artist, 'Stray Kids');
  assert.equal(rec.pickArtistQueryName(contaminated()), 'stray kids');
  assert.equal(rec.pickArtistQueryName({ title: 'MANIAC', artist: 'Música' }), null);
  assert.equal(rec.normalizeArtistAlias('Música • Stray Kids'), 'stray kids');

  const profile = h.load('src/services/recommendationProfileService.js');
  assert.equal(profile.recommendationArtistKey(contaminated()), 'stray kids');
  const merged = profile.normalizeRecommendationProfile({
    updatedAt: Date.now(),
    artists: {
      'musica stray kids': { score: 5, count: 2, skips: 0, lastAt: 10, label: 'Música • Stray Kids' },
      'stray kids': { score: 3, count: 1, skips: 1, lastAt: 20, label: 'Stray Kids' },
      musica: { score: 9, count: 9, skips: 0, lastAt: 30, label: 'Música' },
    },
    tracks: {
      'musica stray kids::maniac': { score: 2, count: 1, skips: 0, lastAt: 10, label: 'MANIAC' },
      'stray kids::maniac': { score: 4, count: 2, skips: 0, lastAt: 20, label: 'MANIAC' },
    },
    genres: {}, searches: {},
    recentSongs: [{ key: 'musica stray kids::maniac', at: 1 }, { key: 'stray kids::maniac', at: 2 }],
  });
  assert.equal(merged.artists['stray kids'].score, 8);
  assert.equal(merged.artists['stray kids'].count, 3);
  assert.equal(merged.artists['stray kids'].label, 'Stray Kids');
  assert.equal(merged.artists['musica stray kids'], undefined);
  assert.equal(merged.artists.musica, undefined);
  assert.equal(merged.tracks['stray kids::maniac'].score, 6);
  assert.equal(merged.recentSongs.map(item => item.key).join(','), 'stray kids::maniac');
  // Re-normalizing the merged profile does not double-count.
  const again = profile.normalizeRecommendationProfile(merged, merged.updatedAt);
  assert.equal(again.artists['stray kids'].score, 8);
});

await test('lyrics key is clean and contaminated cache entry is aliased', async () => {
  const h = harness();
  const entry = {
    found: true, savedAt: Date.now(),
    value: {
      provider: 'lrclib', syncLevel: 'line',
      attribution: { name: 'LRCLIB' },
      lines: [{ time: 1, text: 'la' }], plainText: 'la',
      queriedArtist: 'Música • Stray Kids', queriedTitle: 'MANIAC',
    },
  };
  h.stored.set('@loma_lyrics_cache_v2', JSON.stringify({
    'lrc:musica stray kids::maniac': entry,
  }));
  let fetches = 0;
  h.remote(async () => { fetches++; throw new Error('network must not run'); });
  const lyrics = h.load('src/services/lyricsService.js');
  assert.equal(lyrics.lyricsCacheKeyForTrack(contaminated()),
    'lrc:stray kids::maniac');
  const result = await lyrics.fetchLyricsForTrack(contaminated(), {});
  assert.equal(result.ok, true);
  assert.equal(result.data.fromCache, true);
  assert.equal(fetches, 0);
  const stored = JSON.parse(h.stored.get('@loma_lyrics_cache_v2'));
  assert.ok(stored['lrc:stray kids::maniac'], 'clean alias copied');
  assert.ok(stored['lrc:musica stray kids::maniac'], 'original kept');
  assert.equal(stored['lrc:stray kids::maniac'].value.queriedArtist, 'Stray Kids');
});

await test('cover cache migration copies the alias and keeps the original', async () => {
  const h = harness();
  h.stored.set('@loma_cover_cache_v1', JSON.stringify({
    'cover:musica stray kids::maniac': { url: 'https://img.test/a.webp', savedAt: 1 },
    'cover:music travel love::song': { url: 'https://img.test/b.webp', savedAt: 1 },
  }));
  const cover = h.load('src/services/coverCacheService.js');
  assert.equal(cover.coverKeysForTrack(contaminated()).join('|'),
    'vid:original123|cover:stray kids::maniac');
  await cover.warmCoverCache();
  await tick();
  const stored = JSON.parse(h.stored.get('@loma_cover_cache_v1'));
  assert.equal(stored['cover:stray kids::maniac'].url, 'https://img.test/a.webp');
  assert.ok(stored['cover:musica stray kids::maniac'], 'original kept');
  assert.ok(stored['cover:music travel love::song'], 'real Music artist kept');
});

await test('preferences: clean id, local legacy alias copied, legacy kept', async () => {
  const e = environment();
  const track = song();
  const cleanId = e.prefs.recordingPreferenceId({ ...track, artist: 'Música • BTS' });
  assert.equal(cleanId, e.prefs.recordingPreferenceId(track));
  const legacyId = e.prefs.legacyRecordingPreferenceIds(track)
    .find(id => decodeURIComponent(id).includes('musica bts'));
  assert.ok(legacyId, 'legacy id generated');
  const legacyKey = `@loma/music-preferences/v1/user-A/${legacyId}`;
  e.h.stored.set(legacyKey, JSON.stringify({
    data: {
      approved: { ...studio, artist: 'Música • BTS' },
      rejectedAudioIds: ['bcdefghijkl'], feedback: 'liked',
      offsets: {}, approvedLyrics: null,
    },
    pending: [],
  }));
  const prefs = await e.prefs.getSongPreferences(
    { ...track, artist: 'Música • BTS' }, { cloud: false });
  assert.equal(prefs.approved.videoId, studio.videoId);
  assert.equal(prefs.approved.artist, 'BTS');
  assert.equal(prefs.feedback, 'liked');
  assert.ok(prefs.rejectedAudioIds.includes('bcdefghijkl'));
  assert.ok(e.h.stored.has(legacyKey), 'legacy entry not deleted');
  assert.ok(e.h.stored.has(`@loma/music-preferences/v1/user-A/${cleanId}`),
    'clean copy persisted');
});

await test('preferences: Firestore legacy merged, legacy docs kept, tombstone wins', async () => {
  const e = environment();
  const track = song();
  const cleanId = e.prefs.recordingPreferenceId(track);
  const legacyId = e.prefs.legacyRecordingPreferenceIds(track)
    .find(id => decodeURIComponent(id).includes('musica bts'));
  e.database.set(`MusicKnowledge/${legacyId}`, {
    approved: { ...studio, artist: 'Música • BTS' },
    rejectedAudioIds: [], offsets: {}, approvedLyrics: null,
  });
  e.database.set(`users/user-A/MusicPreferences/${legacyId}`, { feedback: 'liked' });
  const prefs = await e.prefs.getSongPreferences(track);
  assert.equal(prefs.approved.videoId, studio.videoId);
  assert.equal(prefs.feedback, 'liked');
  assert.ok(e.database.has(`MusicKnowledge/${cleanId}`), 'clean doc written');
  assert.ok(e.database.has(`MusicKnowledge/${legacyId}`), 'legacy doc kept');
  assert.ok(e.database.has(`users/user-A/MusicPreferences/${legacyId}`));

  const cleared = environment();
  cleared.database.set(`MusicKnowledge/${cleanId}`, {
    approved: null, rejectedAudioIds: [], offsets: {}, approvedLyrics: null,
  });
  cleared.database.set(`MusicKnowledge/${legacyId}`, {
    approved: studio, rejectedAudioIds: [], offsets: {}, approvedLyrics: null,
  });
  const afterClear = await cleared.prefs.getSongPreferences(track);
  assert.equal(afterClear.approved, null, 'cleared knowledge is not resurrected');
});

await test('playlist store, offline registry and queue session clean on read', async () => {
  const h = harness({
    'firebase/firestore': {
      collection: (...p) => p.join('/'), doc: (...p) => p.join('/'),
      getDocs: async () => ({ forEach() {} }),
      writeBatch: () => ({ set() {}, delete() {}, commit: async () => {} }),
      deleteDoc: async () => {},
    },
    '../config/firebase': {
      getDb: () => ({}), getFirebaseAuth: () => ({ currentUser: null }),
    },
    './userService': { getUserId: async () => 'guest' },
    './lyricsService': { fetchLyricsForTrack: async () => ({ ok: false }) },
  });
  const store = h.load('src/services/playlistStore.js');
  const created = await store.createLocalPlaylist('guest', 'Teste');
  await store.addTrackToLocalPlaylist('guest', created.playlistId, contaminated());
  const { tracks } = await store.getLocalPlaylistTracks('guest', created.playlistId);
  assert.equal(tracks[0].artist, 'Stray Kids');
  // Simulate an old stored record read back.
  const recordKey = [...h.stored.keys()].find(k => k.includes('/playlist/'));
  const record = JSON.parse(h.stored.get(recordKey));
  record.tracks[0].artist = 'Música • Stray Kids • ODDINARY';
  h.stored.set(recordKey, JSON.stringify(record));
  const reread = await store.getLocalPlaylistTracks('guest', created.playlistId);
  assert.equal(reread.tracks[0].artist, 'Stray Kids');

  h.stored.set('@lomatunes_offline_v1', JSON.stringify({
    'vid:original123': {
      key: 'vid:original123', filePath: '/tmp/a.m4a',
      track: contaminated(), lyrics: null,
    },
  }));
  const offline = h.load('src/services/offlineService.js');
  const entry = await offline.getOfflineEntry(contaminated());
  assert.equal(entry.track.artist, 'Stray Kids');
  const withOffline = await offline.withOfflineData(contaminated());
  assert.equal(withOffline.artist, 'Stray Kids');

  const queue = h.load('src/services/playerQueueSession.js');
  queue.savePlayerQueueSession({
    profileId: 'principal', queue: [contaminated()], queueIndex: 0,
    seedTrack: contaminated(),
  });
  const restored = queue.restorePlayerQueueSession({
    profileId: 'principal', trackUri: contaminated().uri,
  });
  assert.equal(restored.queue[0].artist, 'Stray Kids');
  assert.equal(restored.seedTrack.artist, 'Stray Kids');
});

await test('prefetch ready state resolved under contamination is revalidated', async () => {
  const e = environment();
  let videoResolves = 0;
  e.h.mocks['./lyricsService'] = { prefetchLyricsForTrack: async () => {} };
  e.h.mocks['./audioSourceService'] = {
    resolveAudioSource: async (track) => ({ uri: track.uri, artist: 'Stray Kids', title: track.title }),
    resolveVideoSource: async (track) => {
      videoResolves++;
      return { uri: 'https://youtube.com/watch?v=abcdefghijk',
        artist: String(track.artist || '').replace(/^[^•]*•\s*/, ''),
        title: track.title };
    },
  };
  e.h.mocks['./mediaService'] = {
    getStreamUrl: async () => ({ success: true, url: 'https://media.test/v', obtainedAt: Date.now() }),
  };
  const prefetch = e.h.load('src/services/prefetchService.js');
  const current = { ...contaminated(), id: 'current1234', videoId: 'current1234', uri: 'https://youtube.com/watch?v=current1234' };
  prefetch.schedulePrefetch({ queue: [current, contaminated()], currentIndex: 0 });
  for (let i = 0; i < 20 && !prefetch.isPrefetched(contaminated(), 'video'); i++) await tick();
  assert.equal(prefetch.isPrefetched(contaminated(), 'video'), true);
  const before = videoResolves;
  // Same video, now with the clean artist: the ready state was
  // resolved under the clean identity, so it is reused as-is.
  const clean = contaminated({ artist: 'Stray Kids', channel: 'Stray Kids' });
  assert.ok(prefetch.getPrefetchedStream(clean, 'video'));
  assert.equal(videoResolves, before);
  // Same video id but a different artist/title identity (the shape a
  // contaminated-era resolution would have produced): the ready
  // state must be rejected and the clip re-resolved, never reused.
  const other = contaminated({ artist: 'BTS', title: 'Dynamite', channel: 'BTS' });
  assert.equal(prefetch.getPrefetchedStream(other, 'video'), null);
  prefetch.schedulePrefetch({ queue: [current, other], currentIndex: 0 });
  for (let i = 0; i < 20 && !prefetch.isPrefetched(other, 'video'); i++) await tick();
  assert.equal(prefetch.isPrefetched(other, 'video'), true);
  assert.ok(videoResolves > before, 'clip re-resolved under new identity');
  prefetch.clearAllPrefetchStates();
});

await test('clearing videoclipes also clears clip resolution and search', async () => {
  const source = fs.readFileSync(path.join(__dirname,
    '../src/services/cacheMaintenanceService.js'), 'utf8');
  assert.match(source, /clearAudioSourceCache\(\)/);
  assert.match(source, /clearSearchCache\(\)/);
  const data = fs.readFileSync(path.join(__dirname,
    '../src/services/dataManagementService.js'), 'utf8');
  assert.match(data, /clearAudioSourceCache\(\);\s*\n\s*clearSearchCache\(\);/);
});

console.log(`${count} artist-prefix groups passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
