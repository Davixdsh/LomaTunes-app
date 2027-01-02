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

test('picker title must say instrumental or playback, nothing looser', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  // Davi 2026-12-28: karaoke/off-vocal/backing titles let
  // vocal versions (even the original clip) through.
  assert.equal(pickInstrumentalCandidate(original, [
    candidate('BBBBBBBBBBB', 'Minha Canção karaoke version'),
    candidate('CCCCCCCCCCC', 'Minha Canção off vocal'),
    candidate('DDDDDDDDDDD', 'Minha Canção backing track'),
    candidate('EEEEEEEEEEE', 'Minha Canção no vocals'),
  ]), null);
  assert.equal(pickInstrumentalCandidate(original, [
    candidate('FFFFFFFFFFF', 'Artista Um - Minha Canção playback'),
  ]).videoId, 'FFFFFFFFFFF');
  // Instrumental outranks playback for the same song.
  assert.equal(pickInstrumentalCandidate(original, [
    candidate('GGGGGGGGGGG', 'Artista Um - Minha Canção playback'),
    candidate('HHHHHHHHHHH', 'Artista Um - Minha Canção instrumental'),
  ]).videoId, 'HHHHHHHHHHH');
});

test('picker never picks the original videoclip counterpart', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  // ATV slot whose counterpart is the original OMV clip:
  // excluding only the slot id let the clip itself be
  // picked whenever its title carried a marker word.
  const slot = {
    ...original,
    counterpart: { videoId: 'ZZZZZZZZZZZ', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' },
  };
  assert.equal(pickInstrumentalCandidate(slot, [
    candidate('ZZZZZZZZZZZ', 'Minha Canção instrumental official video'),
  ]), null);
  assert.equal(pickInstrumentalCandidate(slot, [
    candidate('ZZZZZZZZZZZ', 'Minha Canção instrumental official video'),
    candidate('YYYYYYYYYYY', 'Minha Canção instrumental'),
  ]).videoId, 'YYYYYYYYYYY');
  // History identity carries the pair without a counterpart
  // object: both sides are excluded there too.
  const historySlot = {
    ...original, clipVideoId: 'ZZZZZZZZZZZ', audioVideoId: 'AAAAAAAAAAA',
  };
  assert.equal(pickInstrumentalCandidate(historySlot, [
    candidate('ZZZZZZZZZZZ', 'Minha Canção playback'),
  ]), null);
  // A pick cached before the counterpart arrived is
  // revalidated against the identity known now, in the
  // synchronous getter, the cache read and the joined run.
  assert.match(service, /function candidateValidForTrack\(track, candidate\)/);
  assert.match(service,
    /entry\?\.status === 'ready'\s*\n\s*&& !candidateValidForTrack\(track, entry\.prepared\?\.track\)/);
  assert.match(service,
    /cached\?\.status === 'ready'\s*\n\s*&& !candidateValidForTrack\(track, cached\.prepared\?\.track\)/);
  assert.match(service,
    /outcome\.prepared\?\.track\s*\n\s*&& !candidateValidForTrack\(track, outcome\.prepared\.track\)/);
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

test('picker matches unspaced CJK by containment, keeps short CJK', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  // Unspaced: the title token is glued to artist/suffix/marker
  // in the upload title; no word boundary exists to match.
  const chinese = { ...original, title: '晴天', artist: '周杰伦' };
  assert.equal(pickInstrumentalCandidate(chinese, [
    candidate('MMMMMMMMMMM', '周杰伦晴天钢琴版 instrumental'),
  ]).videoId, 'MMMMMMMMMMM');
  assert.equal(pickInstrumentalCandidate(chinese, [
    candidate('NNNNNNNNNNN', '周杰伦-晴天instrumental'),
  ]).videoId, 'NNNNNNNNNNN');
  assert.equal(pickInstrumentalCandidate(chinese, [
    candidate('OOOOOOOOOOO', '雨天钢琴版 instrumental'),
  ]), null, 'a different unspaced CJK song is still rejected');
  const japanese = { ...original, title: '夜に駆ける', artist: 'YOASOBI' };
  assert.equal(pickInstrumentalCandidate(japanese, [
    candidate('PPPPPPPPPPP', '夜に駆けるピアノ instrumental'),
  ]).videoId, 'PPPPPPPPPPP');
  const korean = { ...original, title: '봄날', artist: '방탄소년단' };
  assert.equal(pickInstrumentalCandidate(korean, [
    candidate('QQQQQQQQQQQ', '봄날피아노 instrumental'),
  ]).videoId, 'QQQQQQQQQQQ');
  // Short CJK tokens are not dropped for length: a one-char
  // title still matches glued, and in a mixed title the CJK
  // token is required, not silently discarded.
  const single = { ...original, title: '愛', artist: '歌手' };
  assert.equal(pickInstrumentalCandidate(single, [
    candidate('RRRRRRRRRRR', '愛钢琴 instrumental'),
  ]).videoId, 'RRRRRRRRRRR');
  const mixedShort = { ...original, title: '愛 Love', artist: '歌手' };
  assert.equal(pickInstrumentalCandidate(mixedShort, [
    candidate('SSSSSSSSSSS', 'Love instrumental'),
  ]), null, 'Latin half alone is not the mixed-title song');
  assert.equal(pickInstrumentalCandidate(mixedShort, [
    candidate('TTTTTTTTTTT', '愛Love instrumental'),
  ]).videoId, 'TTTTTTTTTTT');
});

test('picker mixed CJK/Latin title needs the CJK part, Latin stays exact', () => {
  const { pickInstrumentalCandidate } = loadPicker();
  const mixed = { ...original, title: '晴天 Sunny Day', artist: '周杰伦' };
  // 2 of 3 tokens hit, but both are the Latin half: another
  // song called Sunny Day must not pass as this one.
  assert.equal(pickInstrumentalCandidate(mixed, [
    candidate('UUUUUUUUUUU', 'Sunny Day instrumental'),
  ]), null);
  assert.equal(pickInstrumentalCandidate(mixed, [
    candidate('VVVVVVVVVVV', '晴天Sunny Day instrumental'),
  ]).videoId, 'VVVVVVVVVVV');
  // Containment is CJK-only: Latin tokens still need a word
  // boundary, so a longer Latin word containing the title
  // token is a different song.
  const love = { ...original, title: 'Love', artist: 'Artista Um' };
  assert.equal(pickInstrumentalCandidate(love, [
    candidate('WWWWWWWWWWW', 'Glove instrumental'),
  ]), null);
  const day = { ...original, title: 'Day', artist: 'Artista Um' };
  assert.equal(pickInstrumentalCandidate(day, [
    candidate('XXXXXXXXXXX', 'Daydream instrumental'),
  ]), null);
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
  // Advance recovers at 0 (attempt position), never the
  // previous track's positionRef; only a load that sounded
  // uses its own current position.
  assert.match(playback, /const recoveryPositionMs = audioLoadSounded/);
  assert.match(playback,
    /: audioAttemptPositionMs \?\? opts\.startPositionMs \?\? 0;/);
  assert.doesNotMatch(playback,
    /startPositionMs: opts\.startPositionMs \?\? positionRef\.current/);
});

test('attempt position captured at swap drives retry and recovery', () => {
  // Captured once, where the swap position is decided: the
  // still-sounding original re-read at swap time (not the
  // click position), unless a previous attempt captured it.
  assert.match(playback, /let audioAttemptPositionMs = null;/);
  assert.match(playback,
    /const attemptPositionMs = Number\.isFinite\(opts\.startPositionMs\)\s*\n\s*\? \(opts\.instrumentalSwitch === true\s*\n\s*&& opts\.attemptPositionCaptured !== true\s*\n\s*&& getPlaybackStatus\(\)\.isLoaded\s*\n\s*\? getPlaybackStatus\(\)\.position \|\| opts\.startPositionMs\s*\n\s*: opts\.startPositionMs\)\s*\n\s*: null;\s*\n\s*audioAttemptPositionMs = attemptPositionMs;/);
  assert.match(playback,
    /\.\.\.\(attemptPositionMs != null\s*\n\s*\? \{ initialPositionMillis: attemptPositionMs \} : null\)/);
  // Retry ladder, never sounded: the captured position, marked
  // captured so the retry cannot re-read the refused source's
  // reset status or rewind to the click.
  assert.match(playback,
    /startPositionMs: !audioLoadSounded && audioAttemptPositionMs != null\s*\n\s*\? audioAttemptPositionMs : opts\.startPositionMs,\s*\n\s*attemptPositionCaptured: !audioLoadSounded\s*\n\s*&& audioAttemptPositionMs != null,/);
  assert.doesNotMatch(playback,
    /alternateClient: retryAttempt \+ 1 >= MAX_LOAD_ATTEMPTS,\s*\n\s*startPositionMs: opts\.startPositionMs,/);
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
  assert.match(playback, /initialPositionMillis: attemptPositionMs/);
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
  // Davi (2026-12-27): radius present in the style was not
  // enough -- only the playlist menu rendered rounded. All
  // three now share its exact surface recipe: a plain View,
  // one self-contained style, #212121, radius 12, overflow
  // hidden, elevation 8, direct child of the overlay. The
  // player surface must not sit on its ScrollView (native
  // scroll viewport paints square) and the profile panel must
  // not merge over addBox inside a width wrapper.
  const surface = (src, name) => src.match(
    new RegExp(`${name}: \\{[^}]*\\}`))[0];
  for (const [src, name] of [
    [menu, 'panel'], [playlist, 'menuPanel'], [profile, 'menuPanel'],
  ]) {
    const style = surface(src, name);
    assert.match(style, /backgroundColor: '#212121'/);
    assert.match(style, /borderRadius: 12/);
    assert.match(style, /overflow: 'hidden'/);
    assert.match(style, /elevation: 8/);
    assert.doesNotMatch(style, /shadow/);
  }
  assert.match(menu, /<View style=\{\[styles\.panel,[^>]*>\s*<ScrollView/);
  assert.doesNotMatch(menu, /<ScrollView[^>]*styles\.panel[,\]]/);
  assert.match(profile, /<View style=\{styles\.menuPanel\}>/);
  assert.doesNotMatch(profile, /addBox, styles\.menuPanel|menuOverlayPanel/);
  assert.match(playlist, /scrollEnabled=\{!menuTrack && !saveTrack\}/);
  assert.match(profile, /scrollEnabled=\{!menuOpen\}/);
  assert.match(audioView, /scrollEnabled=\{!menuOpen\}/);
  assert.match(audioViewWin, /scrollEnabled=\{!menuOpen\}/);
  // The music-preferences modal locks the page scroll too,
  // like every other menu/modal Player passes down.
  assert.match(player,
    /menuOpen=\{playerSettingsMenuVisible \|\| playerLyricsPickerOpen \|\| showAddToPlaylist \|\| showMusicPreferences\}/);
});
