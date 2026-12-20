const assert = require('node:assert/strict');
const { harness } = require('./regression.cjs');
const song = (id, title, artist, extra = {}) => ({
  id, videoId: id, uri: `https://youtube.com/watch?v=${id}`,
  title, artist, channel: `${artist} - Topic`, resultType: 'song',
  videoType: 'MUSIC_VIDEO_TYPE_ATV', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
  duration: '03:00', ...extra,
});
let count = 0;
async function test(name, fn) { await fn(); count++; console.log(`PASS ${name}`); }

(async () => {
  await test('profile learns from plays, completion, repeats, skips, search, favourites and playlists with decay', async () => {
    const h = harness();
    const profile = h.load('src/services/recommendationProfileService.js');
    const track = song('abcdefghijk', 'Dynamite', 'BTS', { genre: 'k-pop' });
    await profile.recordRecommendationSignal({ type: 'play', track });
    await profile.recordRecommendationSignal({ type: 'complete', track });
    await profile.recordRecommendationSignal({ type: 'repeat', track });
    await profile.recordRecommendationSignal({ type: 'favorite', track });
    await profile.recordRecommendationSignal({ type: 'playlist', track });
    await profile.recordRecommendationSignal({ type: 'search', query: 'BTS' });
    await profile.recordRecommendationSignal({ type: 'skip', track: song('bcdefghijkl', 'Other', 'Skipped Artist') });
    const learned = await profile.getRecommendationProfile();
    assert.ok(learned.artists.bts.score > 10);
    assert.ok(learned.genres['k pop'].score > 5);
    assert.ok(learned.searches.bts.score > 0);
    assert.ok(learned.artists['skipped artist'].score < 0);
    assert.equal(learned.recentSongs[0].key, 'bts::dynamite');
    const decayed = profile.normalizeRecommendationProfile(learned, Date.now() + 90 * 24 * 3600 * 1000);
    assert.ok(Math.abs(decayed.artists.bts.score - learned.artists.bts.score / 2) < 0.2);
    assert.ok([...h.stored.keys()].some(key => key.includes('recommendation-profile')));
  });

  await test('versions of one recording share identity across audio, clip, lyric, remix and live', async () => {
    const h = harness({ './musicService': { getMostPlayed: async () => ({ tracks: [] }), getHistory: async () => ({ history: [] }), getPlaylists: async () => ({ playlists: [] }), getPlaylistTracks: async () => ({ tracks: [] }) } });
    const rec = h.load('src/services/recommendationService.js');
    const keys = [
      song('abcdefghijk', 'Dynamite (Official Audio)', 'BTS'),
      song('bcdefghijkl', 'Dynamite (Official Music Video)', 'BTS'),
      song('cdefghijklm', 'Dynamite (Lyric Video)', 'BTS'),
      song('defghijklmn', 'Dynamite (Remix)', 'BTS'),
      song('efghijklmno', 'Dynamite (Live)', 'BTS'),
    ].map(rec.musicIdentityKey);
    assert.equal(new Set(keys).size, 1);
    const queue = rec.appendUniqueToQueue([song('abcdefghijk', 'Dynamite', 'BTS')], [
      song('bcdefghijkl', 'Dynamite (Official Music Video)', 'BTS'),
      song('cdefghijklm', 'Butter', 'BTS'),
    ]);
    assert.equal(queue.map(track => track.title).join(','), 'Dynamite,Butter');
  });

  await test('ranking balances preference, seed similarity, relevance, discovery and artist diversity', async () => {
    const h = harness({ './musicService': { getMostPlayed: async () => ({ tracks: [] }), getHistory: async () => ({ history: [] }), getPlaylists: async () => ({ playlists: [] }), getPlaylistTracks: async () => ({ tracks: [] }) } });
    const rec = h.load('src/services/recommendationService.js');
    const profile = {
      artists: { bts: { score: 20 }, 'skipped artist': { score: -12 } },
      genres: { 'k pop': { score: 8 } },
      tracks: {},
      recentSongs: [],
    };
    const candidates = [
      song('aaaaaaaaaaa', 'One', 'BTS', { genre: 'k-pop' }),
      song('bbbbbbbbbbb', 'Two', 'BTS', { genre: 'k-pop' }),
      song('ccccccccccc', 'Three', 'BTS', { genre: 'k-pop' }),
      song('ddddddddddd', 'Four', 'BTS', { genre: 'k-pop' }),
      song('eeeeeeeeeee', 'Discovery', 'New Artist', { genre: 'k-pop' }),
      song('fffffffffff', 'Related', 'Other Favourite', { genre: 'k-pop' }),
      song('ggggggggggg', 'Nope', 'Skipped Artist', { genre: 'k-pop' }),
    ];
    const ranked = rec.rankRecommendationCandidates(candidates, {
      profile, seedTrack: song('seedseed123', 'Seed', 'BTS', { genre: 'k-pop' }), limit: 5,
    });
    assert.equal(ranked.length, 5);
    assert.ok(ranked.filter(track => track.artist === 'BTS').length <= 3);
    assert.ok(ranked.some(track => track.artist === 'New Artist'));
    assert.ok(!ranked.some(track => track.artist === 'Skipped Artist'));
  });

  await test('automatic queue ranks a diversified pool and never repeats a version', async () => {
    const h = harness({
      './musicService': {
        getMostPlayed: async () => ({ tracks: [] }),
        getHistory: async () => ({ history: [] }),
        getPlaylists: async () => ({ playlists: [{ id: 'p1' }] }),
        getPlaylistTracks: async () => ({ tracks: [song('ppppppppppp', 'Playlist Song', 'Playlist Artist', { genre: 'k-pop' })] }),
      },
    });
    const profile = h.load('src/services/recommendationProfileService.js');
    await profile.recordRecommendationSignals([
      { type: 'favorite', track: song('zzzzzzzzzzz', 'Fav', 'Favourite Artist', { genre: 'k-pop' }) },
      { type: 'favorite', track: song('yyyyyyyyyyy', 'Fav 2', 'Favourite Artist', { genre: 'k-pop' }) },
    ]);
    h.remote(async url => {
      const query = decodeURIComponent(url);
      if (query.includes('Favourite')) return { tracks: [song('fffffffffff', 'Favourite Song', 'Favourite Artist', { genre: 'k-pop' })] };
      if (query.includes('k pop')) return { tracks: [song('nnnnnnnnnnn', 'New Discovery', 'New Artist', { genre: 'k-pop' })] };
      return { tracks: [
        song('seedseed123', 'Seed', 'BTS', { genre: 'k-pop' }),
        song('aaaaaaaaaaa', 'Seed (Official Music Video)', 'BTS', { genre: 'k-pop' }),
        song('bbbbbbbbbbb', 'Butter', 'BTS', { genre: 'k-pop' }),
        song('ccccccccccc', 'Permission', 'BTS', { genre: 'k-pop' }),
        song('ddddddddddd', 'Mic Drop', 'BTS', { genre: 'k-pop' }),
        song('eeeeeeeeeee', 'Idol', 'BTS', { genre: 'k-pop' }),
      ] };
    });
    const rec = h.load('src/services/recommendationService.js');
    // Local algorithm preserved behind the flag: explicitly on here.
    const result = await rec.buildAutomaticQueue(
      song('seedseed123', 'Seed', 'BTS', { genre: 'k-pop' }),
      { maxResults: 6, localQueueEnabled: true }
    );
    assert.equal(result.tracks.length, 6);
    assert.ok(!result.tracks.some(track => track.title.includes('Official Music Video')));
    assert.ok(result.tracks.some(track => track.artist === 'Favourite Artist'));
    assert.ok(result.tracks.some(track => track.artist === 'Playlist Artist'));
    assert.ok(result.tracks.some(track => track.artist === 'New Artist'));
  });

  await test('playlist songs and artist top songs lead the ranking', async () => {
    const h = harness({ './musicService': { getMostPlayed: async () => ({ tracks: [] }), getHistory: async () => ({ history: [] }), getPlaylists: async () => ({ playlists: [] }), getPlaylistTracks: async () => ({ tracks: [] }) } });
    const rec = h.load('src/services/recommendationService.js');
    const candidates = [
      song('aaaaaaaaaaa', 'Obscure', 'BTS', { __recSource: 'artist-top', __recRank: 14 }),
      song('bbbbbbbbbbb', 'Famous', 'BTS', { __recSource: 'artist-top', __recRank: 0 }),
      song('ccccccccccc', 'In My Playlist', 'Other Artist', { __recSource: 'playlist', __recRank: 3 }),
      song('ddddddddddd', 'Genre Discovery', 'New Artist', { genre: 'k-pop' }),
    ];
    const ranked = rec.rankRecommendationCandidates(candidates, {
      profile: { artists: {}, genres: {}, tracks: {}, recentSongs: [] },
      seedTrack: song('seedseed123', 'Seed', 'BTS', { genre: 'k-pop' }),
      limit: 4,
    });
    // Both primary sources lead, ahead of obscure/discovery candidates.
    assert.equal(ranked.slice(0, 2).map(t => t.title).sort().join(','), 'Famous,In My Playlist');
    assert.ok(ranked.findIndex(t => t.title === 'Obscure') > ranked.findIndex(t => t.title === 'Famous'));
    // Internal source tags never leak into the queue tracks.
    assert.ok(ranked.every(t => !('__recSource' in t) && !('__recRank' in t)));
  });

  await test('local queue disabled by default: only account queue, never local or generic radio', async () => {
    const seed = song('seedseed123', 'Seed', 'BTS');
    const accountTracks = [
      song('aaaaaaaaaaa', 'Account One', 'BTS'),
      song('bbbbbbbbbbb', 'Account Two', 'Other'),
    ];
    const bridgeFor = (source, tracks, accountState = '') => ({
      '../native/YtDlpBridge': {
        isAvailable: () => true,
        logStreamEvent() {},
        search: async () => ({ success: true, tracks: [] }),
        youtubeRadio: async () => ({
          success: true, tracks, count: tracks.length,
          diagnostics: { source, state: 'ok', accountState,
            exhausted: true, attempts: [{ source, state: 'ok',
              endpoint: 'next', playlistKind: 'RDAMVM',
              paramsKind: 'atv-watch', authProof: 'sapisid' }] },
        }),
      },
      './musicService': { getMostPlayed: async () => ({ tracks: [] }),
        getHistory: async () => ({ history: [] }),
        getPlaylists: async () => ({ playlists: [] }),
        getPlaylistTracks: async () => ({ tracks: [] }) },
    });

    // Flag default is off.
    let h = harness(bridgeFor('web-account', accountTracks));
    let rec = h.load('src/services/recommendationService.js');
    assert.equal(rec.LOCAL_QUEUE_ENABLED, false);
    // Short account page stays short: no local completion/rerank.
    let result = await rec.buildAutomaticQueue(seed, { maxResults: 6 });
    assert.equal(result.tracks.map(t => t.videoId).join(','),
      'aaaaaaaaaaa,bbbbbbbbbbb');
    assert.equal(result.gridSource, 'account');
    assert.equal(result.localQueue, 'disabled');
    // Extension is account-only too.
    result = await rec.extendAutomaticQueue(seed, {
      existingTracks: [seed], maxResults: 6,
      currentTrack: accountTracks[0], queueSource: 'web-account',
    });
    assert.equal(result.tracks.map(t => t.videoId).join(','),
      'aaaaaaaaaaa,bbbbbbbbbbb');

    // Generic anonymous radio is discarded, honestly labelled.
    h = harness(bridgeFor('anonymous-radio', accountTracks, 'expired'));
    rec = h.load('src/services/recommendationService.js');
    result = await rec.buildAutomaticQueue(seed, { maxResults: 6 });
    assert.equal(result.tracks.length, 0);
    assert.equal(result.gridSource, 'fallback');
    assert.equal(result.radioAccountState, 'expired');
    result = await rec.extendAutomaticQueue(seed, {
      existingTracks: [seed], maxResults: 6, currentTrack: seed,
      queueSource: 'web-account', allowFallback: true,
    });
    assert.equal(result.tracks.length, 0);

    // Session sent but recognition unproven: discarded like
    // generic radio, labelled unproven -- never as the account.
    h = harness(bridgeFor('web-unproven', accountTracks, 'unproven'));
    rec = h.load('src/services/recommendationService.js');
    result = await rec.buildAutomaticQueue(seed, { maxResults: 6 });
    assert.equal(result.tracks.length, 0);
    assert.equal(result.gridSource, 'unproven');
    assert.equal(result.radioSource, 'web-unproven');
    assert.equal(result.radioAccountState, 'unproven');

    // No session at all: empty, not local.
    h = harness(bridgeFor('none', []));
    rec = h.load('src/services/recommendationService.js');
    result = await rec.buildAutomaticQueue(seed, { maxResults: 6 });
    assert.equal(result.tracks.length, 0);
    assert.equal(result.localQueue, 'disabled');
  });

  console.log(`${count} recommendation groups passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
