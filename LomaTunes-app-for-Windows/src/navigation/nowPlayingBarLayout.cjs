/**
 * Windows now-playing bar placement contract.
 *
 * The bar is laid out in flow below the navigation area, never as a
 * global absolute overlay over the navigator. Davi's 0.6.3 test
 * showed why: the overlay only painted on PlaylistDetail/Logs/
 * DataManagement, where the Main tab scene is hidden, and never on
 * Home/Search/Library/Profile, where Main's opaque scene container
 * and full-screen TopTabBar layer are active. In-flow placement has
 * no stacking order to lose and reserves exactly the bar height.
 */
const NOW_PLAYING_VISIBLE_ROUTES = new Set([
  'Main',
  'Home',
  'Search',
  'Library',
  'Profile',
  'PlaylistDetail',
  // Artist pages are secondary stack scenes exactly like
  // PlaylistDetail (BarredScene in App.js); Android shows the
  // bar there (its HIDDEN_ROUTES is only Player/Auth/picker),
  // so Windows must too. Route names are the Stack.Screen
  // names in App.js.
  'Artist',
  'ArtistSection',
  'Logs',
  'DataManagement',
]);

const NOW_PLAYING_HIDDEN_ROUTES = new Set([
  'Player',
  'Auth',
  'ProfilePicker',
]);

function shouldShowNowPlayingBar(routeName, hasTrack) {
  return hasTrack === true
    && NOW_PLAYING_VISIBLE_ROUTES.has(routeName)
    && !NOW_PLAYING_HIDDEN_ROUTES.has(routeName);
}

module.exports = {
  NOW_PLAYING_VISIBLE_ROUTES,
  NOW_PLAYING_HIDDEN_ROUTES,
  shouldShowNowPlayingBar,
};
