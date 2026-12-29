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
  + ' trackCounterpart, officialClipCounterpart, officialAudioCounterpart, audioClipSegmentMap,'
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
  // Counterpart only: no clip search exists to fall back to, and an
  // excluded counterpart never triggers another search.
  assert.match(audioSource, /official\.videoId !== options\?\.excludedVideoId/);
  assert.doesNotMatch(audioSource, /searchClips|searchTracks|allowLocalSearch/);
  // Prefetch resolves through the same counterpart-only path.
  const prefetch = read('src/services/prefetchService.js');
  assert.match(prefetch, /resolveVideoSource\(track\)/);
  assert.doesNotMatch(prefetch, /allowLocalSearch/);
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

test('clip availability: counterpart or own OMV identity, else no button', () => {
  // ATV slot with OMV counterpart: button shows.
  assert.equal(sync.clipAvailability(TRACK), 'available');
  assert.equal(sync.showMediaToggle(TRACK, 'audio'), true);
  // OMV slot with ATV counterpart: pair known, button shows.
  const omvSlot = {
    videoId: 'bbbbbbbbbbb', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    counterpart: { videoId: 'aaaaaaaaaaa',
      musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
  };
  assert.equal(sync.clipAvailability(omvSlot), 'available');
  assert.equal(sync.showMediaToggle(omvSlot, 'audio'), true);
  // OMV slot without a delivered counterpart is its own clip.
  assert.equal(sync.clipAvailability(
    { videoId: 'eeeeeeeeeee', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' }),
  'available');
  // No counterpart delivered -- authoritative absence, no session,
  // playlist or plain search alike: no button, nothing searched.
  for (const track of [
    { videoId: 'ccccccccccc', counterpartAbsent: true,
      counterpartAbsentAuthoritative: true },
    { videoId: 'ccccccccccc', counterpartAbsent: true },
    { videoId: 'ddddddddddd' },
    null,
  ]) {
    assert.equal(sync.clipAvailability(track), 'unavailable');
    assert.equal(sync.showMediaToggle(track, 'audio'), false);
    // Back to audio always shows in video mode.
    assert.equal(sync.showMediaToggle(track, 'video'), true);
  }
});

test('audio counterpart and normalized segmentMap (OMV slot)', () => {
  const omvSlot = {
    videoId: 'bbbbbbbbbbb', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    duration: 181,
    counterpart: {
      videoId: 'aaaaaaaaaaa', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
      durationMs: 154000,
      // Delivered orientation: primary = clip, counterpart = audio.
      segmentMap: MAP.map((segment) => ({
        primaryStartMs: segment.counterpartStartMs,
        counterpartStartMs: segment.primaryStartMs,
        durationMs: segment.durationMs,
      })),
    },
  };
  assert.equal(sync.officialAudioCounterpart(omvSlot).videoId,
    'aaaaaaaaaaa');
  assert.equal(sync.officialClipCounterpart(omvSlot), null);
  // Normalized map reads exactly like the ATV slot's map.
  assert.deepEqual(sync.audioClipSegmentMap(omvSlot), MAP);
  assert.deepEqual(sync.audioClipSegmentMap(TRACK), MAP);
  assert.equal(sync.audioClipSegmentMap({ videoId: 'ccccccccccc' }), null);
  // Audio 42s -> clip 48.394s in both orientations.
  assert.equal(sync.translateSegmentPositionMs(
    42000, sync.audioClipSegmentMap(omvSlot), 'primary'), 48394);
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
  assert.match(player, /clipToggleVisible\(toggleTrack, mediaType\)/);
  assert.doesNotMatch(player, /probeClipAvailability|clipProbe/);
  const recommendations = read('src/services/recommendationService.js');
  // Authoritative only on a proven account page that delivered
  // counterparts for other slots.
  assert.match(recommendations, /pageSource === 'web-account'/);
  assert.match(recommendations, /pageCounterparts > 0/);
  assert.match(recommendations, /counterpartAbsentAuthoritative: true/);
  const prefetch = read('src/services/prefetchService.js');
  assert.match(prefetch, /unavailableReason: 'no-counterpart'/);
  // Windows remux-skip is NOT "no videoclip" and must not hide it.
  assert.match(prefetch, /unavailableReason: 'prefetch-remux-skipped'/);
});

test('no background version search anywhere behind the flip', () => {
  const audio = read('src/services/audioSourceService.js');
  assert.doesNotMatch(audio,
    /searchTracks|searchClips|isLocalInnerTubeAvailable|videoCache|videoUnavailable/);
  assert.match(audio, /fallbackReason: 'no-counterpart'/);
  assert.match(audio, /counterpart: false/);
  const player = read('src/screens/Player.js');
  assert.doesNotMatch(player, /probeClipAvailability|hasKnownNoOfficialVideo/);
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.doesNotMatch(playback,
    /allowLocalSearch|Tentando outro videoclipe/);
  const prefetch = read('src/services/prefetchService.js');
  assert.match(prefetch, /fallbackReason === 'no-counterpart'/);
  assert.doesNotMatch(prefetch, /VIDEO_SEARCH_INCONCLUSIVE/);
  const stream = read('src/services/streamService.js');
  assert.doesNotMatch(stream, /allowLocalSearch/);
  // Explicit Clipes search stays: user search on regular YouTube.
  const search = read('src/screens/Search.js');
  assert.match(search, /searchTracks\(trimmedQuery/);
});

test('no-clip flip is a notice, audio preserved, seed absence in queue', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /não tem videoclipe oficial/);
  assert.match(playback, /STREAM_VIDEO_SEARCH_ERROR/);
  assert.match(playback,
    /diagnostic\.code === 'STREAM_VIDEO_NOT_FOUND'[\s\S]*setError\(diagnostic\.message\)/);
  // A clip failure recovered into audio is a short auto-dismissing
  // notice, never the full red diagnostic box over working audio
  // (Davi kept seeing the same 403 wall after updating; the bundle
  // was current, the box was by design). Diagnostic goes to the log.
  assert.match(playback, /showRecoveredVideoFallback\(diagnostic, clipAudioOnly, attempts\)/);
  // All three recovered paths: preserved audio, restored audio and
  // error-after-load fallback. A fourth showPlaybackDiagnostic on a
  // recovered path would bring the red box back.
  assert.equal(
    (playback.match(/showRecoveredVideoFallback\(/g) || []).length, 3,
    'three recovered-fallback call sites');
  assert.match(playback, /Videoclipe indisponível agora; tocando a versão de áudio\./);
  assert.doesNotMatch(playback,
    /showPlaybackDiagnostic\(withRetryContext\(\s*clipAudioOnly/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  assert.match(queue, /absentAuthoritative = false/);
  assert.match(queue, /counterpartAbsentAuthoritative: true/);
  assert.match(queue, /seedCounterpartAbsentAuthoritative\)/);
});
