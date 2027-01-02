const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure ESM util without a bundler (same pattern as playback-clock).
const source = fs.readFileSync(path.join(__dirname, '..', 'src/utils/miniPlayerState.js'), 'utf8')
  .replace(/^import[^;]+;\s*$/gm, '')
  .replace(/^export\s+/gm, '');
const stubs = `
const cleanArtistName = (name) => String(name || '');
const pickLargestArtworkUrl = (track) => track?.artworkUrl || '';
const upgradeArtworkUrl = (url) => String(url || '');
`;
const mini = new Function(
  `${stubs}${source}; return { buildMiniPlayerState, parseMiniPlayerAction, MINI_PLAYER_ACTIONS };`,
)();
const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

test('buildMiniPlayerState: cover, playback and synced lyrics in ms', () => {
  const state = mini.buildMiniPlayerState({
    track: {
      title: 'DIVINE',
      artist: 'Stray Kids',
      artworkUrl: 'https://lrc.red/s/x.webp?size=2000',
      artworkFallbackUrl: 'https://yt3.example/cover.jpg',
    },
    isPlaying: true,
    positionMs: 50250.6,
    durationMs: 187000,
    lyricsStatus: 'ready',
    lyricsData: {
      synced: true,
      lines: [
        { time: 1.5, text: 'line one', segments: [
          { text: 'line ', startMs: 1500, endMs: 1900 },
          { text: 'one', startMs: 1900, endMs: 2400 },
        ] },
        { time: 4, text: 'line two' },
        { time: 6, text: 42 },
      ],
    },
  });
  assert.equal(state.title, 'DIVINE');
  assert.equal(state.artist, 'Stray Kids');
  // High quality first (Davi 2026-12-26), original kept as fallback.
  assert.equal(state.coverUrl, 'https://lrc.red/s/x.webp?size=2000');
  assert.equal(state.coverFallbackUrl, 'https://yt3.example/cover.jpg');
  assert.equal(state.isPlaying, true);
  assert.equal(state.positionMs, 50251);
  assert.equal(state.lyricsSynced, true);
  // Segments ride along for the miniplayer karaoke fill animation.
  assert.deepEqual(state.lyricsLines, [
    { timeMs: 1500, text: 'line one', segments: [
      { text: 'line', startMs: 1500, endMs: 1900, spaceAfter: true },
      { text: 'one', startMs: 1900, endMs: 2400, spaceAfter: false },
    ] },
    { timeMs: 4000, text: 'line two', segments: [] },
  ]);
});

test('buildMiniPlayerState: plain lyrics keep no invented timestamps', () => {
  const state = mini.buildMiniPlayerState({
    track: { title: 'X' },
    lyricsData: { synced: false, plainText: '  hello\nworld  ' },
    lyricsStatus: 'ready',
  });
  assert.equal(state.lyricsSynced, false);
  assert.deepEqual(state.lyricsLines, []);
  assert.equal(state.lyricsPlainText, 'hello\nworld');
  assert.equal(state.lyricsStatus, 'ready');
  const empty = mini.buildMiniPlayerState({ track: null, lyricsStatus: 'loading' });
  assert.equal(empty.title, '—');
  assert.equal(empty.lyricsStatus, 'loading');
});

test('parseMiniPlayerAction: known actions only, seek validated', () => {
  assert.deepEqual(mini.parseMiniPlayerAction('{"action":"toggle"}'), { action: 'toggle' });
  assert.deepEqual(mini.parseMiniPlayerAction('{"action":"seek","positionMs":1234.6}'),
    { action: 'seek', positionMs: 1235 });
  assert.equal(mini.parseMiniPlayerAction('{"action":"seek","positionMs":-1}'), null);
  assert.equal(mini.parseMiniPlayerAction('{"action":"explode"}'), null);
  assert.equal(mini.parseMiniPlayerAction('not json'), null);
  assert.equal(mini.parseMiniPlayerAction(null), null);
});

test('Player: miniplayer button before settings menu, state synced', () => {
  const player = read('src/screens/Player.js');
  // Button renders only when the native module exists (Windows build).
  assert.match(player, /isMiniPlayerAvailable\(\) && \(/);
  assert.match(player, /accessibilityLabel="Miniplayer flutuante"/);
  // Add-to-playlist moved into the three-dot menu (Davi 2026-12-26);
  // the miniplayer button sits before that menu button.
  const settings = player.indexOf('player-settings-menu-button');
  const miniButton = player.indexOf('player-miniplayer');
  assert.ok(miniButton > 0 && settings > miniButton,
    'miniplayer button before settings menu');
  // Actions drive the shared queue controls; close syncs the button state.
  assert.match(player, /onMiniPlayerAction/);
  assert.match(player, /controls\.commitSeek\?\.\(positionMs\)/);
  // Full state + lightweight position ticks keep the window in sync.
  assert.match(player, /updateMiniPlayer\(buildMiniPlayerState/);
  // Position ticks come from the drain interval only; a second
  // effect on every position publish doubled bridge calls/invalidates.
  // The tick sends the shared clock's interpolated position (anchored
  // on every 50ms native sample), not the raw stale sample.
  assert.match(player, /updateMiniPlayerPosition\(\s+interpolatedPosition\(/);
  assert.match(player, /playbackClockRef\.current,/);
  assert.doesNotMatch(player, /updateMiniPlayerPosition\(position, duration, isPlaying\)/);
  // Leaving the Player keeps the miniplayer open: session detaches.
  assert.match(player, /detachPlayerSession\(\);/);
  assert.doesNotMatch(player, /hideMiniPlayer\(\);\n      clearControlsTimer/);
  assert.match(player, /registerPlayerSession\(/);
  assert.match(player, /isMiniPlayerVisible\(\)/);
});

test('miniPlayerService: Windows TurboModule + Android overlay module', () => {
  const service = read('src/services/miniPlayerService.js');
  assert.match(service, /TurboModuleRegistry\.get\('LomaTunesMiniPlayer'\)/);
  assert.match(service, /NativeModules\.LomaFloatingMiniPlayer/);
  assert.match(service, /lomaFloatingMiniPlayerAction/);
  const kotlin = read(
    'android/app/src/main/java/com/lomatunes/app/LomaFloatingMiniPlayerModule.kt');
  // Draw-over-other-apps overlay, permission gate, same action contract.
  assert.match(kotlin, /TYPE_APPLICATION_OVERLAY/);
  assert.match(kotlin, /Settings\.canDrawOverlays/);
  assert.match(kotlin, /ACTION_MANAGE_OVERLAY_PERMISSION/);
  assert.match(kotlin, /"permission-needed"/);
  for (const action of ['toggle', 'next', 'previous', 'close', 'open']) {
    assert.match(kotlin, new RegExp(`"${action}"`));
  }
  const pkg = read(
    'android/app/src/main/java/com/lomatunes/app/LomaTunesPackage.kt');
  assert.match(pkg, /LomaFloatingMiniPlayerModule\(reactContext\)/);
  // Cover + synced lyrics render in the overlay (Davi 2026-12-26):
  // same state payload Windows uses, karaoke segment fill included.
  assert.match(kotlin, /lyricsLines/);
  assert.match(kotlin, /updateLyrics\(positionMs\.toLong\(\)\)/);
  assert.match(kotlin, /karaokeText/);
  assert.match(kotlin, /clipToOutline = true/);
  // Cover decode is scheme-aware: file:// (offline) and
  // content:// covers must not hit the HttpURLConnection cast.
  assert.match(kotlin, /when \(uri\.scheme\?\.lowercase\(\)\)/);
  assert.match(kotlin, /"content" -> reactContext\.contentResolver/);
  assert.match(kotlin, /java\.io\.FileInputStream/);
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /SYSTEM_ALERT_WINDOW/);
});
