const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const service = read('LomaTunes-app-for-Android/src/services/instrumentalService.js');
const playback = read('LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js');
const menu = read('LomaTunes-app-for-Android/src/screens/player/PlayerSettingsMenu.js');
const player = read('LomaTunes-app-for-Android/src/screens/Player.js');
const media = read('LomaTunes-app-for-Android/src/services/mediaService.js');

// Exercise the real candidate picker, extracted from the
// service (its imports are React Native modules node cannot
// load); cleanArtistName is the only external it uses there.
function loadPicker() {
  const start = service.indexOf('function normalizeText');
  const end = service.indexOf('function preparedUsable');
  assert.ok(start >= 0 && end > start);
  const body = service.slice(start, end).replace(/export function/g, 'function');
  const factory = new Function(
    'cleanArtistName',
    `${body}; return { pickInstrumentalCandidate, durationSecondsOf };`,
  );
  return factory((value) => String(value || ''));
}

const original = {
  id: 'AAAAAAAAAAA', videoId: 'AAAAAAAAAAA',
  title: 'Minha Canção', artist: 'Artista Um', duration: '3:30',
  uri: 'https://www.youtube.com/watch?v=AAAAAAAAAAA',
};
const candidate = (id, title, duration = '3:32', channel = 'Fã Canal') => ({
  id, videoId: id, title, duration, channel,
  uri: `https://www.youtube.com/watch?v=${id}`,
});

test('picker accepts a fan instrumental of the same song', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  const picked = pickInstrumentalCandidate(original, [
    candidate('BBBBBBBBBBB', 'Minha Canção - cover acústico'),
    candidate('CCCCCCCCCCC', 'Artista Um - Minha Canção (Instrumental)'),
  ]);
  assert.equal(picked.videoId, 'CCCCCCCCCCC');
});

test('picker rejects remix/live/loop and the original itself', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  assert.equal(pickInstrumentalCandidate(original, [
    candidate('AAAAAAAAAAA', 'Minha Canção instrumental'),
    candidate('DDDDDDDDDDD', 'Minha Canção instrumental remix'),
    candidate('EEEEEEEEEEE', 'Minha Canção instrumental ao vivo'),
    candidate('FFFFFFFFFFF', 'Minha Canção instrumental 1 hora', '60:00'),
    candidate('GGGGGGGGGGG', 'Outra Música instrumental'),
  ]), null);
});

test('picker keeps non-Latin titles (Unicode letters/numbers)', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  assert.match(service, /replace\(\/\[\^\\p\{L\}\\p\{N\}\]\+\/gu, ' '\)/);
  // Chinese title: normalized to '' by the old [^a-z0-9]
  // rule, so its own instrumental could never title-match.
  const chinese = {
    ...original, title: '晴天', artist: '周杰伦',
  };
  assert.equal(pickInstrumentalCandidate(chinese, [
    candidate('HHHHHHHHHHH', '稻香 instrumental'),
    candidate('IIIIIIIIIII', '晴天 instrumental'),
  ]).videoId, 'IIIIIIIIIII');
  // Korean and Russian titles match the same way, and a
  // different non-Latin song is still rejected.
  const korean = { ...original, title: '봄날', artist: '방탄소년단' };
  assert.equal(pickInstrumentalCandidate(korean, [
    candidate('JJJJJJJJJJJ', '봄날 instrumental'),
  ]).videoId, 'JJJJJJJJJJJ');
  const russian = { ...original, title: 'Кукушка', artist: 'Виктор Цой' };
  assert.equal(pickInstrumentalCandidate(russian, [
    candidate('KKKKKKKKKKK', 'Группа крови instrumental'),
  ]), null);
  assert.equal(pickInstrumentalCandidate(russian, [
    candidate('LLLLLLLLLLL', 'Кукушка instrumental'),
  ]).videoId, 'LLLLLLLLLLL');
});

test('foreground caller retries fresh after a stale background abort', () => {
  // Background preparation aborts stale once a load starts
  // (isStale sees isLoading); a click/advance that joined it
  // must not inherit that as "não encontrado".
  assert.match(service, /staleAborted: true/);
  assert.match(service, /const foreground = effectiveOptions\.force === true\s*\n\s*\|\| typeof effectiveOptions\.isStale !== 'function';/);
  assert.match(service, /if \(!outcome\.staleAborted \|\| !foreground\) return outcome\.prepared;/);
  // The stale entry is dropped identity-guarded (never the
  // fresh run a fellow foreground caller already started),
  // and the retry is forced with no stale guard.
  assert.match(service, /if \(pending\.get\(key\) === inFlight\) pending\.delete\(key\);/);
  assert.match(service, /effectiveOptions = \{ \.\.\.effectiveOptions, force: true, isStale: undefined \};/);
  assert.match(service, /if \(pending\.get\(key\) === entry\) pending\.delete\(key\);/);
});

test('instrumental cache cap holds on every write branch', () => {
  // One capped writer; no branch writes the cache directly
  // (the found-but-unextracted branch used to skip eviction).
  assert.match(service, /function setCacheEntry\(key, entry\) \{\s*\n\s*cache\.delete\(key\);\s*\n\s*cache\.set\(key, entry\);\s*\n\s*while \(cache\.size > 50\) cache\.delete\(cache\.keys\(\)\.next\(\)\.value\);/);
  assert.equal((service.match(/cache\.set\(/g) || []).length, 1,
    'only setCacheEntry writes the cache');
  assert.ok((service.match(/setCacheEntry\(key,/g) || []).length >= 4,
    'none / unextracted / ready / stale-candidate all capped');
});

test('failure recovery only when instrumental attempted, own position', () => {
  assert.match(playback, /let instrumentalAttempted = false;/);
  assert.match(playback, /instrumentalAttempted = true;/);
  assert.match(playback, /let audioLoadSounded = false;/);
  assert.match(playback, /audioLoadSounded = true;/);
  // Not-found already played the original: no second ladder.
  assert.match(playback, /if \(requestedMediaType === 'audio' && instrumentalAttempted/);
  assert.doesNotMatch(playback,
    /requestedMediaType === 'audio' && isInstrumentalMode\(\)\s*\n\s*&& opts\.instrumentalBypass/);
  // Advance recovers at 0 (opts start), never the previous
  // track's positionRef; only a load that sounded uses its
  // own current position.
  assert.match(playback, /const recoveryPositionMs = audioLoadSounded/);
  assert.match(playback, /: opts\.startPositionMs \?\? 0;/);
  assert.doesNotMatch(playback,
    /startPositionMs: opts\.startPositionMs \?\? positionRef\.current/);
});

test('search is anonymous regular YouTube, extraction prefetch-purpose', () => {
  assert.match(service, /type: 'video', forceLocal: true/);
  assert.match(service, /purpose: 'prefetch'/);
  assert.doesNotMatch(service, /personalized: true/);
});

test('menu row sits under Configurar letras with a check when on', () => {
  const lyricsAt = menu.indexOf('Configurar letras');
  const instrumentalAt = menu.indexOf('Ouvir só instrumental');
  assert.ok(lyricsAt >= 0 && instrumentalAt > lyricsAt);
  assert.match(menu, /instrumentalMode \? '✓' : ''/);
  assert.match(player, /onToggleInstrumental=\{toggleInstrumental\}/);
});

test('swap loads at the same position, prepared stream, no seek burst', () => {
  assert.match(playback, /startPositionMs: positionMs/);
  assert.match(playback, /initialPositionMillis: opts\.instrumentalSwitch/);
  assert.match(media, /positionMillis: Math\.round\(diagnosticOptions\.initialPositionMillis\)/);
  assert.match(media, /diagnosticOptions\.preparedStream/);
});

test('next tracks and Crossfade follow the mode', () => {
  // Advance loads through loadAndPlay, which resolves the
  // instrumental source while the mode is on.
  assert.match(playback, /isInstrumentalMode\(\) && opts\.instrumentalBypass !== true/);
  // Crossfade pair prepares the next instrumental stream.
  assert.match(playback, /getPreparedInstrumental\(nextTrack\)/);
  // Next version prepared ahead while the mode is on.
  assert.match(playback, /prepareInstrumentalWindow/);
  assert.match(player, /prepareInstrumentalWindow\(\)/);
});

test('all three three-dot menus rounded, background scroll locked', () => {
  const playlist = read('LomaTunes-app-for-Android/src/screens/PlaylistDetail.js');
  const profile = read('LomaTunes-app-for-Android/src/screens/ProfilePicker.js');
  const audioView = read('LomaTunes-app-for-Android/src/screens/player/PlayerAudioView.js');
  const audioViewWin = read('LomaTunes-app-for-Windows/src/adapters/PlayerAudioView.windows.js');
  assert.match(menu, /borderRadius: 12, overflow: 'hidden'/);
  assert.match(playlist, /scrollEnabled=\{!menuTrack && !saveTrack\}/);
  assert.match(playlist, /menuPanel: \{[^}]*borderRadius: 12[^}]*overflow: 'hidden'/);
  assert.match(profile, /scrollEnabled=\{!menuOpen\}/);
  assert.match(profile, /menuPanel: \{[^}]*borderRadius: 12/);
  assert.match(audioView, /scrollEnabled=\{!menuOpen\}/);
  assert.match(audioViewWin, /scrollEnabled=\{!menuOpen\}/);
  // The music-preferences modal locks the page scroll too,
  // like every other menu/modal Player passes down.
  assert.match(player,
    /menuOpen=\{playerSettingsMenuVisible \|\| playerLyricsPickerOpen \|\| showAddToPlaylist \|\| showMusicPreferences\}/);
});
