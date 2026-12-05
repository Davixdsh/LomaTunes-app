const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { act, create } = require('react-test-renderer');
const { harness } = require('./regression.cjs');

const zeroInsets = { top: 0, left: 0, right: 0, bottom: 0 };

test('safe area, navigation placement and artwork adapt to rotation and window size', () => {
  const h = harness();
  const { getAppLayout, getArtworkBounds } = h.load('src/layout/useAppLayout.js');
  const cases = [
    // width, height, TV, top tabs, side-by-side player
    [320, 568, false, false, false],
    [844, 390, false, true, true],
    [768, 1024, false, true, false],
    [1024, 768, false, true, true],
    [480, 700, false, false, false],
    [640, 360, true, true, true],
    [1280, 720, true, true, true],
    [1920, 1080, true, true, true],
  ];
  for (const [width, height, tv, top, split] of cases) {
    const layout = getAppLayout({ width, height, fontScale: 1.4 }, zeroInsets, tv);
    assert.equal(layout.topTabs, top);
    assert.equal(layout.splitPlayer, split);
    assert.equal(layout.isTV, tv);
    assert.equal(layout.verticalInset > 0, tv);
    for (const aspect of [0.5, 1, 16 / 9]) {
      for (const reading of [true, false]) {
        const art = getArtworkBounds(layout, aspect, reading);
        assert.ok(art.height > 0 && art.width > 0);
        assert.ok(art.height < height && art.width <= layout.contentWidth);
        assert.ok(Math.abs(art.width / art.height - aspect) < 0.001);
        if (split) assert.ok(layout.contentWidth - art.width - layout.gap >= 328);
      }
    }
  }
  const inset = getAppLayout({ width: 630, height: 680 }, { top: 28, bottom: 20, left: 24, right: 16 }, false);
  assert.equal(inset.topTabs, false);
  assert.equal(inset.width, 590);
  assert.equal(inset.height, 632);
});

test('all tabs stay actionable on resize and the phone keyboard releases its space', async () => {
  const events = new Map(), visited = [];
  const focus = ({ children, ...props }) => React.createElement('FocusTarget', props, children);
  const h = harness({
    './Focusable': focus,
    '../services/userService': { getCurrentUser: async () => null, onAuthChange: () => () => {} },
  });
  h.mocks['react-native'].Keyboard = {
    isVisible: () => false,
    addListener: (event, listener) => {
      events.set(event, listener);
      return { remove: () => events.delete(event) };
    },
  };
  const { getAppLayout } = h.load('src/layout/useAppLayout.js');
  const Tabs = h.load('src/components/TopTabBar.js').default;
  const routes = ['Home', 'Search', 'Library', 'Profile'].map(name => ({ name, key: name }));
  const state = { routes, index: 0 };
  const navigation = { emit: () => ({ defaultPrevented: false }), navigate: route => visited.push(route) };
  const tabs = (width, height, tv = false) => React.createElement(Tabs, {
    state, navigation, layout: getAppLayout({ width, height }, zeroInsets, tv),
  });
  let tree;
  await act(async () => { tree = create(tabs(320, 568)); });
  const targets = () => tree.root.findAllByType('FocusTarget');
  assert.deepEqual(targets().map(target => target.props.accessibilityLabel), ['Início', 'Pesquisar', 'Biblioteca', 'Perfil']);
  targets()[1].findByType('TouchableOpacity').props.onPress();
  act(() => events.get('keyboardDidShow')());
  assert.equal(targets().length, 0);
  act(() => events.get('keyboardDidHide')());
  for (const [width, height, tv] of [[768, 1024, false], [640, 360, true]]) {
    act(() => tree.update(tabs(width, height, tv)));
    assert.equal(targets().length, 4);
    targets()[2].props.onPress();
  }
  assert.deepEqual(visited, ['Search', 'Library', 'Library']);
  act(() => tree.unmount());
  assert.equal(events.size, 0);
});

test('dedicated media keys keep their requested state outside the Player', () => {
  const events = new Map(), changes = [];
  let playing = false;
  const h = harness({
    '../native/RemoteControlManager': { init() {}, on: (key, fn) => { events.set(key, fn); return () => events.delete(key); } },
    '../native/FocusManager': { setEnabled() {}, setActiveGroups() {} },
    '../services/mediaService': {
      getPlaybackStatus: () => ({ isLoaded: true, isPlaying: playing }),
      resumeAudio: () => { playing = true; changes.push('play'); },
      pauseAudio: () => { playing = false; changes.push('pause'); },
      stopAudio: () => { playing = false; changes.push('stop'); },
    },
  });
  const Provider = h.load('src/components/RemoteControlProvider.js').default;
  let tree;
  act(() => { tree = create(React.createElement(Provider, { routeName: 'Home', navigation: {} })); });
  for (const key of ['PLAY', 'PLAY', 'PAUSE', 'PAUSE', 'PLAY_PAUSE', 'STOP']) events.get(key)();
  assert.deepEqual(changes, ['play', 'pause', 'play', 'stop']);
  act(() => tree.unmount());
});
