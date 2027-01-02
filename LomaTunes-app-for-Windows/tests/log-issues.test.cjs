// Log-issue regressions: duplicate searches/radio, URL-renewal
// PYTHON_ERROR recovery, provider-blocked backoff vs Crossfade
// prepare, duplicate-event-seq noise, and repeated transitions.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const root = path.join(__dirname, '..');
const repo = path.join(root, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const android = rel => fs.readFileSync(
  path.join(repo, 'LomaTunes-app-for-Android', rel), 'utf8');
const importAndroid = rel => import(pathToFileURL(
  path.join(repo, 'LomaTunes-app-for-Android', rel)).href);

const VALID_PLAN = {
  kind: 'crossfade', validPlan: true, fadeSeconds: 4,
  startInSeconds: 10, exitSeconds: 20, entrySeconds: 0,
};

test('repeated Crossfade transitions: planned/completed three times in a row', async () => {
  const {createAudioTransitionController} = await importAndroid(
    'src/utils/audioTransitionController.js');
  let seq = 0;
  const prepareCalls = [];
  const engine = {
    async setTransitionMode(payload) {
      return {transition: {
        event: 'transitionModeChanged', state: 'idle',
        eventSeq: ++seq, result: 'success', stage: 'mode',
      }};
    },
    async prepareNext(payload) {
      prepareCalls.push(payload);
      return {transition: {
        event: 'transitionPlanned', state: 'planned',
        eventSeq: ++seq, result: 'success', stage: 'planned',
        toTrackId: payload.trackId, plan: {...VALID_PLAN},
      }};
    },
    async cancelPrepareNext() { return {transition: {event: '', state: 'idle', eventSeq: seq}}; },
  };
  const completed = [];
  const diagnostics = [];
  const controller = createAudioTransitionController({
    getEngine: async () => engine,
    onCompleted: done => completed.push(done),
    onDiagnostic: diag => diagnostics.push(diag),
  });
  const settings = {audioTransitionMode: 'crossfade', crossfadeDurationMs: 4000};
  const tracks = ['A', 'B', 'C', 'D'].map(id => ({
    id, videoId: id.repeat(11), title: `Song ${id}`,
    uri: `https://www.youtube.com/watch?v=${id.repeat(11)}`,
    // No queue-metadata duration: extraction duration must carry
    // the following transition's plan timing.
    duration: 0,
  }));
  for (let index = 0; index < 3; index += 1) {
    const current = tracks[index];
    const next = tracks[index + 1];
    const prepared = await controller.prepare({
      settings, currentTrack: current, nextTrack: next,
      nextIndex: index + 1,
      stream: {url: `https://cdn.example/${next.id}`, duration: 180},
      reason: 'test',
    });
    assert.equal(prepared, true, `prepare ${current.id}->${next.id}`);
    assert.equal(controller.getState(), 'planned');
    assert.equal(prepareCalls[index].durationMs, 180000,
      'extraction duration reaches prepareNext');
    const startedSeq = ++seq;
    controller.handleNativeEvent({transition: {
      event: 'transitionStarted', state: 'crossfading',
      eventSeq: startedSeq, toTrackId: next.videoId,
      plan: {...VALID_PLAN},
    }});
    // Status complement of the same event, repeated per tick:
    // silent dedupe, never a WARN.
    controller.handleStatus({transition: {
      event: 'transitionStarted', state: 'crossfading',
      eventSeq: startedSeq, toTrackId: next.videoId,
    }});
    assert.equal(controller.getState(), 'crossfading');
    assert.equal(controller.shouldSuppressFinish(), true);
    const completedSeq = ++seq;
    controller.handleNativeEvent({transition: {
      event: 'transitionCompleted', state: 'completed',
      eventSeq: completedSeq, toTrackId: next.videoId,
      positionMillis: 4000,
    }});
    controller.handleStatus({
      transition: {
        event: 'transitionCompleted', state: 'completed',
        eventSeq: completedSeq, toTrackId: next.videoId,
        positionMillis: 4000,
      },
      transitionCompleted: true,
    });
    assert.equal(controller.getState(), 'completed');
  }
  assert.equal(completed.length, 3, 'identity promoted once per transition');
  assert.deepEqual(completed.map(done => done.nextIndex), [1, 2, 3]);
  const duplicateDrops = diagnostics.filter(
    diag => diag.reason === 'duplicate-event-seq');
  assert.equal(duplicateDrops.length, 0,
    'exact status/event duplicates are silent');
});

test('transition failure then retry with a fresh URL prepares again', async () => {
  const {createAudioTransitionController} = await importAndroid(
    'src/utils/audioTransitionController.js');
  let seq = 0;
  let failNext = true;
  const engine = {
    async setTransitionMode() {
      return {transition: {event: 'transitionModeChanged', state: 'idle', eventSeq: ++seq}};
    },
    async prepareNext(payload) {
      if (failNext) {
        failNext = false;
        return {transition: {
          event: 'transitionFallback', state: 'fallback',
          eventSeq: ++seq, result: 'failure', stage: 'provider-blocked',
          toTrackId: payload.trackId,
        }};
      }
      return {transition: {
        event: 'transitionPlanned', state: 'planned',
        eventSeq: ++seq, result: 'success', stage: 'planned',
        toTrackId: payload.trackId, plan: {...VALID_PLAN},
      }};
    },
    async cancelPrepareNext() { return {transition: {event: '', state: 'idle', eventSeq: seq}}; },
  };
  const controller = createAudioTransitionController({
    getEngine: async () => engine,
  });
  const args = {
    settings: {audioTransitionMode: 'crossfade', crossfadeDurationMs: 4000},
    currentTrack: {id: 'A', videoId: 'A'.repeat(11), title: 'A', duration: 180},
    nextTrack: {id: 'B', videoId: 'B'.repeat(11), title: 'B', duration: 180},
    nextIndex: 1,
    reason: 'test',
  };
  assert.equal(await controller.prepare(
    {...args, stream: {url: 'https://cdn.example/blocked'}}), false);
  assert.equal(controller.getState(), 'fallback');
  // Provider-blocked retry extracts a NEW signed URL: the pair
  // key changes, so the failed-pair cooldown must not block it.
  assert.equal(await controller.prepare(
    {...args, stream: {url: 'https://cdn.example/fresh'}}), true);
  assert.equal(controller.getState(), 'planned');
});

test('older duplicate eventSeq is one info line, never warn', async () => {
  const {createAudioTransitionController} = await importAndroid(
    'src/utils/audioTransitionController.js');
  const diagnostics = [];
  const controller = createAudioTransitionController({
    getEngine: async () => null,
    onDiagnostic: diag => diagnostics.push(diag),
  });
  controller.handleNativeEvent({transition: {
    event: 'transitionModeChanged', state: 'idle', eventSeq: 10,
  }});
  controller.handleNativeEvent({transition: {
    event: 'transitionPlanned', state: 'planned', eventSeq: 5,
  }});
  controller.handleNativeEvent({transition: {
    event: 'transitionPlanned', state: 'planned', eventSeq: 5,
  }});
  const drops = diagnostics.filter(
    diag => diag.reason === 'duplicate-event-seq');
  assert.equal(drops.length, 1);
  assert.equal(drops[0].level, 'info');
  const playback = android('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /diag\.level/);
  assert.match(playback, /duplicate-event-seq' \? 'info'/);
});

test('PYTHON_ERROR renewal recovers; diagnostic keeps native evidence', async () => {
  const errors = await importAndroid('src/utils/errors.js');
  assert.equal(errors.isRetryablePlayerLoadError({code: 'PYTHON_ERROR'}), true);
  assert.equal(errors.isRetryablePlayerLoadError({code: 'CHAQUOPY_ERROR'}), true);
  assert.equal(errors.isRetryablePlayerLoadError({code: 'PLAYER_LOAD_ERROR'}), true);
  const diagnostic = errors.createStreamDiagnostic({
    code: 'PYTHON_ERROR',
    message: 'HTTP 403 from extraction',
    httpStatus: 403,
    exceptionClass: 'InnerTubeError',
    extraction_attempts: [{client: 'WEB_REMIX', outcome: 'blocked', httpStatus: 403}],
    nativeLog: 'stage=extract | code=PYTHON_ERROR',
  }, {stage: 'PYTHON', source: 'PYTHON', mediaType: 'audio'});
  assert.equal(diagnostic.code, 'PYTHON_ERROR',
    'HTTP digits do not rewrite the bridge code');
  assert.equal(diagnostic.httpStatus, 403);
  assert.equal(diagnostic.extractionAttempts.length, 1);
  assert.match(diagnostic.nativeLog, /PYTHON_ERROR/);
  assert.equal(errors.hasDiagnosticEvidence({}), false);
  assert.equal(errors.hasDiagnosticEvidence({nativeLog: 'x'}), true);
  const media = android('src/services/mediaService.js');
  assert.match(media, /identicalRenewal/);
  assert.match(media, /Renovação idêntica ignorada/);
  assert.match(media, /bypassCache renewal joins an identical in-flight/);
});

test('engine 403 nativeCode classifies as HTTP 403, never undetermined', async () => {
  const errors = await importAndroid('src/utils/errors.js');
  // FFmpeg AVERROR_HTTP_FORBIDDEN = FFERRTAG(0xF8,'4','0','3').
  assert.equal(errors.httpStatusFromNativeCode(-858797304), 403);
  assert.equal(errors.httpStatusFromNativeCode(-2), null);
  const diagnostic = errors.createStreamDiagnostic({
    code: 'AUDIO_ENGINE_LOAD_FAILED',
    engine: 'loma-audio-engine',
    engineStage: 'http-open',
    nativeCode: -858797304,
    category: 'other',
    nativeLog: 'Error opening input: Server returned 403 Forbidden (access denied)',
  }, {stage: 'PLAYER_LOAD', source: 'EXOPLAYER_OKHTTP', mediaType: 'audio'});
  assert.equal(diagnostic.httpStatus, 403);
  assert.equal(diagnostic.category, 'http-forbidden');
  assert.equal(diagnostic.source, 'LOMA_AUDIO_ENGINE');
  assert.match(diagnostic.message, /Status HTTP: 403/);
  assert.doesNotMatch(diagnostic.message, /não pôde ser determinada/);
  assert.equal(errors.isRetryablePlayerLoadError(diagnostic), true);
});

test('PLAYER_LOAD_ERROR without native error still carries a diagnostic', () => {
  const {statusLoadError, normalizeStatus} = require(
    '../src/adapters/playerLogic.cjs');
  const status = normalizeStatus({
    isLoaded: false, error: null, errorCode: null,
    httpStatus: 403, nativeLog: 'mediaFailed hr=-1072873821',
    diagnostic: {},
  });
  const error = statusLoadError(status);
  assert.equal(error.code, 'PLAYER_LOAD_ERROR');
  assert.equal(error.httpStatus, 403);
  assert.match(error.nativeLog, /mediaFailed/);
  assert.equal(error.diagnostic.stage, 'PLAYER_LOAD');
  assert.equal(error.diagnostic.source, 'native');
  const playback = android('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /hasDiagnosticEvidence\(status\.diagnostic\)/);
  assert.match(playback, /hasDiagnosticEvidence\(err\.diagnostic\)/);
});

test('provider-blocked backoff probes Next #1 instead of breaking prepare', () => {
  const prefetch = android('src/services/prefetchService.js');
  // Clip refusal never trips the audio breaker.
  assert.match(prefetch, /if \(mediaType === 'audio'\) tripCircuitBreaker\(result\?\.code\)/);
  // Next #1 audio is the probe; other tasks wait.
  assert.match(prefetch, /task\.mediaType === 'audio' && task\.offset === 1/);
  assert.match(prefetch, /probeDue/);
  assert.match(prefetch, /nextOneAudioState/);
  // Audio success closes the breaker; backoff waits do not
  // consume the retry cap.
  assert.match(prefetch, /resetCircuitBreaker\(\);\r?\n\s+logEvent\('PREFETCH', 'Circuito de pré-carga fechado por extração de áudio'/);
  assert.match(prefetch, /countAttempt = true/);
  // Extraction duration survives prefetch -> prepareNext.
  assert.match(prefetch, /duration: Number\(result\.duration/);
  assert.match(android('src/services/prefetchState.js'),
    /duration: Number\(state\.duration/);
  assert.match(android('src/utils/audioTransitionController.js'),
    /parseTrackDurationMs\(nextTrack\)\s*\|\| parseTrackDurationMs\(stream\)/);
  // A held planned pair survives transient extraction-not-ready.
  const playback = android('src/screens/player/usePlayerPlayback.js');
  assert.match(playback, /heldPair/);
  assert.match(playback, /extraction-not-ready' && heldPair/);
});

test('duplicate identical searches and radio calls dedupe in flight', () => {
  const search = android('src/services/searchService.js');
  assert.match(search, /canonicalQuery/);
  assert.match(search, /pending\.maxResults < safeMaxResults/);
  assert.match(search, /Busca idêntica em andamento; reutilizando/);
  assert.doesNotMatch(search,
    /pendingKey = `\$\{cacheKey\}:\$\{personalized \? 'personalized' : 'plain'\}:\$\{useCache/);
  const recommendation = android('src/services/recommendationService.js');
  assert.match(recommendation, /pendingRadioQueues/);
  assert.match(recommendation, /Rádio idêntico em andamento; reutilizando/);
  assert.match(recommendation, /getActiveProfileId\(\), seedVideoId/);
  const windowsBridge = read('src/adapters/YtDlpBridge.windows.js');
  assert.match(windowsBridge, /stableStringify/);
  assert.match(windowsBridge, /requestKey\(action, payload/);
  const androidBridge = android('src/native/YtDlpBridge.js');
  assert.match(androidBridge, /DEDUPE_METHODS/);
  assert.match(androidBridge, /inFlightCalls/);
});
