const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

// Load the pure ESM util without a bundler (same pattern as
// playback-clock).
const source = fs.readFileSync(
  path.join(__dirname, '..', 'src/utils/counterpartSync.js'), 'utf8')
  .replace(/^export\s+/gm, '');
const sync = new Function(
  `${source}; return { sanitizeSegmentMap, sanitizeCounterpart,`
  + ' trackCounterpart, officialClipCounterpart,'
  + ' translateSegmentPosition, translateSegmentPositionMs, clipAvailability, showMediaToggle };',
)();
const read = (relative) => fs.readFileSync(
  path.join(__dirname, '..', relative), 'utf8');
const readWindows = (relative) => fs.readFileSync(
  path.join(__dirname, '..', '..', 'LomaTunes-app-for-Windows', relative),
  'utf8');

// Synthetic map with the captured shape: 6.394s clip intro, an extra
// scene between the segments, outro after the shared music ends.
const MAP = [
  { primaryStartMs: 0, counterpartStartMs: 6394, durationMs: 45106 },
  { primaryStartMs: 45107, counterpartStartMs: 58033, durationMs: 106967 },
];
const TRACK = {
  videoId: 'aaaaaaaaaaa',
  musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
  duration: 154,
  counterpart: {
    videoId: 'bbbbbbbbbbb',
    musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    durationMs: 181000,
    segmentMap: MAP,
  },
};

test('translate audio -> clip inside segments, exact boundaries', () => {
  assert.equal(sync.translateSegmentPositionMs(0, MAP, 'primary'), 6394);
  assert.equal(sync.translateSegmentPositionMs(42000, MAP, 'primary'), 48394);
  assert.equal(sync.translateSegmentPositionMs(45106, MAP, 'primary'), 51500);
  assert.equal(sync.translateSegmentPositionMs(45107, MAP, 'primary'), 58033);
  assert.equal(sync.translateSegmentPositionMs(60000, MAP, 'primary'), 72926);
  assert.equal(
    sync.translateSegmentPositionMs(152074, MAP, 'primary'), 165000);
});

test('translate clip -> audio inside segments', () => {
  assert.equal(
    sync.translateSegmentPositionMs(6394, MAP, 'counterpart'), 0);
  assert.equal(
    sync.translateSegmentPositionMs(30000, MAP, 'counterpart'), 23606);
  assert.equal(
    sync.translateSegmentPositionMs(58033, MAP, 'counterpart'), 45107);
  assert.equal(
    sync.translateSegmentPositionMs(165000, MAP, 'counterpart'), 152074);
});

test('intro, extra scene and outro policy never skips music', () => {
  // Clip intro: flipping back lands at the audio start.
  assert.deepEqual(
    sync.translateSegmentPosition(3000, MAP, 'counterpart'),
    { positionMs: 0, region: 'before', segmentIndex: 0 });
  // Extra scene between segments: clamp to the last shared point.
  assert.deepEqual(
    sync.translateSegmentPosition(55000, MAP, 'counterpart'),
    { positionMs: 45106, region: 'gap', segmentIndex: 0 });
  // Outro: keep the distance past the shared music, but the flip
  // cannot finish the audio by itself (duration - 1s cap).
  assert.equal(
    sync.translateSegmentPositionMs(175000, MAP, 'counterpart',
      { targetDurationMs: 154000 }),
    153000);
  assert.equal(
    sync.translateSegmentPosition(175000, MAP, 'counterpart').region,
    'after');
  // Audio past the map keeps its distance into the clip outro.
  assert.equal(
    sync.translateSegmentPositionMs(154000, MAP, 'primary',
      { targetDurationMs: 181000 }),
    166926);
});

test('replay margin stays inside the segment', () => {
  // Just after the extra scene: replay must not drop back into it.
  assert.equal(
    sync.translateSegmentPositionMs(46000, MAP, 'primary',
      { replayMs: 2000 }),
    58033);
  assert.equal(
    sync.translateSegmentPositionMs(42000, MAP, 'primary',
      { replayMs: 2000 }),
    46394);
});

test('invalid or absent maps fall back (null), never guess', () => {
  assert.equal(sync.translateSegmentPositionMs(1000, null, 'primary'), null);
  assert.equal(sync.translateSegmentPositionMs(1000, [], 'primary'), null);
  assert.equal(sync.sanitizeSegmentMap([
    { primaryStartMs: 0, counterpartStartMs: 0, durationMs: 60000 },
    { primaryStartMs: 30000, counterpartStartMs: 60000, durationMs: 60000 },
  ]), null);
  assert.equal(sync.sanitizeSegmentMap([
    { primaryStartMs: -1, counterpartStartMs: 0, durationMs: 1000 },
  ]), null);
  assert.equal(sync.sanitizeSegmentMap([
    { primaryStartMs: 0, counterpartStartMs: 0, durationMs: 0 },
  ]), null);
});

test('counterpart validation: OMV clip only, never the track itself', () => {
  assert.equal(sync.officialClipCounterpart(TRACK).videoId, 'bbbbbbbbbbb');
  // No counterpart (no session / imported playlist): plain fallback.
  assert.equal(sync.officialClipCounterpart({ videoId: 'aaaaaaaaaaa' }), null);
  assert.equal(sync.officialClipCounterpart(null), null);
  // An ATV counterpart is the studio audio of a clip slot, not a clip.
  assert.equal(sync.officialClipCounterpart({
    videoId: 'bbbbbbbbbbb',
    musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    counterpart: { videoId: 'aaaaaaaaaaa', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
  }), null);
  // Self-pair and malformed ids are rejected.
  assert.equal(sync.sanitizeCounterpart(
    { videoId: 'aaaaaaaaaaa' }, 'aaaaaaaaaaa'), null);
  assert.equal(sync.sanitizeCounterpart({ videoId: 'nope' }), null);
  // Counterpart without a usable map still identifies the clip.
  const noMap = sync.officialClipCounterpart({
    ...TRACK,
    counterpart: { ...TRACK.counterpart, segmentMap: [{ bad: true }] },
  });
  assert.equal(noMap.videoId, 'bbbbbbbbbbb');
  assert.equal(noMap.segmentMap, null);
});

test('wiring: bridges preserve counterpart, flip uses it first', () => {
  const androidBridge = read('src/native/YtDlpBridge.js');
  const windowsBridge = readWindows('src/adapters/YtDlpBridge.windows.js');
  for (const bridge of [androidBridge, windowsBridge]) {
    assert.match(bridge, /sanitizeCounterpart\(\s*track\?\.counterpart/);
    assert.match(bridge, /counterpartCount/);
    assert.match(bridge, /segmentMapCount/);
  }
  const audioSource = read('src/services/audioSourceService.js');
  // Counterpart resolves before cache/search; excluded retry falls back.
  const officialAt = audioSource.indexOf('getOfficialCounterpartVideoSource(track)');
  const searchAt = audioSource.indexOf('await searchClips({');
  assert.ok(officialAt > 0 && searchAt > officialAt);
  assert.match(audioSource, /official\.videoId !== excludedVideoId/);
  // Prefetch resolves through the same counterpart-first path.
  const prefetch = read('src/services/prefetchService.js');
  assert.match(prefetch, /resolveVideoSource\(track, \{ allowLocalSearch: true \}\)/);
  assert.match(prefetch, /'720p'/);
});

test('wiring: flip translation, seed merge and lyrics clock', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /translateSegmentPositionMs\(/);
  assert.match(playback, /videoResolution\.videoId === pendingSeek\.counterpartVideoId/);
  assert.match(playback, /kind === 'counterpart'/);
  const recommendations = read('src/services/recommendationService.js');
  assert.match(recommendations, /seedCounterpart/);
  assert.match(recommendations, /counterpartCount: a\.counterpartCount/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  assert.match(queue, /withSeedCounterpart/);
  assert.match(queue, /onSeedCounterpart/);
  const player = read('src/screens/Player.js');
  assert.match(player, /lyricsSegmentMap/);
  assert.match(player, /region === 'inside'/);
  assert.match(player, /onSeedCounterpart:/);
  // Queue snapshot is profile-keyed and spreads track fields, so the
  // counterpart rides along without leaking across profiles.
  const session = read('src/services/playerQueueSession.js');
  assert.match(session, /snapshots\.set\(id/);
  assert.match(session, /cleanTrackArtistFields\(track\)/);
});

test('clip availability: available / authoritative absent / unknown', () => {
  // Counterpart present: button shows.
  assert.equal(sync.clipAvailability(TRACK), 'available');
  assert.equal(sync.showMediaToggle(TRACK, 'audio'), true);
  // Authoritative absence (proven account queue slot): hide.
  const absent = { videoId: 'ccccccccccc', counterpartAbsent: true,
    counterpartAbsentAuthoritative: true };
  assert.equal(sync.clipAvailability(absent), 'unavailable');
  assert.equal(sync.showMediaToggle(absent, 'audio'), false);
  // Absence without authority (no session/playlist/search): unknown,
  // button stays and the search fallback resolves on click.
  const unknown = { videoId: 'ccccccccccc', counterpartAbsent: true };
  assert.equal(sync.clipAvailability(unknown), 'unknown');
  assert.equal(sync.showMediaToggle(unknown, 'audio'), true);
  assert.equal(sync.showMediaToggle({ videoId: 'ddddddddddd' }, 'audio'), true);
  // Completed search found no clip: hide for that track.
  assert.equal(sync.showMediaToggle(unknown, 'audio',
    { searchUnavailable: true }), false);
  // Resolved clip wins over a stale unavailable flag.
  assert.equal(sync.clipAvailability(absent,
    { resolvedVideo: true }), 'available');
  // Back to audio always shows, even when unavailable.
  assert.equal(sync.showMediaToggle(absent, 'video'), true);
  // Track change: availability is per track, nothing leaks.
  assert.equal(sync.showMediaToggle(TRACK, 'audio'), true);
  assert.equal(sync.showMediaToggle(absent, 'audio'), false);
  assert.equal(sync.showMediaToggle(unknown, 'audio'), true);
});

test('wiring: availability rule reaches every flip surface', () => {
  const controls = read('src/components/PlayerControls.js');
  assert.match(controls, /showMediaToggle \|\| mediaType === 'video'/);
  for (const view of [
    'src/screens/player/PlayerAudioView.js',
    'src/screens/player/PlayerVideoView.js',
  ]) {
    assert.match(read(view), /showMediaToggle=\{showMediaToggle\}/);
  }
  for (const view of [
    'src/adapters/PlayerAudioView.windows.js',
    'src/adapters/PlayerVideoView.windows.js',
  ]) {
    assert.match(readWindows(view), /showMediaToggle=\{showMediaToggle\}/);
  }
  const player = read('src/screens/Player.js');
  assert.match(player, /clipToggleVisible\(currentTrack, mediaType/);
  assert.match(player, /no-official-video/);
  const recommendations = read('src/services/recommendationService.js');
  // Authoritative only on a proven account page that delivered
  // counterparts for other slots.
  assert.match(recommendations, /pageSource === 'web-account'/);
  assert.match(recommendations, /pageCounterparts > 0/);
  assert.match(recommendations, /counterpartAbsentAuthoritative: true/);
  const prefetch = read('src/services/prefetchService.js');
  assert.match(prefetch, /unavailableReason: 'no-official-video'/);
  // Windows remux-skip is NOT "no videoclip" and must not hide it.
  assert.match(prefetch, /unavailableReason: 'prefetch-remux-skipped'/);
});

test('current track probe: unknown resolves in background, no extraction', () => {
  const player = read('src/screens/Player.js');
  assert.match(player, /probeClipAvailability\(trackSnapshot\)/);
  assert.match(player, /counterpartAbsentAuthoritative === true/);
  assert.match(player, /clipProbeKeyRef/);
  const audio = read('src/services/audioSourceService.js');
  assert.match(audio, /export async function probeClipAvailability/);
  // Probe is identification only: it must not extract/download.
  const probe = audio.slice(audio.indexOf('probeClipAvailability'));
  assert.doesNotMatch(probe, /getStreamUrl|download|remux/i);
});

test('inconclusive search never proves absence', () => {
  const audio = read('src/services/audioSourceService.js');
  assert.match(audio, /answeredWithCandidates/);
  assert.match(audio, /conclusive[\s\S]*no-official-video[\s\S]*video-search-error/);
  assert.match(audio, /if \(conclusive && cacheKey\)/);
  assert.match(audio, /NEGATIVE_TTL_MS/);
  const prefetch = read('src/services/prefetchService.js');
  assert.match(prefetch,
    /fallbackReason === 'no-official-video'/);
  assert.match(prefetch, /VIDEO_SEARCH_INCONCLUSIVE/);
});

test('no-clip flip is a notice, audio preserved, seed absence in queue', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /não tem videoclipe oficial/);
  assert.match(playback, /STREAM_VIDEO_SEARCH_ERROR/);
  assert.match(playback,
    /diagnostic\.code === 'STREAM_VIDEO_NOT_FOUND'[\s\S]*setError\(diagnostic\.message\)/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  assert.match(queue, /absentAuthoritative = false/);
  assert.match(queue, /counterpartAbsentAuthoritative: true/);
  assert.match(queue, /seedCounterpartAbsentAuthoritative\)/);
});
