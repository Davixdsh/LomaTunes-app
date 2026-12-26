const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const read = (relative) => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative), 'utf8');

function loadQueueSession() {
  const source = read('src/services/playerQueueSession.js').replace(/^export\s+/gm, '');
  return new Function(`${source}; return { savePlayerQueueSession, restorePlayerQueueSession, clearPlayerQueueSession };`)();
}

test('queue session restores exact next songs for same profile/track only', () => {
  const svc = loadQueueSession();
  const queue = [{ uri: 'a' }, { uri: 'b' }, { uri: 'c' }];
  svc.savePlayerQueueSession({ profileId: 'principal', queue, queueIndex: 1, seedKey: 'a' });
  const restored = svc.restorePlayerQueueSession({ profileId: 'principal', trackUri: 'b' });
  assert.deepEqual(restored.queue.map((t) => t.uri), ['a', 'b', 'c']);
  assert.equal(restored.queueIndex, 1);
  assert.equal(svc.restorePlayerQueueSession({ profileId: 'outro', trackUri: 'b' }), null);
  assert.equal(svc.restorePlayerQueueSession({ profileId: 'principal', trackUri: 'z' }), null);
});

test('player reattach restores saved queue instead of rebuilding recommendations', () => {
  const player = read('src/screens/Player.js');
  assert.match(player, /restorePlayerQueueSession/);
  assert.match(player, /savedAt < 0 && queueAt < 0/);
  const queueHook = read('src/screens/player/usePlayerQueue.js');
  assert.match(queueHook, /savePlayerQueueSession/);
  // Flip still never rebuilds the queue.
  const playback = read('src/screens/player/usePlayerPlayback.js');
  const flip = playback.slice(playback.indexOf('handleMediaTypeChange'));
  assert.doesNotMatch(flip.slice(0, flip.indexOf('playQueueTrack')), /rebuildQueueAround|setQueue\(/);
});

test('account status cache is profile-keyed and late answers are discarded', () => {
  const svc = read('src/services/youtubeAccountService.js');
  assert.match(svc, /cachedProfileId === profileId/);
  assert.match(svc, /requestGeneration === generation/);
  assert.match(svc, /getActiveProfileId\(\) === profileId/);
  const profileService = read('src/services/profileService.js');
  assert.match(profileService, /profileId && registry\.activeId !== profileId/);
});

test('video surface is WebView2 visual hosting, no XAML island', () => {
  const cpp = readWindows('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  // The WinUI WebView2 control inside a XamlIsland is
  // unsupported by Microsoft and painted grey with playing
  // audio on every version; no XAML Application/manager at all
  // in this ReactNativeWin32App. A composition controller
  // renders into a system ContainerVisual island connected
  // through the RNW ContentIslandComponentView.
  assert.doesNotMatch(cpp, /Microsoft\.UI\.Xaml|MediaPlayerElement/);
  assert.match(cpp, /CreateForSystemVisual\(m_dispatcher, m_rootVisual\)/);
  assert.ok(cpp.indexOf('CreateForSystemVisual') <
    cpp.indexOf('CreateCoreWebView2CompositionControllerAsync'));
  assert.match(cpp, /RootVisualTarget\(self->m_targetVisual\)/);
  assert.match(cpp, /video-surface island connected/);
  assert.match(cpp, /video-surface controller ready bounds=/);
  assert.match(cpp, /" island="/);
});

test('fullscreen backdrop overscans and lyrics get more centered height', () => {
  const styles = read('src/screens/player/Player.styles.js');
  assert.match(styles, /backdropOverscan: \{ position: 'absolute', left: -192, right: -192, top: -192, bottom: -192 \}/);
  assert.match(styles, /lyricsArtworkColumn: \{[^}]*marginTop: 64/);
  const audio = read('src/screens/player/PlayerAudioView.js');
  assert.match(audio, /\[styles\.backdropOverscan, styles\.lyricsBackdropTint\]/);
  assert.match(audio, /styles\.backdropOverscan/);
  const layout = read('src/utils/adaptiveLayout.js');
  assert.match(layout, /safeHeight \* 0\.88/);
  assert.match(layout, /safeHeight \* 0\.62/);
  const lyrics = read('src/components/LyricsView.js');
  assert.match(lyrics, /paddingTop: viewportHeight \/ 2/);
  assert.match(lyrics, /paddingBottom: viewportHeight \/ 2/);
  assert.doesNotMatch(lyrics, /numberOfLines=/);
});

test('switching profile stops previous playback and keeps queues per profile', () => {
  const app = read('App.js');
  assert.match(app, /snapshot\.activeId !== knownActiveId/);
  assert.match(app, /await stopAudio\(\)/);
  assert.match(app, /await hideMiniPlayer\(\)/);
  // Stop happens before the navigator remounts under the new profile.
  assert.ok(app.indexOf('await stopAudio()') < app.indexOf('setProfileGate(gate'));
  const svc = loadQueueSession();
  svc.savePlayerQueueSession({ profileId: 'principal', queue: [{ uri: 'a' }, { uri: 'b' }], queueIndex: 0 });
  svc.savePlayerQueueSession({ profileId: 'outro', queue: [{ uri: 'x' }], queueIndex: 0 });
  // Origin queue survives for when that profile returns; the new
  // profile never restores the other profile's queue.
  assert.deepEqual(
    svc.restorePlayerQueueSession({ profileId: 'principal', trackUri: 'a' }).queue.map(t => t.uri),
    ['a', 'b']);
  assert.equal(svc.restorePlayerQueueSession({ profileId: 'outro', trackUri: 'a' }), null);
  svc.clearPlayerQueueSession('outro');
  assert.equal(svc.restorePlayerQueueSession({ profileId: 'outro', trackUri: 'x' }), null);
  assert.ok(svc.restorePlayerQueueSession({ profileId: 'principal', trackUri: 'a' }));
  const data = read('src/services/dataManagementService.js');
  assert.match(data, /clearPlayerQueueSession\(profileId\)/);
});
