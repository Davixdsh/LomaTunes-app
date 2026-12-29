const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure picker without its service imports.
function loadPicker() {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src/services/studioFallbackService.js'), 'utf8')
    .replace(/^import[\s\S]*?;$/gm, '')
    .replace(/^export\s+/gm, '');
  return new Function(
    'searchTracks', 'cleanArtistName', 'logEvent', 'pickLargestArtworkUrl',
    `${source}; return { pickStudioAudioCandidate };`,
  )(
    async () => ({ tracks: [] }),
    (value) => String(value || '').replace(/^Categoria\s+/i, '').trim(),
    () => {},
    (track) => track?.artworkUrl || null,
  );
}

const { pickStudioAudioCandidate } = loadPicker();
const clip = {
  videoId: 'JqwPCzJnYyY', title: 'MEGAVERSE', artist: 'Stray Kids',
  durationSeconds: 245,
};
const atv = (overrides = {}) => ({
  videoId: 'AAAAAAAAAAA', title: 'MEGAVERSE', artist: 'Stray Kids',
  musicVideoType: 'MUSIC_VIDEO_TYPE_ATV', durationSeconds: 200,
  ...overrides,
});

test('failed clip picks studio ATV with a different id (MEGAVERSE)', () => {
  const found = pickStudioAudioCandidate([
    atv({ videoId: 'JqwPCzJnYyY' }), // the clip itself never qualifies
    atv({ musicVideoType: 'MUSIC_VIDEO_TYPE_OMV', videoId: 'BBBBBBBBBBB' }),
    atv(),
  ], clip);
  assert.equal(found.videoId, 'AAAAAAAAAAA');
  assert.notEqual(found.videoId, clip.videoId);
});

test('exact title+artist only: remix/live/cover/other artist rejected', () => {
  assert.equal(pickStudioAudioCandidate([
    atv({ title: 'MEGAVERSE (Remix)' }),
    atv({ title: 'MEGAVERSE Live', videoId: 'BBBBBBBBBBB' }),
    atv({ artist: 'Outro Grupo', videoId: 'CCCCCCCCCCC' }),
    atv({ title: 'MEGAVERSE 2', videoId: 'DDDDDDDDDDD' }),
  ], clip), null);
  // Packaging on the clip title still matches the studio title.
  assert.equal(pickStudioAudioCandidate([atv()],
    { ...clip, title: 'MEGAVERSE (Official Video)' }).videoId, 'AAAAAAAAAAA');
});

test('absurd duration divergence is another recording', () => {
  assert.equal(pickStudioAudioCandidate(
    [atv({ durationSeconds: 400 })], clip), null);
  assert.equal(pickStudioAudioCandidate(
    [atv({ durationSeconds: 60 })], clip), null);
  assert.ok(pickStudioAudioCandidate(
    [atv({ durationSeconds: 190 })], clip));
});

test('search trigger is only the failed-clip fallback paths', () => {
  const playback = fs.readFileSync(path.join(
    __dirname, '..', 'src/screens/player/usePlayerPlayback.js'), 'utf8');
  const calls = playback.match(/findStudioAudioForFailedClip\(/g) || [];
  assert.equal(calls.length, 3,
    'load-failure + died-after-load + breaker-converted settle only');
  assert.match(playback, /needsStudioSearch/);
  assert.match(playback, /!officialAudioCounterpart\(track\)/);
  const service = fs.readFileSync(path.join(
    __dirname, '..', 'src/services/studioFallbackService.js'), 'utf8');
  assert.match(service, /type: 'music'/);
  assert.match(service, /personalized: false/);
});
