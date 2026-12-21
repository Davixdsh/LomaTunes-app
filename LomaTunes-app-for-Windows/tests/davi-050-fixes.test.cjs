const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const A = 'LomaTunes-app-for-Android/';
const W = 'LomaTunes-app-for-Windows/';

// Davi's 0.5.0 log: flip superseded silently (reason=unknown code=null),
// native stages truncated away, queue contaminated by counterparts,
// MusicBrainz renaming tracks, profile tab invisible when narrow,
// fullscreen gray bands, clip search paying a 4s remote timeout.
test('flip supersede is explicit and queue never moves mid-flip', () => {
  const playback = read(A + 'src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /reason: 'superseded'/);
  assert.match(playback, /code: 'SUPERSEDED'/);
  assert.doesNotMatch(playback, /if \(generation !== loadGenerationRef\.current\) return;/);
  assert.match(playback, /ignorada durante troca de modo/);
  // nativeLog survives the 400-char diagnostics sanitize as an array.
  assert.match(playback, /split\(' \| '\)\.filter\(Boolean\)\.slice\(-12\)/);
});

test('native stages marshal to the UI thread and carry real codes', () => {
  const view = read(W + 'native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  assert.match(view, /DispatcherQueue::GetForCurrentThread/);
  // Clip commands marshal to the WebView2 UI dispatcher.
  const web = read(W + 'native/LomaTunesPlayer/WebVideoEngine.cpp');
  assert.match(web, /TryEnqueue/);
  assert.match(view, /video-surface dispatcher captured=/);
  const engine = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /mediaFailed ignored stale-source/);
  assert.match(engine, /nativeError/);
  assert.match(engine, /adaptiveStatus/);
  assert.match(engine, /lastFailureLog/);
  const logic = require('../src/adapters/playerLogic.cjs');
  const status = logic.normalizeStatus({ isLoaded: false, error: 'x', nativeError: 3, nativeHr: -1072868844, adaptiveStatus: 2 });
  assert.equal(status.nativeError, 3);
  assert.equal(status.nativeHr, -1072868844);
  assert.equal(status.adaptiveStatus, 2);
  assert.equal(logic.statusError(status).nativeError, 3);
});

test('account queue parser is panel-scoped and auth needs SAPISID proof', () => {
  const innertube = read('shared/python/ytdlp/innertube.py');
  assert.match(innertube, /playlistPanelRenderer/);
  assert.match(innertube, /counterpartDiscarded/);
  assert.match(innertube, /authProof/);
  const auth = read('shared/python/ytdlp/auth.py');
  assert.match(auth, /def auth_proof/);
  // Bot check must classify as blocked, never as auth-required.
  assert.match(innertube, /reason_category/);
  const service = read(A + 'src/services/recommendationService.js');
  assert.match(service, /queueIdsHash/);
  const queue = read(A + 'src/screens/player/usePlayerQueue.js');
  assert.match(queue, /idsHash/);
});

test('MusicBrainz identification no longer renames YouTube metadata', () => {
  const artist = read(A + 'src/services/artistService.js');
  assert.doesNotMatch(artist, /musicbrainz\.org/);
  assert.doesNotMatch(artist, /queryMusicBrainz/);
  const central = read(A + 'src/services/trackIdentificationService.js');
  assert.doesNotMatch(central, /musicbrainz\.org/);
  // Lyrics ISRC lookup is a separate function and stays.
  const lyrics = read(A + 'src/services/lyricsService.js');
  assert.match(lyrics, /resolveIsrc/);
});

test('profile tab visible narrow with name and photo or note', () => {
  const bar = read(A + 'src/components/TopTabBar.js');
  assert.ok(bar.indexOf('const profilePhoto') < bar.indexOf('renderTabs(false)'));
  assert.match(bar, /getProfilesSnapshot/);
  assert.match(bar, /Perfil: /);
  assert.match(bar, /♪/);
});

test('no background clip search at all: counterpart only', () => {
  const audio = read(A + 'src/services/audioSourceService.js');
  assert.doesNotMatch(audio, /remoteClipSearchTimedOut|searchTracks|searchClips/);
  assert.match(audio, /fallbackReason: 'no-counterpart'/);
});

test('fullscreen geometry explicit, no synthetic WM_SIZE erase', () => {
  const app = read(W + 'windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(app, /fullscreen geometry/);
  assert.doesNotMatch(app, /SendMessageW\(hwnd, WM_SIZE/);
  const view = read(W + 'src/adapters/PlayerAudioView.windows.js');
  assert.match(view, /384/);
});
