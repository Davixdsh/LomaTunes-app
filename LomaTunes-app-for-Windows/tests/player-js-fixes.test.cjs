// Behavioral tests for the JS player fixes: the modules under
// test are imported/loaded and exercised, not regex-matched
// (source checks only where React/RN prevents importing, at the
// bottom).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const logic = require('../src/adapters/playerLogic.cjs');

const root = path.join(__dirname, '..');
const repo = path.join(root, '..');
const read = (base, p) => fs.readFileSync(path.join(base, p), 'utf8');

function loadStreamMetadataWindows() {
  const artist = read(repo,
    'LomaTunes-app-for-Android/src/services/artistService.js')
    .replace(/^export\s+default\s+/gm, 'const __artistDefault = ')
    .replace(/^export\s+/gm, '');
  const src = artist + '\n' + read(root, 'src/adapters/streamMetadata.windows.js')
    .replace(/^import[^;]+;\s*$/m, '')
    .replace(/^export\s+/gm, '');
  return new Function(
    `${src}; return {createPlaybackSource, parseDurationMs, sameVideoUri};`)();
}

function loadCounterpartSync() {
  const src = read(repo, 'LomaTunes-app-for-Android/src/utils/counterpartSync.js')
    .replace(/^export\s+/gm, '');
  return new Function(
    `${src}; return {sanitizeSegmentMap, translateSegmentPositionMs,
      clampTimelinePositionMs, audioClipSegmentMap,
      officialClipCounterpart};`)();
}

function loadPlaybackHelpers() {
  const meta = loadStreamMetadataWindows();
  const sync = loadCounterpartSync();
  const src = read(repo,
    'LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js')
    .replace(/^import[\s\S]*?;\s*$/gm, '')
    .replace(/^export\s+default\s+function/gm, 'function')
    .replace(/^export\s+function/gm, 'function');
  const getHttpStatus = (error) => {
    const direct = Number(error?.httpStatus ?? error?.diagnostic?.httpStatus);
    return [400, 401, 403, 404, 408, 410, 416, 429, 500, 502, 503]
      .includes(direct) ? direct : null;
  };
  return new Function(
    'getHttpStatus', 'sameVideoUri', 'clampTimelinePositionMs',
    `${src}; return {isWindowsVideoRecoveryError,
      buildPrefetchedVideoStream, videoQualityLogDetail,
      clampSeekTargetMs};`,
  )(getHttpStatus, meta.sameVideoUri, sync.clampTimelinePositionMs);
}

const codeOf = (fn) => {
  try { fn(); } catch (error) { return error.code; }
  return null;
};

test('codec guard: no-audio/no-video and avc-only mime are rejected', () => {
  const {buildLoadRequest} = logic;
  for (const source of [
    {uri: 'https://cdn.example/v.mp4', ext: 'mp4',
      format: {vcodec: 'avc1.640028', acodec: 'none'}},
    {uri: 'https://cdn.example/v.mp4', ext: 'mp4', vcodec: 'none',
      acodec: 'mp4a.40.2'},
    {uri: 'https://cdn.example/videoplayback',
      mimeType: 'video/mp4; codecs="avc1.640028"'},
    {uri: 'https://cdn.example/videoplayback',
      mimeType: 'video/mp4; codecs="mp4a.40.2"'},
    {uri: 'https://cdn.example/v.mp4', ext: '.webm'},
  ]) {
    assert.equal(codeOf(() => buildLoadRequest(source, {}, 'video')),
      'STREAM_INCOMPATIBLE_FORMAT', JSON.stringify(source));
  }
  // Muxed MP4 with dotted ext and unknown-metadata signed URL pass.
  assert.equal(buildLoadRequest(
    {uri: 'https://cdn.example/v.mp4', ext: '.MP4',
      format: {vcodec: 'avc1.640028', acodec: 'mp4a.40.2'}},
    {}, 'video').ext, 'mp4');
  assert.equal(buildLoadRequest(
    {uri: 'https://cdn.example/videoplayback?expire=1'}, {}, 'video')
    .mediaType, 'video');
  // Declared no-audio is not studio audio either.
  assert.equal(codeOf(() => buildLoadRequest(
    {uri: 'https://cdn.example/a.m4a', acodec: 'none'}, {}, 'audio')),
  'STREAM_INCOMPATIBLE_FORMAT');
});

test('page URLs and plain http never reach the native player', () => {
  const {buildLoadRequest, assertPlayableMediaUrl} = logic;
  for (const uri of [
    'https://www.youtube.com/watch?v=abcdefghijk',
    'https://music.youtube.com/watch?v=abcdefghijk',
    'https://www.youtube.com/shorts/abcdefghijk',
    'https://www.youtube.com/live/abcdefghijk',
    'https://www.youtube.com/embed/abcdefghijk',
    'https://youtu.be/abcdefghijk',
    'https://a.b.youtube.com/watch?v=abcdefghijk',
    'https://www.youtube.com:443/watch?v=abcdefghijk',
    'http://cdn.example/v.mp4',
    'http://www.youtube.com/watch?v=abcdefghijk',
    '', 'not a url',
  ]) {
    assert.equal(codeOf(() => buildLoadRequest({uri}, {}, 'video')),
      'STREAM_INVALID_MEDIA_URL', uri);
  }
  for (const uri of [
    'https://cdn.example/videoplayback?expire=1',
    'file:///C:/cache/clip.mp4',
    'C:\\cache\\clip.mp4',
    'http://127.0.0.1:8080/clip.mp4',
  ]) {
    assert.equal(assertPlayableMediaUrl(uri), uri);
  }
});

test('load request preserves codec/quality metadata and clamps timeline', () => {
  const req = logic.buildLoadRequest({
    uri: 'https://cdn.example/videoplayback',
    ext: 'mp4', quality: '1080p', format_id: '137+140',
    format: {vcodec: 'avc1.640028', acodec: 'mp4a.40.2',
      width: 1920, height: 1080, fps: 30},
    durationMillis: 200000,
  }, {positionMillis: 250000, volume: 2, rate: 0,
    progressUpdateIntervalMillis: 50}, 'video');
  assert.equal(req.vcodec, 'avc1.640028');
  assert.equal(req.acodec, 'mp4a.40.2');
  assert.equal(req.width, 1920);
  assert.equal(req.height, 1080);
  assert.equal(req.quality, '1080p');
  assert.equal(req.formatId, '137+140');
  assert.equal(req.positionMs, 200000);
  assert.equal(req.volume, 1);
  assert.equal(req.rate, 1);
  assert.equal(req.progressUpdateIntervalMillis, 50);
  assert.equal(logic.clampProgressUpdateIntervalMillis(1), 50);
  assert.equal(logic.clampProgressUpdateIntervalMillis(99999), 5000);
  assert.equal(logic.clampProgressUpdateIntervalMillis(0, 1000), 1000);
  const noSeek = logic.buildLoadRequest(
    {uri: 'https://cdn.example/a.m4a'}, {positionMillis: -5}, 'audio');
  assert.equal(noSeek.positionMs, -1);
});

test('normalizeStatus clamps position/duration/volume to the timeline', () => {
  const s = logic.normalizeStatus({
    isLoaded: true, isPlaying: true, positionMillis: 250000,
    durationMillis: 200000, playableDurationMillis: 300000,
    volume: 2, rate: -1, videoWidth: -3, httpStatus: -1,
  });
  assert.equal(s.positionMillis, 200000);
  assert.equal(s.playableDurationMillis, 200000);
  assert.equal(s.volume, 1);
  assert.equal(s.rate, 1);
  assert.equal(s.videoWidth, 0);
  assert.equal(s.httpStatus, 0);
  const negative = logic.normalizeStatus(
    {isLoaded: true, positionMillis: -100, durationMillis: -5});
  assert.equal(negative.positionMillis, 0);
  assert.equal(negative.durationMillis, 0);
});

test('dispatch gate: signature covers volume/error, finish re-arms', () => {
  const gate = logic.createStatusDispatchGate();
  const base = logic.normalizeStatus({
    isLoaded: true, isPlaying: true, positionMillis: 1000,
    durationMillis: 200000, volume: 0.5,
  });
  assert.ok(gate.accept(base, 7));
  assert.equal(gate.accept({...base}, 7), null, 'identical repeat dropped');
  assert.ok(gate.accept({...base, volume: 0.8}, 7),
    'volume-only change is dispatched');
  assert.ok(gate.accept({...base, volume: 0.8, isMuted: true}, 7));
  const error = {...base, isLoaded: false, isPlaying: false,
    error: 'recusado', errorCode: 'WEBVIDEO_DECODE_ERROR', httpStatus: 403};
  assert.ok(gate.accept(error, 7), 'error change is dispatched');
  // Finish once per generation; pause/resume at the end (position
  // still at the duration) never re-reports it.
  const finish = {...base, positionMillis: 200000, isPlaying: false,
    didJustFinish: true};
  assert.equal(gate.accept(finish, 7).didJustFinish, true);
  assert.equal(gate.accept(finish, 7, true).didJustFinish, false);
  assert.equal(gate.accept({...finish, isPlaying: true}, 7, true)
    .didJustFinish, false);
  // Seeking back inside the track re-arms: a replay can finish.
  gate.noteSeek(7, 0, 200000);
  assert.equal(gate.accept(finish, 7, true).didJustFinish, true);
  // An explicit seek into the last 3s (or to the end) also
  // re-arms unconditionally for the matching generation; a
  // seek noted for another generation does not.
  gate.noteSeek(9, 199000, 200000);
  assert.equal(gate.accept(finish, 7, true).didJustFinish, false);
  gate.noteSeek(7, 199000, 200000);
  assert.equal(gate.accept(finish, 7, true).didJustFinish, true);
  // Playing back inside the track also re-arms.
  gate.accept({...base, positionMillis: 5000}, 7);
  assert.equal(gate.accept(finish, 7, true).didJustFinish, true);
  // A new generation finishes independently.
  assert.equal(gate.accept(finish, 8, true).didJustFinish, true);
});

test('videoErrorPayload preserves code/diagnostic/native evidence', () => {
  const diagnostic = {code: 'FFMPEG_REMUX_FAILED', stage: 'remux',
    httpStatus: 0, nativeLog: 'ffmpeg exit 1'};
  const payload = logic.videoErrorPayload({
    error: 'remux falhou', errorCode: 'FFMPEG_REMUX_FAILED',
    diagnostic, nativeLog: 'ffmpeg exit 1', nativeHr: -2147467259,
  });
  assert.equal(payload.code, 'FFMPEG_REMUX_FAILED');
  assert.equal(payload.errorCode, 'FFMPEG_REMUX_FAILED');
  assert.equal(payload.diagnostic, diagnostic);
  assert.equal(payload.stage, 'remux');
  assert.equal(payload.nativeHr, -2147467259);
  assert.equal(logic.errorNotificationKey(payload),
    logic.errorNotificationKey(logic.videoErrorPayload({
      error: 'remux falhou', errorCode: 'FFMPEG_REMUX_FAILED'})));
});

test('streamMetadata: guard, preserved metadata, duration, same uri', () => {
  const meta = loadStreamMetadataWindows();
  const source = meta.createPlaybackSource({
    url: 'https://cdn.example/videoplayback',
    quality: '1080p', format_id: '137+140',
    format: {ext: '.mp4', vcodec: 'avc1.640028', acodec: 'mp4a.40.2',
      width: 1920, height: 1080, mime_type: 'video/mp4'},
  }, 'video', {title: 'T', artist: 'A'});
  assert.equal(source.vcodec, 'avc1.640028');
  assert.equal(source.acodec, 'mp4a.40.2');
  assert.equal(source.height, 1080);
  assert.equal(source.quality, '1080p');
  assert.equal(source.formatId, '137+140');
  for (const [stream, type, code] of [
    [{url: 'https://cdn.example/v.mp4', acodec: 'none',
      vcodec: 'avc1'}, 'video', 'STREAM_INCOMPATIBLE_FORMAT'],
    [{url: 'https://cdn.example/v.mp4',
      format: {vcodec: 'none', acodec: 'mp4a'}}, 'video',
      'STREAM_INCOMPATIBLE_FORMAT'],
    [{url: 'https://cdn.example/videoplayback',
      mimeType: 'video/mp4; codecs="avc1.640028"'}, 'video',
      'STREAM_INCOMPATIBLE_FORMAT'],
    [{url: 'https://www.youtube.com/shorts/abcdefghijk'}, 'video',
      'STREAM_INVALID_MEDIA_URL'],
    [{url: 'http://cdn.example/a.m4a'}, 'audio',
      'STREAM_INVALID_MEDIA_URL'],
    [{url: 'https://cdn.example/a.m4a', format: {acodec: 'none'}},
      'audio', 'STREAM_INCOMPATIBLE_FORMAT'],
  ]) {
    assert.equal(codeOf(() => meta.createPlaybackSource(stream, type)),
      code, JSON.stringify(stream));
  }
  assert.equal(meta.parseDurationMs('3:45'), 225000);
  assert.equal(meta.parseDurationMs('3:75'), 0);
  assert.equal(meta.parseDurationMs('1:02:03'), 3723000);
  assert.equal(meta.sameVideoUri(
    'https://www.youtube.com/shorts/abcdefghijk',
    'https://music.youtube.com/watch?v=abcdefghijk'), true);
  assert.equal(meta.sameVideoUri(
    'https://youtu.be/abcdefghijkX',
    'https://www.youtube.com/watch?v=abcdefghijk'), false);
});

test('in-flow DASH clip (real 0.4.82 formats) passes every JS guard', () => {
  // Fixture from real extraction 2026-12-29: DIVINE E8i32NXMxnc
  // visionos 137+140 1920x818 avc1.640028+aac and Social Path
  // M0c04xfBtyc 137+140 1920x1080; Python returns dash-stream
  // protocol "dash" ext "mpd" mime application/dash+xml. The
  // Windows streamMetadata guard rejected exactly this shape, so
  // every clip died STREAM_INCOMPATIBLE_FORMAT before the player.
  const meta = loadStreamMetadataWindows();
  const dashResult = (width, height) => ({
    success: true, preparation: 'dash-stream', protocol: 'dash',
    ext: 'mpd', playback_ext: 'mpd', container: 'mpd',
    mime_type: 'application/dash+xml',
    mimeType: 'application/dash+xml',
    url: 'https://lomatunes-video.local/manifest.mpd',
    dashManifest: '<MPD></MPD>',
    dashVideoUrl: 'https://rr1.googlevideo.com/videoplayback?itag=137',
    dashAudioUrl: 'https://rr1.googlevideo.com/videoplayback?itag=140',
    dashVideoHeaders: {'User-Agent': 'visionos'},
    dashAudioHeaders: {'User-Agent': 'visionos'},
    format_id: '137+140', width, height, fps: 24,
    vcodec: 'avc1.640028', acodec: 'aac',
    codecs: 'avc1.640028,mp4a.40.2', duration: 187,
    clipRoute: 'anonymous-token',
  });
  for (const [width, height] of [[1920, 818], [1920, 1080],
    [1280, 544], [1280, 720]]) {
    const result = dashResult(width, height);
    // mediaService validation shape: {...result, format: result}.
    meta.createPlaybackSource({...result, format: result}, 'video');
    const source = meta.createPlaybackSource(result, 'video',
      {title: 'DIVINE', artist: 'Stray Kids'});
    assert.equal(source.ext, 'mpd');
    assert.equal(source.dashManifest, '<MPD></MPD>');
    assert.equal(source.dashVideoUrl, result.dashVideoUrl);
    assert.equal(source.dashAudioUrl, result.dashAudioUrl);
    assert.equal(source.preparation, 'dash-stream');
    const request = logic.buildLoadRequest(source, {}, 'video');
    assert.equal(request.dashManifest, '<MPD></MPD>');
    assert.equal(request.preparation, 'dash-stream');
    assert.equal(request.height, height);
  }
  // Prefetched DASH keeps its sides through the rebuild.
  const helpers = loadPlaybackHelpers();
  const prefetched = helpers.buildPrefetchedVideoStream({
    ...dashResult(1920, 818),
    mediaUrl: 'https://www.youtube.com/watch?v=E8i32NXMxnc',
    format: dashResult(1920, 818),
  }, 'https://www.youtube.com/watch?v=E8i32NXMxnc');
  assert.equal(prefetched.dashManifest, '<MPD></MPD>');
  assert.ok(prefetched.dashVideoUrl && prefetched.dashAudioUrl);
  meta.createPlaybackSource(prefetched, 'video');
  // Still rejected: manifest without sides, remote .mpd alone,
  // HLS in any form, non-AVC/non-AAC DASH sides.
  for (const stream of [
    {...dashResult(1920, 1080), dashAudioUrl: ''},
    {...dashResult(1920, 1080), dashManifest: ''},
    {url: 'https://cdn.example/manifest.mpd', protocol: 'dash',
      ext: 'mpd', mimeType: 'application/dash+xml'},
    {...dashResult(1920, 1080), protocol: 'm3u8',
      mimeType: 'application/vnd.apple.mpegurl'},
    {...dashResult(1920, 1080), vcodec: 'vp09.00.40.08'},
    {...dashResult(1920, 1080), acodec: 'opus'},
    {...dashResult(1920, 1080), vcodec: 'av01.0.08M.08'},
  ]) {
    assert.equal(codeOf(() => meta.createPlaybackSource(stream, 'video')),
      'STREAM_INCOMPATIBLE_FORMAT', JSON.stringify(stream));
  }
});

test('counterpartSync: timeline clamp and segment bounds', () => {
  const sync = loadCounterpartSync();
  assert.equal(sync.clampTimelinePositionMs(5000, 800, {endMarginMs: 1000}), 0);
  assert.equal(sync.clampTimelinePositionMs(5000, 0), 5000);
  assert.equal(sync.clampTimelinePositionMs(-5, 1000), 0);
  const map = [{primaryStartMs: 0, counterpartStartMs: 6000,
    durationMs: 180000}];
  // After the last segment, a short target duration still clamps.
  assert.equal(sync.translateSegmentPositionMs(
    999999, map, 'primary', {targetDurationMs: 800}), 0);
  assert.equal(sync.translateSegmentPositionMs(
    60000, map, 'primary', {targetDurationMs: 186000}), 66000);
  // Segment running past the timeline bound is malformed.
  assert.equal(sync.sanitizeSegmentMap([
    {primaryStartMs: 86399000, counterpartStartMs: 0, durationMs: 2000},
  ]), null);
  // Swapped (OMV-primary) map comes back sorted by audio timeline.
  const swapped = sync.audioClipSegmentMap({
    videoId: 'abcdefghijk', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    counterpart: {videoId: 'bcdefghijkl',
      musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
      segmentMap: [
        {primaryStartMs: 60000, counterpartStartMs: 50000,
          durationMs: 10000},
        {primaryStartMs: 0, counterpartStartMs: 0, durationMs: 50000},
      ]},
  });
  assert.deepEqual(swapped.map((s) => s.primaryStartMs), [0, 50000]);
});

test('recovery codes: FFMPEG_*/WINDOWS_*/NETWORK retry, permanent do not', () => {
  const {isWindowsVideoRecoveryError} = loadPlaybackHelpers();
  for (const code of [
    'FFMPEG_REMUX_FAILED', 'FFMPEG_TIMEOUT', 'FFMPEG_UNAVAILABLE',
    'WINDOWS_MP4_INVALID_OUTPUT', 'WINDOWS_MP4_NOT_FOUND',
    'WINDOWS_VIDEO_STREAM_UNAVAILABLE',
    'WINDOWS_AUDIO_STREAM_UNAVAILABLE',
    'NETWORK_ERROR', 'WEBVIDEO_NETWORK_ERROR', 'WEBVIDEO_DECODE_ERROR',
    'STREAM_URL_EXPIRED', 'STREAM_TIMEOUT', 'STREAM_INCOMPATIBLE_FORMAT',
    'PLAYER_LOAD_ERROR', 'PLAYER_LOAD_TIMEOUT',
  ]) {
    assert.equal(isWindowsVideoRecoveryError({code}, {}), true, code);
    assert.equal(isWindowsVideoRecoveryError({}, {code}), true, code);
  }
  assert.equal(isWindowsVideoRecoveryError(
    {code: 'PLAYER_LOAD_ERROR', httpStatus: 403}, {}), true);
  for (const code of [
    'STREAM_VIDEO_NOT_FOUND', 'CANCELLED', 'SUPERSEDED',
    'INNERTUBE_VIDEO_UNAVAILABLE', 'STREAM_INVALID_MEDIA_URL',
  ]) {
    assert.equal(isWindowsVideoRecoveryError({code}, {}), false, code);
  }
});

test('prefetch stream preserves codecs; quality log names actual quality', () => {
  const helpers = loadPlaybackHelpers();
  const stream = helpers.buildPrefetchedVideoStream({
    url: 'https://cdn.example/videoplayback',
    mediaUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    ext: 'mp4', protocol: 'https', mimeType: 'video/mp4',
    vcodec: 'avc1.640028', acodec: 'mp4a.40.2',
    width: 1280, height: 720, quality: '720p', format_id: '22',
  }, 'https://music.youtube.com/watch?v=abcdefghijk');
  assert.equal(stream.vcodec, 'avc1.640028');
  assert.equal(stream.acodec, 'mp4a.40.2');
  assert.equal(stream.format.vcodec, 'avc1.640028');
  assert.equal(stream.quality, '720p');
  // The preserved codecs reach the Windows guard downstream.
  const meta = loadStreamMetadataWindows();
  assert.equal(meta.createPlaybackSource(stream, 'video').height, 720);
  assert.equal(codeOf(() => meta.createPlaybackSource(
    {...stream, acodec: 'none',
      format: {...stream.format, acodec: 'none'}}, 'video')),
  'STREAM_INCOMPATIBLE_FORMAT');
  assert.equal(helpers.buildPrefetchedVideoStream(
    {url: 'https://cdn.example/x',
      mediaUrl: 'https://www.youtube.com/watch?v=bcdefghijkl'},
    'https://www.youtube.com/watch?v=abcdefghijk'), null);
  assert.deepEqual(helpers.videoQualityLogDetail(stream, '1080p'), {
    targetQuality: '1080p', quality: '720p', width: 1280, height: 720,
    vcodec: 'avc1.640028', acodec: 'mp4a.40.2', ext: 'mp4',
    prefetched: true,
  });
});

test('seek clamp: unknown duration does not clamp to zero', () => {
  const {clampSeekTargetMs} = loadPlaybackHelpers();
  assert.equal(clampSeekTargetMs(60000, 0, 0), 60000);
  assert.equal(clampSeekTargetMs(60000, 0, 45000), 45000);
  assert.equal(clampSeekTargetMs(60000, 30000, 45000), 30000);
  assert.equal(clampSeekTargetMs(-100, 30000, 0), 0);
});

test('adapter/view contracts: stale catch, unmount unload, bridge retry', () => {
  // React/RN components cannot be imported in Node; these pin
  // the wiring the behavioral gate/payload tests above rely on.
  const adapter = read(root, 'src/adapters/expo-av.windows.js');
  assert.match(adapter, /\.catch\(error => \{ if \(alive\) notifyError\(error\); \}\)/);
  assert.doesNotMatch(adapter, /setSurfaceActive\(false\); if \(alive\)/);
  assert.match(adapter, /handle\.unloadAsync\(\)\.catch\(\(\) => \{\}\)/);
  assert.match(adapter, /bridgeSubscriptions\[event\]/);
  assert.doesNotMatch(adapter, /ensureEventBridge\.done/);
  assert.match(adapter, /errorNotifiedKeyRef/);
  assert.match(adapter, /progressUpdateIntervalMillis,/);
  const view = read(root, 'src/adapters/PlayerVideoView.windows.js');
  assert.match(view, /progressUpdateIntervalMillis=\{50\}/);
  assert.match(view, /isCurrentGeneration\(\)/);
  assert.match(view, /reportError\(status\)/);
  assert.match(view, /errorCode: failure\.code/);
});
