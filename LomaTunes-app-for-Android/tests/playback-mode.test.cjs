/* Behavioral tests for the videoclip identity/history/queue
 * slice (audit items 1-6, 10-11, 73-92): the pure mode/gate/
 * overlay logic is executed, history persistence runs through
 * the regression harness, and stream metadata is exercised on
 * both the Android and Windows implementations. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

function loadPure(relative, names, stubs = {}) {
  const source = read(relative)
    .replace(/^import[\s\S]*?;\s*$/gm, '')
    .replace(/^export\s+default\s+/gm, 'const __default = ')
    .replace(/^export\s+/gm, '');
  const keys = Object.keys(stubs);
  return new Function(
    ...keys,
    `${source}; return { ${names.join(', ')} };`,
  )(...keys.map((key) => stubs[key]));
}

const mode = loadPure('src/utils/playbackMode.js', [
  'isDirectClipTrack', 'recordedMediaType', 'initialMediaTypeForTrack',
  'preferredQueueMediaType', 'historyIdentityFields', 'isSpuriousFinish',
  'classifyPlaybackStatus', 'createBufferingOverlayTracker',
  'getStickyMediaType', 'setStickyMediaType', 'trackForPlaylistSave',
  'videoFallbackPositionMs', 'audioIdentityVideoId',
]);
const gateModule = loadPure('src/utils/videoLoadGate.js', [
  'createVideoLoadGate',
]);
const counterpart = loadPure('src/utils/counterpartSync.js', [
  'officialClipCounterpart', 'officialAudioCounterpart',
  'audioClipSegmentMap', 'clipAvailability', 'showMediaToggle',
  'sanitizeCounterpart',
]);

const ATV = {
  id: 'aaaaaaaaaaa', videoId: 'aaaaaaaaaaa', title: 'Song',
  artist: 'Artist', uri: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
  musicVideoType: 'MUSIC_VIDEO_TYPE_ATV', resultType: 'song',
  duration: '3:00',
  counterpart: {
    videoId: 'bbbbbbbbbbb', musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    durationMs: 200000, segmentMap: null,
  },
};
const OMV = {
  id: 'bbbbbbbbbbb', videoId: 'bbbbbbbbbbb', title: 'Song (Official Video)',
  artist: 'Artist', uri: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
  musicVideoType: 'MUSIC_VIDEO_TYPE_OMV', duration: '3:20',
};

test('clip identity opens as video; song identity as audio', () => {
  assert.equal(mode.initialMediaTypeForTrack(OMV), 'video');
  assert.equal(mode.initialMediaTypeForTrack(ATV), 'audio');
  assert.equal(mode.initialMediaTypeForTrack(
    { ...ATV, playedMediaType: 'video', clipVideoId: 'bbbbbbbbbbb' }),
  'video');
  assert.equal(mode.initialMediaTypeForTrack(ATV, 'video'), 'video');
  assert.equal(mode.isDirectClipTrack(OMV), true);
  assert.equal(mode.isDirectClipTrack(ATV), false);
  // History audio slot played as clip is not a direct clip: it
  // flips through the counterpart pair.
  assert.equal(mode.isDirectClipTrack(
    { ...ATV, playedMediaType: 'video', clipVideoId: 'bbbbbbbbbbb' }),
  false);
});

test('sticky queue mode: advance keeps intent, instrumental presents audio', () => {
  assert.equal(mode.preferredQueueMediaType(ATV, 'video'), 'video');
  assert.equal(mode.preferredQueueMediaType(ATV, 'audio'), 'audio');
  // Sticky audio is the user's mode choice: an OMV slot does
  // not force the queue back to video (review fix 10).
  assert.equal(mode.preferredQueueMediaType(OMV, 'audio'), 'audio');
  assert.equal(mode.preferredQueueMediaType(OMV, 'video'), 'video');
  // No intent chosen: the clip identity itself decides.
  assert.equal(mode.preferredQueueMediaType(OMV, null), 'video');
  // Instrumental presents audio but intent is untouched.
  assert.equal(mode.preferredQueueMediaType(ATV, 'video',
    { instrumental: true }), 'audio');
  mode.setStickyMediaType('video');
  assert.equal(mode.getStickyMediaType(), 'video');
  mode.setStickyMediaType('bogus');
  assert.equal(mode.getStickyMediaType(), 'video');
  mode.setStickyMediaType('audio');
});

test('history identity preserves pair, mode and clip/audio ids', () => {
  const asVideo = mode.historyIdentityFields(ATV, 'video', 'bbbbbbbbbbb');
  assert.equal(asVideo.playedMediaType, 'video');
  assert.equal(asVideo.clipVideoId, 'bbbbbbbbbbb');
  assert.equal(asVideo.audioVideoId, 'aaaaaaaaaaa');
  assert.equal(asVideo.counterpart.videoId, 'bbbbbbbbbbb');
  const omvAudio = mode.historyIdentityFields(
    { ...OMV, counterpart: { videoId: 'aaaaaaaaaaa',
      musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' } }, 'audio');
  assert.equal(omvAudio.clipVideoId, 'bbbbbbbbbbb');
  assert.equal(omvAudio.audioVideoId, 'aaaaaaaaaaa');
});

test('OMV without counterpart resolves as itself and shows toggle', () => {
  assert.equal(counterpart.clipAvailability(OMV), 'available');
  assert.equal(counterpart.showMediaToggle(OMV, 'audio'), true);
  assert.equal(counterpart.clipAvailability(
    { ...ATV, counterpart: null }), 'unavailable');

  const audioSource = loadPure('src/services/audioSourceService.js', [
    'getOfficialCounterpartVideoSource', 'getSelectedAudioSource',
    'resolveVideoSource',
  ], {
    getVideoId: (track) => track?.videoId || track?.id || null,
    cleanArtistName: (value) => value || '',
    resolveQueryIdentity: () => null,
    logEvent: () => {},
    officialClipCounterpart: counterpart.officialClipCounterpart,
    officialAudioCounterpart: counterpart.officialAudioCounterpart,
    audioClipSegmentMap: counterpart.audioClipSegmentMap,
    isDirectClipTrack: mode.isDirectClipTrack,
  });
  const self = audioSource.getOfficialCounterpartVideoSource(OMV);
  assert.equal(self.videoId, 'bbbbbbbbbbb');
  assert.equal(self.kind, 'direct-clip');
  const pair = audioSource.getOfficialCounterpartVideoSource(ATV);
  assert.equal(pair.videoId, 'bbbbbbbbbbb');
  assert.equal(pair.kind, 'counterpart');
  assert.equal(audioSource.getOfficialCounterpartVideoSource(
    { ...ATV, counterpart: null }), null);
});

test('gate: isLoaded alone never settles; first frame does', async () => {
  const gate = gateModule.createVideoLoadGate({
    generation: 7, timeoutMs: 1000, firstFrameTimeoutMs: 1000,
  });
  let settled = false;
  gate.promise.then(() => { settled = true; });
  gate.noteLoaded({ isLoaded: true, firstFrameReady: false }, 7);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  // Stale generation notes are ignored.
  gate.noteFirstFrame({ firstFrameReady: true }, 6);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  gate.noteFirstFrame({ firstFrameReady: true }, 7);
  const status = await gate.promise;
  assert.equal(status.isLoaded, true);
  assert.equal(status.firstFrameReady, true);
});

test('gate: first-frame watchdog rejects with its own code', async () => {
  const gate = gateModule.createVideoLoadGate({
    generation: 1, timeoutMs: 1000, firstFrameTimeoutMs: 30,
  });
  gate.noteLoaded({ isLoaded: true }, 1);
  await assert.rejects(gate.promise,
    (error) => error.code === 'PLAYER_FIRST_FRAME_TIMEOUT');
});

test('gate: paused flip settles on loaded', async () => {
  const gate = gateModule.createVideoLoadGate({
    generation: 1, requireFirstFrame: false,
  });
  gate.noteLoaded({ isLoaded: true }, 1);
  const status = await gate.promise;
  assert.equal(status.isLoaded, true);
});

test('finish guard: short clip real end is not spurious', () => {
  assert.equal(mode.isSpuriousFinish({
    positionMs: 3800, durationMs: 4000, justFlippedToVideo: true,
  }), false);
  assert.equal(mode.isSpuriousFinish({
    positionMs: 100, durationMs: 180000, justFlippedToVideo: true,
  }), true);
  assert.equal(mode.isSpuriousFinish({
    positionMs: 179800, durationMs: 180000,
  }), false);
  assert.equal(mode.isSpuriousFinish({
    positionMs: 90000, durationMs: 180000,
  }), true);
});

test('status classification: isLoaded+error recovers, other mode ignored', () => {
  assert.equal(mode.classifyPlaybackStatus(
    { isLoaded: true, isPlaying: false, error: 'boom', mediaType: 'video' },
    { currentMediaType: 'video' }), 'error');
  assert.equal(mode.classifyPlaybackStatus(
    { isLoaded: true, isPlaying: true, error: 'stale', mediaType: 'video' },
    { currentMediaType: 'video' }), 'ok');
  assert.equal(mode.classifyPlaybackStatus(
    { isLoaded: false, error: 'boom', mediaType: 'video' },
    { currentMediaType: 'audio' }), 'ignore');
  // No mediaType: attributed by generation, not defaulted audio.
  assert.equal(mode.classifyPlaybackStatus(
    { isLoaded: false, error: 'boom', generation: 9 },
    { currentMediaType: 'video', videoLoadGeneration: 9 }), 'error');
  assert.equal(mode.classifyPlaybackStatus(
    { isLoaded: false, error: 'boom', generation: 9 },
    { currentMediaType: 'video', modeSwitching: true }), 'ignore');
});

test('buffering overlay is bounded and progress-aware', () => {
  const tracker = mode.createBufferingOverlayTracker({
    graceMs: 1000, maxBufferingMs: 8000,
  });
  assert.equal(tracker.note({
    isBuffering: true, positionMs: 0, nowMs: 0,
  }).visible, true); // first frame stage
  tracker.note({ firstFrame: true, positionMs: 1000, nowMs: 100 });
  assert.equal(tracker.note({
    isBuffering: true, positionMs: 1000, nowMs: 500,
  }).visible, false); // grace
  assert.equal(tracker.note({
    isBuffering: true, positionMs: 1000, nowMs: 2000,
  }).visible, true); // real stall
  assert.equal(tracker.note({
    isBuffering: true, positionMs: 1000, nowMs: 20000,
  }).visible, false); // bounded: stuck flag cannot hide clip
  const progressing = mode.createBufferingOverlayTracker();
  progressing.note({ firstFrame: true, positionMs: 0, nowMs: 0 });
  progressing.note({ isBuffering: true, positionMs: 0, nowMs: 100 });
  assert.equal(progressing.note({
    isBuffering: true, positionMs: 5000, nowMs: 5000,
  }).visible, false); // media advancing behind the flag
});

test('library dedupe merges account identity into local entry', () => {
  const { dedupeSongs } = require(path.join(root, 'src/screens/libraryModel.js'));
  const local = [{ id: 'aaaaaaaaaaa', videoId: 'aaaaaaaaaaa', title: 'Song' }];
  const account = [{
    id: 'bbbbbbbbbbb', videoId: 'bbbbbbbbbbb', title: 'Song',
    musicVideoType: 'MUSIC_VIDEO_TYPE_OMV',
    counterpart: { videoId: 'aaaaaaaaaaa',
      musicVideoType: 'MUSIC_VIDEO_TYPE_ATV' },
  }];
  const merged = dedupeSongs(local, account);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].musicVideoType, 'MUSIC_VIDEO_TYPE_OMV');
  assert.equal(merged[0].counterpart.videoId, 'aaaaaaaaaaa');
});

function loadStreamMetadata(relative) {
  return loadPure(relative, ['createPlaybackSource'], {
    cleanArtistName: (value) => value || '',
  });
}

test('createPlaybackSource preserves codec/dimensions, clip id/duration', () => {
  for (const relative of [
    'src/utils/streamMetadata.js',
    '../LomaTunes-app-for-Windows/src/adapters/streamMetadata.windows.js',
  ]) {
    const meta = loadStreamMetadata(relative);
    const source = meta.createPlaybackSource({
      url: 'https://media.test/clip.mp4',
      ext: 'mp4', vcodec: 'avc1.640028', acodec: 'mp4a.40.2',
      width: 1920, height: 1080, fps: 30, duration: 200,
      mimeType: 'video/mp4; codecs="avc1.640028, mp4a.40.2"',
    }, 'video', { ...ATV, clipVideoId: 'bbbbbbbbbbb',
      videoId: 'bbbbbbbbbbb', durationMs: 200000 });
    assert.equal(source.vcodec, 'avc1.640028');
    assert.equal(source.acodec, 'mp4a.40.2');
    assert.equal(source.width, 1920);
    assert.equal(source.height, 1080);
    assert.equal(source.trackId, 'bbbbbbbbbbb');
    assert.equal(source.durationMillis, 200000);
    // No stream duration: the audio duration must not leak in.
    const noDuration = meta.createPlaybackSource({
      url: 'https://media.test/clip.mp4', ext: 'mp4',
      vcodec: 'avc1', acodec: 'mp4a',
    }, 'video', ATV);
    assert.equal(noDuration.durationMillis, undefined);
    assert.equal(noDuration.trackId, 'aaaaaaaaaaa');
  }
});

test('history persistence keeps identity; flip does not recount', async (t) => {
  const deps = process.env.LOMA_TEST_DEPS
    || path.join(__dirname, 'node_modules');
  if (!fs.existsSync(path.join(deps, '@babel/core'))) {
    t.skip('test deps not installed');
    return;
  }
  const { harness } = require('./regression.cjs');
  const h = harness();
  const music = h.load('src/services/musicService.js');
  const uid = 'usr_test';
  await music.reportPlay(uid, {
    ...ATV, playedMediaType: 'audio', playSessionKey: 'epoch:0:aaaaaaaaaaa',
  });
  // Flip to the clip: same play session, mode refresh only.
  await music.reportPlay(uid, {
    ...ATV, playedMediaType: 'video', clipVideoId: 'bbbbbbbbbbb',
    playSessionKey: 'epoch:0:aaaaaaaaaaa',
  });
  const history = await music.getHistory(uid);
  assert.equal(history.count, 1);
  assert.equal(history.history[0].playedMediaType, 'video');
  assert.equal(history.history[0].clipVideoId, 'bbbbbbbbbbb');
  assert.equal(history.history[0].audioVideoId, 'aaaaaaaaaaa');
  assert.equal(history.history[0].counterpart.videoId, 'bbbbbbbbbbb');
  assert.equal(history.history[0].musicVideoType,
    'MUSIC_VIDEO_TYPE_ATV');
  // A genuinely new play counts again.
  await music.reportPlay(uid, {
    ...ATV, playedMediaType: 'video', clipVideoId: 'bbbbbbbbbbb',
    playSessionKey: 'epoch2:0:aaaaaaaaaaa',
  });
  const after = await music.getHistory(uid);
  assert.equal(after.count, 2);
});


// --- Review fixes (2026-12-28 JS defect list) ---------------------------

test('gate: repeated noteLoaded does not re-arm first-frame watchdog', async () => {
  const gate = gateModule.createVideoLoadGate({
    generation: 1, timeoutMs: 1000, firstFrameTimeoutMs: 60,
  });
  gate.noteLoaded({ isLoaded: true }, 1);
  // Status samples keep arriving loaded-but-frameless: the
  // deadline is from the FIRST loaded note, not the last.
  const repeater = setInterval(
    () => gate.noteLoaded({ isLoaded: true }, 1), 15);
  try {
    await assert.rejects(gate.promise,
      (error) => error.code === 'PLAYER_FIRST_FRAME_TIMEOUT');
  } finally {
    clearInterval(repeater);
  }
});

test('gate: isLoaded+error is a refusal, not success', async () => {
  const gate = gateModule.createVideoLoadGate({
    generation: 2, requireFirstFrame: false,
  });
  const accepted = gate.noteLoaded(
    { isLoaded: true, isPlaying: false, error: 'boom',
      errorCode: 'PLAYER_LOAD_ERROR' }, 2);
  assert.equal(accepted, false);
  await assert.rejects(gate.promise,
    (error) => error.code === 'PLAYER_LOAD_ERROR');
  // Stale error while actually playing still settles.
  const playing = gateModule.createVideoLoadGate({
    generation: 2, requireFirstFrame: false,
  });
  assert.equal(playing.noteLoaded(
    { isLoaded: true, isPlaying: true, error: 'stale' }, 2), true);
  assert.equal((await playing.promise).isLoaded, true);
});

test('direct clip requires a valid own video id', () => {
  assert.equal(mode.isDirectClipTrack(
    { ...OMV, id: 'playlist-doc', videoId: 'nope' }), false);
  assert.equal(mode.isDirectClipTrack(
    { ...OMV, id: '', videoId: '' }), false);
  assert.equal(mode.isDirectClipTrack(OMV), true);
  assert.equal(mode.initialMediaTypeForTrack(
    { ...OMV, id: 'x', videoId: 'x' }), 'audio');
});

test('buffering overlay exposes grace/bound deadlines', () => {
  const tracker = mode.createBufferingOverlayTracker({
    graceMs: 1000, maxBufferingMs: 8000,
  });
  tracker.note({ firstFrame: true, positionMs: 0, nowMs: 0 });
  const grace = tracker.note(
    { isBuffering: true, positionMs: 0, nowMs: 100 });
  assert.equal(grace.visible, false);
  assert.equal(grace.retryAfterMs, 1000);
  const shown = tracker.note(
    { isBuffering: true, positionMs: 0, nowMs: 1200 });
  assert.equal(shown.visible, true);
  assert.ok(shown.retryAfterMs > 0 && shown.retryAfterMs <= 8000);
  const bounded = tracker.note(
    { isBuffering: true, positionMs: 0, nowMs: 20000 });
  assert.equal(bounded.visible, false);
  assert.equal(bounded.retryAfterMs, null);
});

test('playlist save copy carries the presenting version identity', () => {
  const asClip = mode.trackForPlaylistSave(ATV, 'video', 'bbbbbbbbbbb');
  assert.equal(asClip.playedMediaType, 'video');
  assert.equal(asClip.clipVideoId, 'bbbbbbbbbbb');
  assert.equal(asClip.audioVideoId, 'aaaaaaaaaaa');
  assert.equal(asClip.counterpart.videoId, 'bbbbbbbbbbb');
  const asAudio = mode.trackForPlaylistSave(ATV, 'audio');
  assert.equal(asAudio.playedMediaType, 'audio');
  assert.equal(asAudio.clipVideoId, 'bbbbbbbbbbb');
});

test('library dedupe bridges entries and respects recency', () => {
  const { dedupeSongs } = require(path.join(root, 'src/screens/libraryModel.js'));
  // Bridge: audio entry + clip entry + a copy carrying both ids.
  const bridged = dedupeSongs(
    [{ id: 'aaaaaaaaaaa', videoId: 'aaaaaaaaaaa', title: 'Song',
       playedMediaType: 'audio' },
     { id: 'bbbbbbbbbbb', videoId: 'bbbbbbbbbbb', title: 'Song',
       musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' }],
    [{ id: 'aaaaaaaaaaa', videoId: 'aaaaaaaaaaa', title: 'Song',
       clipVideoId: 'bbbbbbbbbbb', audioVideoId: 'aaaaaaaaaaa',
       playedMediaType: 'video' }]);
  assert.equal(bridged.length, 1);
  assert.equal(bridged[0].musicVideoType, 'MUSIC_VIDEO_TYPE_OMV');
  // Recency: the newer account play outranks older local ones
  // and its recorded mode wins the merge.
  const recent = dedupeSongs(
    [{ id: 'aaaaaaaaaaa', videoId: 'aaaaaaaaaaa', title: 'Old',
       playedAt: 1000, playedMediaType: 'audio' },
     { id: 'ccccccccccc', videoId: 'ccccccccccc', title: 'Older',
       playedAt: 500 }],
    [{ id: 'aaaaaaaaaaa', videoId: 'aaaaaaaaaaa', title: 'Old',
       playedAt: 9000, playedMediaType: 'video',
       clipVideoId: 'bbbbbbbbbbb' }]);
  assert.equal(recent.length, 2);
  assert.equal(recent[0].videoId, 'aaaaaaaaaaa');
  assert.equal(recent[0].playedMediaType, 'video');
});

test('history refresh targets its own session entry; remember after write', async (t) => {
  const deps = process.env.LOMA_TEST_DEPS
    || path.join(__dirname, 'node_modules');
  if (!fs.existsSync(path.join(deps, '@babel/core'))) {
    t.skip('test deps not installed');
    return;
  }
  const { harness } = require('./regression.cjs');
  const h = harness();
  const music = h.load('src/services/musicService.js');
  const uid = 'usr_review';
  await music.reportPlay(uid, { ...ATV, playedMediaType: 'audio',
    playSessionKey: 's1:0:aaaaaaaaaaa' });
  // Same song played again (new session, newer entry on top).
  await music.reportPlay(uid, { ...ATV, playedMediaType: 'audio',
    playSessionKey: 's2:0:aaaaaaaaaaa' });
  // Late flip refresh of the FIRST play must not rewrite the
  // second play's recorded mode.
  await music.reportPlay(uid, { ...ATV, playedMediaType: 'video',
    clipVideoId: 'bbbbbbbbbbb', playSessionKey: 's1:0:aaaaaaaaaaa' });
  const history = await music.getHistory(uid);
  assert.equal(history.count, 2);
  assert.equal(history.history[0].playedMediaType, 'audio');
  assert.equal(history.history[1].playedMediaType, 'video');
  // Remember-after-write is structural: the session is only
  // remembered once the writes reported success.
  const source = read('src/services/musicService.js');
  assert.ok(source.lastIndexOf('rememberPlaySession(dedupeKey, sessionKey)')
    > source.lastIndexOf("await writeHomeCache('history'"));
  assert.match(source, /if \(sessionKey && wrote/);
});

test('review fixes are wired in playback/queue/prefetch/player', () => {
  const playback = read('src/screens/player/usePlayerPlayback.js');
  // 2: one recovery attempt -- alternate success keeps the key.
  assert.match(playback, /videoRecoveryKeyRef\.current = \(opts\.alternateVideo === true/);
  // 3: cancel flip clears state, invalidates guard, restores audio.
  assert.match(playback, /modeSwitchTokenRef\.current \+= 1/);
  assert.match(playback, /clipWasApplied/);
  assert.match(playback, /setIsLoading\(false\);\n    setVideoSource\(null\);/);
  // 5/6: manual instance counting on success only.
  assert.match(playback, /opts\.newPlayInstance === true\) playEpochRef\.current \+= 1/);
  assert.match(playback, /restartOrResumeCurrent/);
  // 7: instrumental coherence both directions.
  assert.match(playback, /audioLanded/);
  assert.match(playback, /flipped\?\.preservedAudio === true/);
  assert.doesNotMatch(playback,
    /if \(nextType === 'video' && isInstrumentalMode\(\)\) \{\n      setInstrumentalMode\(false\);\n      logEvent\('PLAYER', 'Instrumental desligado ao abrir o videoclipe', \{\}\);\n    \}\n\n    \/\/ Capture/);
  const player = read('src/screens/Player.js');
  // 5: explicit same-track restart/resume + failed revert + source.
  assert.match(player, /void restartOrResumeCurrent\(\)/);
  assert.match(player, /Seleção falhou; sessão anterior revertida/);
  assert.match(player, /params\.queueSource/);
  assert.match(player, /setQueueSource\(queueMetaRef\.current\.radioSource\)/);
  // 10: sticky flip when counterpart arrives.
  assert.match(player, /counterpartSeenRef/);
  assert.match(player, /getDesiredMediaType\(\) !== 'video'/);
  const queue = read('src/screens/player/usePlayerQueue.js');
  // 9: login epoch dedupe + transition-only re-ask.
  assert.match(queue, /counterpart:\$\{counterpartEpoch\}:\$\{videoId\}/);
  assert.match(queue, /counterpartSignedInRef/);
  const prefetch = read('src/services/prefetchService.js');
  // 8: probe reachable first; lyrics not breaker-gated.
  assert.match(prefetch, /tasks\.unshift\(probe\)/);
  assert.match(prefetch, /scheduleWindowLyrics\(ahead/);
  const playlistStore = read('src/services/playlistStore.js');
  // 13: duplicate save merges clip identity.
  assert.match(playlistStore, /Duplicate save still merges/);
  const videoView = read('src/screens/player/PlayerVideoView.js');
  // 4/15: isLoaded+error rejects; overlay deadline timer.
  assert.match(videoView, /isLoaded\+error \(not playing\) is a refusal/);
  assert.match(videoView, /decision\.retryAfterMs/);
});

test('failed clip on queue advance falls back to audio at 0, flip keeps position', () => {
  // Davi 2026-12-28: next clip 403 started at previous song part.
  assert.equal(mode.videoFallbackPositionMs({
    autoplay: true, sameEngineTrack: false, currentPositionMs: 95000,
  }), 0);
  assert.equal(mode.videoFallbackPositionMs({
    autoplay: false, sameEngineTrack: false, currentPositionMs: 95000,
  }), 0);
  assert.equal(mode.videoFallbackPositionMs({
    autoplay: false, sameEngineTrack: true, currentPositionMs: 95000,
  }), 95000);
  assert.equal(mode.videoFallbackPositionMs({
    pendingSeekPositionMs: 42000, autoplay: true,
    sameEngineTrack: false, currentPositionMs: 95000,
  }), 42000);
  assert.equal(mode.audioIdentityVideoId(ATV), 'aaaaaaaaaaa');
  const omvPair = { ...OMV, counterpart: {
    videoId: 'aaaaaaaaaaa', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV',
  } };
  assert.equal(mode.audioIdentityVideoId(omvPair), 'aaaaaaaaaaa');
  const artist = read('src/screens/Artist.js');
  // Name in flow above description, not only hero overlay.
  assert.ok(artist.indexOf('styles.heroText')
    < artist.indexOf('styles.descriptionBox'));
  assert.equal((artist.match(/displayName\}/g) || []).length, 1);
});
