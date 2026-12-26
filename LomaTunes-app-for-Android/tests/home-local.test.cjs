/* Home is local-only: no account, no remote service, local data and
 * the recommendation profile preserved. Snapshots an older build
 * keyed by a per-account id consolidate into the local id.
 * Run: node tests/home-local.test.cjs (after npm ci --prefix tests). */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { harness } = require('./regression.cjs');

const deps = process.env.LOMA_TEST_DEPS || path.join(__dirname, 'node_modules');
const React = require(path.join(deps, 'react'));
const renderer = require(path.join(deps, 'react-test-renderer'));
const { act } = renderer;

let count = 0;
async function test(name, fn) { await fn(); count++; console.log(`PASS ${name}`); }

const song = (id, title, artist, extra = {}) => ({
  id, videoId: id, uri: `https://www.youtube.com/watch?v=${id}`,
  title, artist, channel: `${artist} - Topic`, artworkUrl: `https://img.test/${id}.jpg`,
  resultType: 'song', duration: '03:00', ...extra,
});

function guestHarness(extraMocks = {}) {
  return harness(extraMocks);
}

(async () => {
  await test('no account: local user, empty Home data, no technical error', async () => {
    const h = guestHarness();
    const user = await h.load('src/services/userService.js').getCurrentUser();
    assert.equal(user.isAnonymous, true);
    assert.ok(user.uid.startsWith('usr_'));

    const music = h.load('src/services/musicService.js');
    for (const result of [
      await music.getMostPlayed(user.uid),
      await music.getMyMix(user.uid),
      await music.getHistory(user.uid),
    ]) {
      assert.equal(result.error, undefined);
      assert.equal(result.source, 'local');
      assert.equal(result.count, 0);
    }
  });

  await test('guest plays are counted locally and reach Most Played / Meu Mix / history', async () => {
    const h = guestHarness();
    const user = await h.load('src/services/userService.js').getCurrentUser();
    const music = h.load('src/services/musicService.js');
    const track = song('abcdefghijk', 'Dynamite', 'BTS');
    for (let i = 0; i < 3; i++) {
      const result = await music.reportPlay(user.uid, track);
      assert.equal(result.success, true);
      assert.equal(result.source, 'local');
    }
    await music.reportPlay(user.uid, song('bcdefghijkl', 'Butter', 'BTS'));

    const mostPlayed = await music.getMostPlayed(user.uid);
    assert.equal(mostPlayed.error, undefined);
    assert.equal(JSON.stringify(mostPlayed.tracks.map(t => [t.title, t.count])), JSON.stringify([['Dynamite', 3]]));

    const mix = await music.getMyMix(user.uid);
    assert.equal(mix.error, undefined);
    assert.equal(mix.artists[0].artist, 'BTS');
    assert.equal(mix.artists[0].artworkUrl, 'https://img.test/abcdefghijk.jpg');

    const history = await music.getHistory(user.uid);
    assert.equal(history.count, 4);
    assert.equal(history.history[0].title, 'Butter');
  });

  await test('local playlists and recommendation profile work with no account', async () => {
    const h = guestHarness();
    const user = await h.load('src/services/userService.js').getCurrentUser();
    const music = h.load('src/services/musicService.js');
    const profile = h.load('src/services/recommendationProfileService.js');
    const track = song('cdefghijklm', 'Permission to Dance', 'BTS');

    const created = await music.createPlaylist(user.uid, 'Favoritas');
    assert.equal(created.success, true);
    const added = await music.addToPlaylist(user.uid, created.playlistId, track);
    assert.equal(added.success, true);
    await profile.recordRecommendationSignal({ type: 'favorite', track });

    const mostPlayed = await music.getMostPlayed(user.uid);
    assert.equal(mostPlayed.error, undefined);
    assert.ok(mostPlayed.tracks.some(t => t.title === 'Permission to Dance'));

    const mix = await music.getMyMix(user.uid);
    assert.equal(mix.error, undefined);
    assert.ok(mix.artists.some(a => a.artist === 'BTS' && a.artworkUrl));

    // The profile itself is untouched by the degraded reads.
    const learned = await profile.getRecommendationProfile();
    assert.ok(learned.artists.bts.score > 0);
  });

  await test('older per-account Home snapshot consolidates into the local id', async () => {
    const h = guestHarness();
    const user = await h.load('src/services/userService.js').getCurrentUser();
    const music = h.load('src/services/musicService.js');
    const track = song('abcdefghijk', 'Dynamite', 'BTS');
    h.stored.set('@loma/home-cache/v1/most-played/former-account', JSON.stringify([
      { ...track, count: 7, lastPlayed: 1700000000000 },
    ]));
    h.stored.set('@loma/home-cache/v1/history/former-account', JSON.stringify([
      { ...track, count: 1, playedAt: 1700000000000 },
    ]));
    h.stored.set('@loma/home-cache/v1/my-mix/former-account', JSON.stringify([
      { artist: 'BTS', trackCount: 1, totalPlays: 7, artworkUrl: track.artworkUrl },
    ]));
    const mostPlayed = await music.getMostPlayed(user.uid);
    assert.equal(mostPlayed.source, 'local');
    assert.equal(JSON.stringify(mostPlayed.tracks.map(t => [t.title, t.count])),
      JSON.stringify([['Dynamite', 7]]));
    assert.equal((await music.getHistory(user.uid)).count, 1);
    assert.equal((await music.getMyMix(user.uid)).artists[0].artist, 'BTS');
    assert.ok(![...h.stored.keys()].some(key => key.includes('former-account')),
      'emptied older snapshot keys are removed after consolidation');
    // An extra profile's snapshot must never be absorbed into the
    // default profile (which has no key suffix) or deleted.
    const h3 = guestHarness();
    const user3 = await h3.load('src/services/userService.js').getCurrentUser();
    const music3 = h3.load('src/services/musicService.js');
    const otherKey = '@loma/home-cache/v1/most-played/former-account::profile:extra1';
    h3.stored.set(otherKey, JSON.stringify([{ ...track, count: 99 }]));
    const isolated = await music3.getMostPlayed(user3.uid);
    assert.equal(isolated.count, 0, 'extra profile plays stay out of the default profile');
    assert.ok(h3.stored.has(otherKey), 'extra profile snapshot key untouched');
    // A stored id from an older build is kept, not rotated.
    const h2 = guestHarness();
    h2.stored.set('@loma_user_id', 'former-account');
    const kept = await h2.load('src/services/userService.js').getCurrentUser();
    assert.equal(kept.uid, 'former-account');
    assert.equal(kept.isAnonymous, true);
  });

  await test('mounted Home in guest mode shows local content and no technical error', async () => {
    const rn = {
      View: 'View', Text: 'Text', ScrollView: 'ScrollView', FlatList: 'FlatList',
      TouchableOpacity: 'TouchableOpacity', RefreshControl: 'RefreshControl',
      ActivityIndicator: 'ActivityIndicator',
      StyleSheet: { create: x => x },
      useWindowDimensions: () => ({ width: 1000 }),
      Platform: { OS: 'android', isTV: false },
      NativeModules: {},
      BackHandler: { addEventListener: () => ({ remove() {} }) },
      AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    };
    const h = harness({
      'react-native': rn,
      '../components/MusicCard': ({ track }) => React.createElement('MusicCard', { title: track.title }),
      '../components/TrackArtwork': () => React.createElement('Artwork'),
      '../components/Focusable': ({ children }) => React.createElement('Focusable', null, children),
    });
    const user = await h.load('src/services/userService.js').getCurrentUser();
    const music = h.load('src/services/musicService.js');
    const track = song('abcdefghijk', 'Dynamite', 'BTS');
    for (let i = 0; i < 3; i++) await music.reportPlay(user.uid, track);

    const Home = h.load('src/screens/Home.js').default;
    let tree;
    await act(async () => {
      tree = renderer.create(React.createElement(Home, { navigation: { navigate() {} } }));
    });
    const texts = tree.root.findAllByType('Text')
      .flatMap(node => [node.props.children].flat().filter(c => typeof c === 'string'));
    assert.ok(!texts.some(t => /initializeFirebase/i.test(t)), texts.join(' | '));
    const lists = tree.root.findAllByType('FlatList');
    assert.ok(lists.some(list => (list.props.data || []).some(item => item.title === 'Dynamite')));
    assert.ok(lists.some(list => (list.props.data || []).some(item => item.artist === 'BTS')));
    await act(async () => tree.unmount());
  });

  await test('mounted Home: focus reuses a fresh shelf, empty retries, account/pull force', async () => {
    const rn = {
      View: 'View', Text: 'Text', ScrollView: 'ScrollView', FlatList: 'FlatList',
      TouchableOpacity: 'TouchableOpacity', RefreshControl: 'RefreshControl',
      ActivityIndicator: 'ActivityIndicator',
      StyleSheet: { create: x => x },
      useWindowDimensions: () => ({ width: 1000 }),
      Platform: { OS: 'android', isTV: false },
      NativeModules: {},
      BackHandler: { addEventListener: () => ({ remove() {} }) },
      AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    };
    const h = harness({
      'react-native': rn,
      '../components/MusicCard': ({ track }) => React.createElement('MusicCard', { title: track.title }),
      '../components/TrackArtwork': () => React.createElement('Artwork'),
      '../components/Focusable': ({ children }) => React.createElement('Focusable', null, children),
    });
    let homeCalls = 0;
    let shelf = [];
    h.bridge.youtubeAuthStatus = async () => ({ signedIn: false, oauth: { signedIn: false }, web: { signedIn: false } });
    h.bridge.youtubeHome = async () => {
      homeCalls++;
      return { tracks: shelf, diagnostics: { source: 'anonymous-music' } };
    };
    h.bridge.youtubeRadio = async () => ({ tracks: [] });
    let focusListener = null;
    const navigation = {
      navigate() {},
      addListener: (event, cb) => { if (event === 'focus') focusListener = cb; return () => {}; },
    };
    const Home = h.load('src/screens/Home.js').default;
    let tree;
    // Mount with an empty shelf: it must NOT be cached.
    await act(async () => { tree = renderer.create(React.createElement(Home, { navigation })); });
    assert.equal(homeCalls, 1);
    shelf = [song('abcdefghijk', 'Dynamite', 'BTS')];
    // Empty result backs off (homeRecsPolicy): an immediate focus
    // toggle does not hammer a dead connection...
    await act(async () => { focusListener(); });
    assert.equal(homeCalls, 1, 'empty shelf respects the retry backoff');
    // ...but after the backoff window focus retries and recovers.
    const realNow0 = Date.now;
    Date.now = () => realNow0() + 31 * 1000;
    try {
      await act(async () => { focusListener(); });
    } finally {
      Date.now = realNow0;
    }
    assert.equal(homeCalls, 2, 'empty shelf retries on focus after backoff');
    // Fresh non-empty shelf: focus toggles do not refetch.
    await act(async () => { focusListener(); focusListener(); focusListener(); });
    assert.equal(homeCalls, 2, 'fresh shelf reused across focus toggles');
    // Pull-to-refresh forces.
    const scroll = tree.root.findByType('ScrollView');
    await act(async () => { scroll.props.refreshControl.props.onRefresh(); });
    assert.equal(homeCalls, 3, 'pull-to-refresh forces a reload');
    // Account change forces even inside the TTL.
    const account = h.load('src/services/youtubeAccountService.js');
    await act(async () => { account.notifyYouTubeAccountChanged({ signedIn: false }); });
    assert.equal(homeCalls, 4, 'account change forces a reload');
    // Past the TTL, focus reloads again.
    const realNow = Date.now;
    Date.now = () => realNow() + 6 * 60 * 1000;
    try {
      await act(async () => { focusListener(); });
    } finally {
      Date.now = realNow;
    }
    assert.equal(homeCalls, 5, 'expired shelf reloads on focus');
    await act(async () => tree.unmount());
  });

  await test('mounted Home: account fails, anonymous shelves render as honest starter (old profile)', async () => {
    const rn = {
      View: 'View', Text: 'Text', ScrollView: 'ScrollView', FlatList: 'FlatList',
      TouchableOpacity: 'TouchableOpacity', RefreshControl: 'RefreshControl',
      ActivityIndicator: 'ActivityIndicator',
      StyleSheet: { create: x => x },
      useWindowDimensions: () => ({ width: 1000 }),
      Platform: { OS: 'android', isTV: false },
      NativeModules: {},
      BackHandler: { addEventListener: () => ({ remove() {} }) },
      AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
    };
    const h = harness({
      'react-native': rn,
      '../components/MusicCard': ({ track }) => React.createElement('MusicCard', { title: track.title }),
      '../components/TrackArtwork': () => React.createElement('Artwork'),
      '../components/Focusable': ({ children }) => React.createElement('Focusable', null, children),
    });
    // Old profile: local taste exists and its radio could answer,
    // but the anonymous YouTube Music shelves from the failed
    // account browse are preferred over the local radio.
    const user = await h.load('src/services/userService.js').getCurrentUser();
    const music = h.load('src/services/musicService.js');
    await music.reportPlay(user.uid, song('abcdefghijk', 'Dynamite', 'BTS'));
    let homeCalls = 0;
    const radioSeeds = [];
    h.bridge.youtubeAuthStatus = async () => ({
      signedIn: true, oauth: { signedIn: false },
      web: { signedIn: true, state: 'connected' },
    });
    // Account home answered with the anonymous fallback: no flat
    // tracks, but real shelves (playlist cards first page).
    h.bridge.youtubeHome = async () => {
      homeCalls++;
      return {
        tracks: [],
        shelves: [{ title: 'Playlists para você', items: [
          { kind: 'playlist', id: 'PLaaaaaaaaaaaa', playlistId: 'PLaaaaaaaaaaaa', title: 'Mix A' },
        ] }],
        diagnostics: {
          source: 'anonymous-music', shelf: 'shelves', shelfCount: 1, shelfSongCount: 0,
          attempts: [
            { source: 'web-music', state: 'failed', code: 'home-failed' },
            { source: 'anonymous-music', state: 'ok', shelfCount: 1 },
          ],
        },
      };
    };
    h.bridge.youtubeRadio = async (videoId) => {
      radioSeeds.push(videoId);
      return { tracks: [song('bcdefghijkl', 'Butter', 'BTS')] };
    };
    const Home = h.load('src/screens/Home.js').default;
    let tree;
    await act(async () => {
      tree = renderer.create(React.createElement(Home, { navigation: { navigate() {} } }));
    });
    assert.deepEqual(radioSeeds, [], 'YTM shelves preferred over local radio');
    assert.equal(homeCalls, 1, 'starter reuses the first youtubeHome');
    const texts = tree.root.findAllByType('Text')
      .flatMap(node => [node.props.children].flat().filter(c => typeof c === 'string'));
    assert.ok(texts.includes('Playlists para você'), texts.join(' | '));
    assert.ok(texts.includes('Para começar'),
      `honest starter label above the shelves: ${texts.join(' | ')}`);
    assert.ok(!texts.includes('Recomendado para você'),
      'anonymous shelves never labelled personal/account');
    assert.ok(texts.some(t => t.includes('Músicas populares do YouTube Music')),
      'starter subtitle present');
    assert.ok(texts.includes('Não consegui carregar as recomendações da sua conta agora.'),
      'account failure notice present');
    assert.ok(!texts.some(t => t.includes('Não consegui carregar músicas agora')),
      'shelves present: no empty failure notice');
    const logs = h.load('src/services/diagnosticsService.js')
      .getLogs({ category: 'INNERTUBE' });
    const homeLog = logs.find(e => e.message.includes('recomendações carregadas'));
    assert.ok(homeLog, 'home load logged');
    assert.equal(homeLog.detail.source, 'anonymous-music');
    assert.equal(JSON.stringify(homeLog.detail.attempts.map(a => a.source)),
      JSON.stringify(['web-music', 'anonymous-music']),
      'account attempts logged');
    await act(async () => tree.unmount());
  });

  await test('mounted Home: OAuth-only does not preempt starter; account shelves keep account label', async () => {
    const run = async (authStatus, homeResult) => {
      const rn = {
        View: 'View', Text: 'Text', ScrollView: 'ScrollView', FlatList: 'FlatList',
        TouchableOpacity: 'TouchableOpacity', RefreshControl: 'RefreshControl',
        ActivityIndicator: 'ActivityIndicator',
        StyleSheet: { create: x => x },
        useWindowDimensions: () => ({ width: 1000 }),
        Platform: { OS: 'android', isTV: false },
        NativeModules: {},
        BackHandler: { addEventListener: () => ({ remove() {} }) },
        AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
      };
      const h = harness({
        'react-native': rn,
        '../components/MusicCard': ({ track }) => React.createElement('MusicCard', { title: track.title }),
        '../components/TrackArtwork': () => React.createElement('Artwork'),
        '../components/Focusable': ({ children }) => React.createElement('Focusable', null, children),
      });
      const user = await h.load('src/services/userService.js').getCurrentUser();
      await h.load('src/services/musicService.js')
        .reportPlay(user.uid, song('abcdefghijk', 'Dynamite', 'BTS'));
      let radioCalls = 0;
      h.bridge.youtubeAuthStatus = async () => authStatus;
      h.bridge.youtubeHome = async () => homeResult;
      h.bridge.youtubeRadio = async () => {
        radioCalls++;
        return { tracks: [song('bcdefghijkl', 'Butter', 'BTS')] };
      };
      const Home = h.load('src/screens/Home.js').default;
      let tree;
      await act(async () => {
        tree = renderer.create(React.createElement(Home, { navigation: { navigate() {} } }));
      });
      const texts = tree.root.findAllByType('Text')
        .flatMap(node => [node.props.children].flat().filter(c => typeof c === 'string'));
      await act(async () => tree.unmount());
      return { texts, radioCalls };
    };
    const shelves = [{ title: 'Em alta', items: [
      { kind: 'playlist', id: 'PLaaaaaaaaaaaa', playlistId: 'PLaaaaaaaaaaaa', title: 'Mix A' },
    ] }];
    // OAuth-only: no web session was promised, so anonymous
    // shelves show as starter with NO account-failure notice and
    // the local radio does not preempt them.
    const oauth = await run(
      { signedIn: true, oauth: { signedIn: true }, web: { signedIn: false } },
      { tracks: [], shelves, diagnostics: { source: 'anonymous-music', attempts: [
        { source: 'oauth-tv', state: 'empty' },
        { source: 'anonymous-music', state: 'ok', shelfCount: 1 },
      ] } });
    assert.equal(oauth.radioCalls, 0);
    assert.ok(oauth.texts.includes('Para começar'), oauth.texts.join(' | '));
    assert.ok(oauth.texts.includes('Em alta'));
    assert.ok(!oauth.texts.some(t => t.includes('Não consegui carregar as recomendações da sua conta')),
      'OAuth-only: no account-failure notice');
    assert.ok(!oauth.texts.some(t => t.includes('Da sua conta')),
      'anonymous shelves never labelled as the account');
    // Real account shelves: account subtitle, no starter header.
    const account = await run(
      { signedIn: true, oauth: { signedIn: false }, web: { signedIn: true, state: 'connected' } },
      { tracks: [], shelves: [{ title: 'Ouvir de novo', items: [
        song('abcdefghijk', 'Dynamite', 'BTS'),
      ] }], diagnostics: { source: 'web-music', attempts: [
        { source: 'web-music', state: 'ok', shelfCount: 1 },
      ] } });
    assert.ok(account.texts.includes('Ouvir de novo'), account.texts.join(' | '));
    assert.ok(account.texts.some(t => t.includes('Da sua conta do YouTube Music')),
      'account label kept for account shelves');
    assert.ok(!account.texts.includes('Para começar'),
      'no starter header over account shelves');
  });

  await test('mounted Home: empty first browse retries once for the starter', async () => {
    // Reusing the first browse must not turn a transient empty
    // answer into the starter shelf: empty (no tracks, no
    // shelves) browses once more; still empty stops there.
    const run = async (answers) => {
      const rn = {
        View: 'View', Text: 'Text', ScrollView: 'ScrollView', FlatList: 'FlatList',
        TouchableOpacity: 'TouchableOpacity', RefreshControl: 'RefreshControl',
        ActivityIndicator: 'ActivityIndicator',
        StyleSheet: { create: x => x },
        useWindowDimensions: () => ({ width: 1000 }),
        Platform: { OS: 'android', isTV: false },
        NativeModules: {},
        BackHandler: { addEventListener: () => ({ remove() {} }) },
        AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
      };
      const h = harness({
        'react-native': rn,
        '../components/MusicCard': ({ track }) => React.createElement('MusicCard', { title: track.title }),
        '../components/TrackArtwork': () => React.createElement('Artwork'),
        '../components/Focusable': ({ children }) => React.createElement('Focusable', null, children),
      });
      let homeCalls = 0;
      h.bridge.youtubeAuthStatus = async () => ({
        signedIn: true, oauth: { signedIn: false },
        web: { signedIn: true, state: 'connected' },
      });
      h.bridge.youtubeHome = async () => answers[Math.min(homeCalls++, answers.length - 1)];
      h.bridge.youtubeRadio = async () => ({ tracks: [] });
      const Home = h.load('src/screens/Home.js').default;
      let tree;
      await act(async () => {
        tree = renderer.create(React.createElement(Home, { navigation: { navigate() {} } }));
      });
      const texts = tree.root.findAllByType('Text')
        .flatMap(node => [node.props.children].flat().filter(c => typeof c === 'string'));
      await act(async () => tree.unmount());
      return { homeCalls, texts };
    };
    const empty = {
      tracks: [], shelves: [],
      diagnostics: { source: 'anonymous-music', shelf: 'document-order', shelfCount: 0, shelfSongCount: 0 },
    };
    const recovered = {
      tracks: [],
      shelves: [{ title: 'Playlists para você', items: [
        { kind: 'playlist', id: 'PLaaaaaaaaaaaa', playlistId: 'PLaaaaaaaaaaaa', title: 'Mix A' },
      ] }],
      diagnostics: { source: 'anonymous-music', shelf: 'shelves', shelfCount: 1, shelfSongCount: 0 },
    };
    const first = await run([empty, recovered]);
    assert.equal(first.homeCalls, 2, 'empty first browse retries exactly once');
    assert.ok(first.texts.includes('Playlists para você'), first.texts.join(' | '));
    const stillEmpty = await run([empty, empty, recovered]);
    assert.equal(stillEmpty.homeCalls, 2, 'retry is once, never a loop');
  });

  await test('Home never renders the raw technical error message', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'screens', 'Home.js'), 'utf8');
    assert.ok(!source.includes('setError(err.message)'));
    assert.ok(!source.includes('throw new Error(mostPlayedResult.error'));
  });

  console.log(`${count} home-local groups passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
