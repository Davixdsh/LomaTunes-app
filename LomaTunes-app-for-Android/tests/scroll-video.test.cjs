/* Offline integration contracts for native scrolling, the Profile menu and
 * video extraction fallbacks. Native decoding still requires Android QA. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { harness } = require('./regression.cjs');
const { environment, song } = require('./preferences.test.cjs');
const deps = process.env.LOMA_TEST_DEPS || path.join(__dirname, 'node_modules');
const React = require(path.join(deps, 'react'));
const renderer = require(path.join(deps, 'react-test-renderer'));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let count = 0;
async function test(name, run) { await run(); count++; console.log(`PASS ${name}`); }
function scrollFixture() {
  const h = harness(), manager = h.load('src/native/FocusManager.js').default;
  const calls = [], offset = { current: 0 };
  const scroll = { current: { measureInWindow: cb => cb(0, 0, 500, 300), scrollTo: options => calls.push(options) } };
  const measurements = [];
  function row(id, y) {
    const view = { measureInWindow: cb => { measurements.push(id); const layout = manager._registeredElements.get(id).layout; cb(0, layout.pageY, 200, 40); } };
    manager.register(id, { viewRef: { current: view }, scrollRef: scroll, scrollOffsetRef: offset });
    manager.updateLayout(id, { width: 200, height: 40, pageX: 0, pageY: y });
  }
  row('a', 0); row('b', 400); row('c', 480);
  return { h, manager, calls, offset, scroll, measurements };
}
(async () => {
await test('rapid focus changes coalesce and scroll only the latest row once', () => {
  const e = scrollFixture();
  e.manager.focus('b'); e.manager.focus('c');
  assert.equal(e.h.runTimer(16), true);
  assert.equal(e.measurements.join(','), 'c');
  assert.equal(e.calls.length, 1); assert.equal(e.calls[0].y, 248); assert.equal(e.calls[0].animated, true);
  e.manager.ensureVisible('c'); e.h.runTimer(16);
  assert.equal(e.calls.length, 1, 'same pending destination must not restart the animation');
  e.manager.setEnabled(false);
});
await test('late native measurement cannot move the viewport back to a stale focus', () => {
  const e = scrollFixture(); let finishOld;
  e.manager._registeredElements.get('b').viewRef.current.measureInWindow = cb => { finishOld = cb; };
  e.manager.focus('b'); e.h.runTimer(16);
  e.manager.focus('c'); e.h.runTimer(16);
  finishOld(0, 400, 200, 40);
  assert.equal(e.calls.length, 1); assert.equal(e.calls[0].y, 248);
  e.manager.setEnabled(false);
});
await test('scroll updates cached row geometry without moving fixed menu geometry', () => {
  const e = scrollFixture();
  e.manager.register('menu', {}); e.manager.updateLayout('menu', { width: 100, height: 40, pageY: 0 });
  e.manager.trackScroll(e.scroll, e.offset, { nativeEvent: { contentOffset: { y: 120 } } });
  assert.equal(e.offset.current, 120);
  assert.equal(e.manager._registeredElements.get('c').layout.pageY, 360);
  assert.equal(e.manager._registeredElements.get('menu').layout.pageY, 0);
  e.manager.trackScroll(e.scroll, e.offset, { nativeEvent: { contentOffset: { y: 248 } } });
  e.manager.focus('c'); e.h.runTimer(16);
  assert.equal(e.calls.length, 0, 'a row already visible must not scroll');
  e.manager.setEnabled(false);
});
await test('nested scroll lists adjust the inner list before its parent', () => {
  const e = scrollFixture(), order = [];
  const inner = { current: { measureInWindow: cb => cb(0, 500, 500, 200), scrollTo: options => order.push(['inner', options.y]) } };
  e.scroll.current.measureInWindow = cb => cb(0, 100, 500, 400);
  e.scroll.current.scrollTo = options => order.push(['outer', options.y]);
  e.manager.register('nested', { viewRef: { current: { measureInWindow: cb => cb(0, 900, 200, 40) } }, scrollRef: inner, scrollOffsetRef: { current: 0 }, scrollRefs: [{ ref: e.scroll, offsetRef: e.offset }] });
  e.manager.focus('nested'); e.h.runTimer(16);
  assert.equal(order.length, 2); assert.equal(order[0][0], 'inner'); assert.equal(order[1][0], 'outer');
  assert.equal(order[0][1], 264); assert.equal(order[1][1], 204);
  e.manager.setEnabled(false);
});
await test('a failed local video extraction does not wait on the remote server', async () => {
  const h = harness(); let remoteCalls = 0;
  h.bridge.getVideoStream = async () => ({ success: false, code: 'YTDLP_FORMAT_NOT_FOUND', error: 'No compatible format', category: 'format', extraction_attempts: [{client:'visionos',account:false,outcome:'YTDLP_FORMAT_NOT_FOUND'}] });
  h.remote(async url => { remoteCalls++; assert.ok(url.includes('/api/stream?')); return { success: true, url: 'https://media.test/hls', ext: 'mp4', protocol: 'm3u8_native' }; });
  const media = h.load('src/services/mediaService.js'); const result = await media.getStreamUrl(song().uri, 'video');
  // No 30s Lavalink wait after a local failure: the local error (with
  // category/attempts) returns immediately for the flip ladder.
  assert.equal(result.success, false); assert.equal(result.code, 'YTDLP_FORMAT_NOT_FOUND');
  assert.equal(result.category, 'format'); assert.equal(result.extraction_attempts.length, 1);
  assert.equal(result.remoteFallback, 'SKIPPED'); assert.equal(remoteCalls, 0);
  // Explicit opt-in still reaches the remote API and caches it.
  const remote = await media.getStreamUrl(song().uri, 'video', { allowRemoteFallback: true });
  assert.equal(remote.success, true); assert.equal(remote.source, 'remote-server'); assert.equal(remote.fallbackFrom, 'YTDLP_FORMAT_NOT_FOUND');
  assert.equal(remoteCalls, 1);
  assert.equal(h.load('src/utils/streamMetadata.js').createPlaybackSource(remote, 'video').overrideFileExtensionAndroid, 'm3u8');
  assert.equal((await media.getStreamUrl(song().uri, 'video')).fromCache, true); assert.equal(remoteCalls, 1);
  h.mocks['./audioSourceService']={resolveVideoSource:async track=>({uri:track.uri,fallback:false})};
  assert.equal((await h.load('src/services/streamService.js').getVideoStream(song())).success,false,'legacy stream entry point keeps the same no-remote rule');
});
await test('cancellation never launches a remote extraction, and remote retry bypasses local cache', async () => {
  const h = harness(); let local = 0, remote = 0;
  h.bridge.getVideoStream = async () => { local++; return { success: false, code: 'CANCELLED' }; };
  h.remote(async () => { remote++; return { url: 'https://media.test/new', ext: 'mp4' }; });
  const media = h.load('src/services/mediaService.js');
  assert.equal((await media.getStreamUrl(song().uri, 'video')).code, 'CANCELLED'); assert.equal(remote, 0);
  const renewed = await media.getStreamUrl(song().uri, 'video', { preferRemote: true, bypassCache: true });
  assert.equal(renewed.success, true); assert.equal(local, 1); assert.equal(remote, 1); assert.equal(renewed.url, 'https://media.test/new');
});
await test('invalid remote sources and error envelopes never enter the stream cache', async () => {
  const h = harness(); h.bridge.getVideoStream = async () => ({ success: false, code: 'YTDLP_FORMAT_NOT_FOUND' });
  const media = h.load('src/services/mediaService.js'); let calls = 0;
  for (const payload of [{ success: false, error: 'unavailable', url: 'https://media.test/invalid' }, { url: song().uri }, { url: 'https://media.test/silent', acodec: 'none', vcodec: 'avc1' }]) {
    h.remote(async () => { calls++; return payload; });
    assert.equal((await media.getStreamUrl(song().uri, 'video', { allowRemoteFallback: true })).success, false);
  }
  assert.equal(calls, 3);
  h.remote(async () => ({ url: 'https://media.test/valid', acodec: 'aac', vcodec: 'avc1' }));
  assert.equal((await media.getStreamUrl(song().uri, 'video', { allowRemoteFallback: true })).success, true);
});
await test('lyric scrolling follows active timestamps and respects manual scrolling before resuming', async () => {
  const e = environment(), ref = React.createRef(), calls = []; let time = 0;
  e.h.mocks['./Focusable'] = { __esModule: true, default: props => React.createElement('FocusButton', props, props.children), useFocusTarget: (_style, callback) => callback };
  e.h.mocks['../services/diagnosticsService'] = { monotonicNowMs: () => time };
  e.h.mocks['../services/lyricsService'] = { romanizeLyricsData: async () => ({ success: false }) };
  e.h.mocks['react-native'].useWindowDimensions = () => ({ width: 1280, height: 720 });
  const Lyrics = e.h.load('src/components/LyricsView.js').default;
  const data = { synced: true, lines: Array.from({ length: 30 }, (_, i) => ({ time: i, text: 'Line ' + i })) };
  const props = { ref, data, status: 'ready', displayPreferences: { script: 'original' }, positionMs: 4000 }; let tree;
  renderer.act(() => { tree = renderer.create(React.createElement(Lyrics, props), { createNodeMock: () => ({ scrollTo: options => calls.push(options) }) }); });
  const scroll = tree.root.findByType('ScrollView');
  assert.ok(!scroll.props.contentContainerStyle.some(style => style.paddingTop || style.paddingVertical));
  renderer.act(() => { scroll.props.onLayout({ nativeEvent: { layout: { height: 300 } } }); scroll.props.onContentSizeChange(500, 1500); });
  const rows = tree.root.findAllByType('View').filter(node => node.props.onLayout && node.props.children?.type === 'AnimatedView');
  assert.equal(rows.length, 30);
  renderer.act(() => { rows.forEach((row, index) => row.props.onLayout({ nativeEvent: { layout: { y: index * 50, height: 50 } } })); e.h.runTimer(60); });
  assert.equal(calls.at(-1).y, 75);
  renderer.act(() => { assert.equal(ref.current.scrollPage('DOWN'), true); });
  const afterManual = calls.length;
  renderer.act(() => tree.update(React.createElement(Lyrics, { ...props, positionMs: 5000 })));
  assert.equal(calls.length, afterManual, 'automatic tracking must not fight a manual scroll');
  time = 5000;
  renderer.act(() => tree.update(React.createElement(Lyrics, { ...props, positionMs: 6000 })));
  assert.equal(calls.at(-1).y, 175);
  renderer.act(() => tree.update(React.createElement(Lyrics, { ...props, positionMs: 6000, displayPreferences: { script: 'original', contrast: 'high' } })));
  assert.equal(calls.at(-1).y, 175, 'color-only changes retain valid line geometry');
  renderer.act(() => tree.unmount());
});
await test('Profile edits appearance without playback and can reopen the last video lyric context', async () => {
  const e = environment(), groups = [], back = []; let lastSong = null, searches = 0;
  e.h.mocks['../services/userService'] = { getCurrentUser: async () => ({ isAnonymous: true }), logoutUser: async () => {} };
  e.h.mocks['../services/musicService'] = { getMostPlayed: async () => ({ tracks: [], count: 0 }), getHistory: async () => ({ tracks: [], count: 0 }) };
  // Refactor refactor/split-lomatunes: Profile was split into
  // src/screens/profile/; the moved modules import the same services with
  // the '../../...' specifier, so the mocks need both keys.
  e.h.mocks['../../services/userService'] = e.h.mocks['../services/userService'];
  e.h.mocks['../../services/musicService'] = e.h.mocks['../services/musicService'];
  e.h.mocks['../../config/firebase'] = { ...e.h.mocks['../config/firebase'], checkFirebaseConnection: async () => {} };
  e.h.mocks['../services/mediaService'] = { getCurrentTrack: () => null, getLastPlaybackTrack: () => lastSong };
  e.h.mocks['../native/YtDlpBridge'] = { getPythonStatus: async () => ({ available: false }) };
  e.h.mocks['../../native/YtDlpBridge'] = e.h.mocks['../native/YtDlpBridge'];
  e.h.mocks['../native/FocusManager'] = { setActiveGroups: value => groups.push(value.join(',')), focus(){}, trackScroll(){}, pushBackHandler: handler => { back.push(handler); return () => back.splice(back.indexOf(handler), 1); } };
  e.h.mocks['../components/Focusable'] = e.h.mocks['./Focusable'] = props => React.createElement('FocusButton', props, props.children);
  e.h.mocks['../../components/Focusable'] = e.h.mocks['../components/Focusable'];
  e.h.mocks['../services/musicPreferencesService'] = e.prefs;
  e.h.mocks['../services/lyricsService'] = { searchLyricsVersions: async () => { searches++; return { ok: true, records: [] }; } };
  const Profile = e.h.load('src/screens/Profile.js').default; let tree;
  await renderer.act(async () => { tree = renderer.create(React.createElement(Profile, { navigation: { navigate(){} } })); for(let i=0;i<5;i++) await tick(); });
  const button = id => tree.root.findAllByType('FocusButton').find(node => node.props.id === id);
  await renderer.act(async () => { button('profile-lyrics-settings').props.onPress(); await tick(); });
  assert.equal(searches, 0); assert.equal(tree.root.findAllByType('TextInput').length, 0);
  await renderer.act(async () => { await button('lyrics-picker-larger').props.onPress(); });
  assert.ok((await e.prefs.getPlayerPreferences()).lyricsDisplay.fontScale > 1);
  renderer.act(() => back.at(-1)()); assert.equal(back.length, 0);
  lastSong = song();
  await renderer.act(async () => { button('profile-lyrics-settings').props.onPress(); await tick(); });
  assert.equal(searches, 1); assert.equal(tree.root.findByType('TextInput').props.value, `${song().artist} ${song().title}`);
  renderer.act(() => button('lyrics-picker-close').props.onPress());
  assert.equal(groups.at(-1), 'profile,default');
  renderer.act(() => tree.unmount());
});
console.log(`${count} scroll/video regression groups passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
