/* Home must degrade gracefully without Firebase (missing EXPO_PUBLIC_*
 * variables / guest mode): no technical error, local data and the
 * recommendation profile preserved. Run: node tests/home-offline.test.cjs
 * (after npm ci --prefix tests). */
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

// Firebase SDK doubles. `getDocsImpl` is swapped per scenario; by default
// Firestore reads fail the way an offline client does.
function firebaseMocks(state) {
  const firestore = {
    collection: () => ({}), doc: () => ({}), query: () => ({}),
    where: () => ({}), orderBy: () => ({}), limit: () => ({}),
    increment: n => n, serverTimestamp: () => Date.now(),
    getFirestore: () => ({}), initializeFirestore: () => ({}),
    getDocFromServer: async () => ({ exists: () => false, data: () => ({}) }),
    getDoc: async () => ({ exists: () => false, data: () => ({}) }),
    setDoc: async () => {}, updateDoc: async () => {}, deleteDoc: async () => {},
    writeBatch: () => ({ set() {}, delete() {}, commit: async () => {} }),
    getDocs: (...args) => state.getDocsImpl(...args),
  };
  return {
    'firebase/app': { getApp: () => ({}), getApps: () => [], initializeApp: () => ({}) },
    'firebase/firestore': firestore,
    'firebase/auth': {
      getAuth: () => state.auth,
      initializeAuth: () => state.auth,
      getReactNativePersistence: () => ({}),
      signInAnonymously: async () => ({ user: state.auth.currentUser }),
      onAuthStateChanged: (auth, cb) => { cb(auth.currentUser); return () => {}; },
      createUserWithEmailAndPassword: async () => ({ user: state.auth.currentUser }),
      signInWithEmailAndPassword: async () => ({ user: state.auth.currentUser }),
      signOut: async () => {},
    },
  };
}

function offlineError() {
  const error = new Error('Failed to get document because the client is offline.');
  error.code = 'unavailable';
  return error;
}

function guestHarness() {
  const state = { auth: { currentUser: null }, getDocsImpl: async () => { throw offlineError(); } };
  // No EXPO_PUBLIC_* in the sandbox env: Firebase stays unconfigured.
  return harness(firebaseMocks(state));
}

function configuredHarness() {
  const state = {
    auth: { currentUser: { uid: 'user-1', email: 'user@test.dev', isAnonymous: false } },
    getDocsImpl: async () => { throw offlineError(); },
  };
  const h = harness(firebaseMocks(state));
  Object.assign(h.env, {
    EXPO_PUBLIC_FIREBASE_API_KEY: 'test-key',
    EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN: 'lomatunes-test.firebaseapp.com',
    EXPO_PUBLIC_FIREBASE_PROJECT_ID: 'lomatunes-test',
    EXPO_PUBLIC_FIREBASE_APP_ID: '1:123:web:test',
  });
  return { h, state };
}

(async () => {
  await test('missing Firebase variables: guest user, empty Home data, no technical error', async () => {
    const h = guestHarness();
    const firebase = h.load('src/config/firebase.js');
    assert.equal(firebase.isFirebaseConfigured(), false);
    const initialized = firebase.initializeFirebase();
    assert.equal(initialized.app, null);
    assert.equal(initialized.db, null);
    assert.equal(initialized.auth, null);
    assert.throws(() => firebase.getDb(), error => firebase.isFirebaseUnavailableError(error));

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
      assert.equal(result.offline, true);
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
      assert.equal(result.offline, true);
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

  await test('local playlists and recommendation profile survive without Firebase', async () => {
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

  await test('configured but offline: friendly error only when nothing local exists', async () => {
    const { h } = configuredHarness();
    const music = h.load('src/services/musicService.js');

    const empty = await music.getMostPlayed('user-1');
    assert.equal(empty.tracks.length, 0);
    assert.ok(empty.error);
    assert.ok(!/Firebase|offline|initializeFirebase/i.test(empty.error), empty.error);

    // Plays recorded during the outage become the local Home data.
    const track = song('defghijklmn', 'Spring Day', 'BTS');
    for (let i = 0; i < 3; i++) await music.reportPlay('user-1', track);
    const degraded = await music.getMostPlayed('user-1');
    assert.equal(degraded.error, undefined);
    assert.equal(degraded.offline, true);
    assert.equal(JSON.stringify(degraded.tracks.map(t => t.title)), JSON.stringify(['Spring Day']));
    const mix = await music.getMyMix('user-1');
    assert.equal(mix.error, undefined);
    assert.equal(mix.artists[0].artist, 'BTS');
  });

  await test('last cloud snapshot is preserved and served when Firebase goes away', async () => {
    const { h, state } = configuredHarness();
    const docs = [{
      id: 'abcdefghijk',
      data: () => ({
        title: 'Dynamite', artist: 'BTS', artworkUrl: 'https://img.test/a.jpg',
        uri: 'https://www.youtube.com/watch?v=abcdefghijk', count: 7,
        lastPlayed: { toMillis: () => 1700000000000 },
      }),
    }];
    state.getDocsImpl = async () => ({ docs, size: docs.length, forEach: fn => docs.forEach(fn) });
    const music = h.load('src/services/musicService.js');

    const cloud = await music.getMostPlayed('user-1');
    assert.equal(cloud.source, 'cloud');
    assert.equal(cloud.tracks[0].count, 7);
    const cloudMix = await music.getMyMix('user-1');
    assert.equal(cloudMix.source, 'cloud');
    assert.equal(cloudMix.artists[0].artist, 'BTS');

    state.getDocsImpl = async () => { throw offlineError(); };
    const degraded = await music.getMostPlayed('user-1');
    assert.equal(degraded.error, undefined);
    assert.equal(degraded.offline, true);
    assert.equal(JSON.stringify(degraded.tracks.map(t => [t.title, t.count])), JSON.stringify([['Dynamite', 7]]));
    const degradedMix = await music.getMyMix('user-1');
    assert.equal(degradedMix.error, undefined);
    assert.equal(degradedMix.artists[0].artist, 'BTS');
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
    const state = { auth: { currentUser: null }, getDocsImpl: async () => { throw offlineError(); } };
    const h = harness({
      ...firebaseMocks(state),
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
    assert.ok(!texts.some(t => /Firebase|initializeFirebase/i.test(t)), texts.join(' | '));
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
    const state = { auth: { currentUser: null }, getDocsImpl: async () => { throw offlineError(); } };
    const h = harness({
      ...firebaseMocks(state),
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
    await act(async () => { focusListener(); });
    assert.equal(homeCalls, 2, 'empty shelf retries on focus');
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

  await test('Home never renders the raw technical error message', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'screens', 'Home.js'), 'utf8');
    assert.ok(!source.includes('setError(err.message)'));
    assert.ok(!source.includes('throw new Error(mostPlayedResult.error'));
  });

  console.log(`${count} home-offline groups passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
