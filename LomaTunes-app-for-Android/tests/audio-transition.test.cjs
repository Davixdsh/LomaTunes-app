const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { harness } = require('./regression.cjs');

let count = 0;
async function test(name, fn) { await fn(); count++; console.log(`PASS ${name}`); }
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function settingsEnv() {
  const profile = { id: 'p1', listener: null };
  const h = harness({
    './profileService': {
      profileScopedKey: (key) => `${profile.id}:${key}`,
      onProfileChange: (fn) => { profile.listener = fn; },
    },
  });
  return { h, profile, svc: h.load('src/services/playerSettingsService.js') };
}

const track = (id) => ({
  id, uri: `https://youtube.com/watch?v=${id}`, title: `Song ${id}`, artist: 'Artist',
});
const stream = { url: 'https://media.test/next', headers: { Range: 'bytes=0-' } };
const crossfade = {
  audioTransitionMode: 'crossfade', crossfadeDurationMs: 4000, autoMixMaxDurationMs: 12000,
};

function controllerEnv(engine) {
  const h = harness();
  const { createAudioTransitionController } = h.load('src/utils/audioTransitionController.js');
  const completed = [];
  const controller = createAudioTransitionController({
    getEngine: async () => engine,
    onCompleted: (done) => completed.push(done),
  });
  const args = {
    settings: crossfade, currentTrack: track('current1234'),
    nextTrack: track('next1234567'), nextIndex: 3, stream,
  };
  return { controller, completed, args };
}

function fakeEngine(calls) {
  return {
    setTransitionMode: async (payload) => calls.push(['setTransitionMode', payload]),
    prepareNext: async (payload) => calls.push(['prepareNext', payload]),
    completeTransition: async (payload) => calls.push(['completeTransition', payload]),
    cancelTransition: async (payload) => calls.push(['cancelTransition', payload]),
  };
}

(async () => {
  await test('new profile defaults: audio transition off, visual lead 1.5s', async () => {
    const { svc } = settingsEnv();
    assert.deepEqual({ ...(await svc.getPlayerSettings()) }, {
      transitionLeadMs: 1500,
      audioEngineEnabled: false,
      audioTransitionMode: 'off',
      crossfadeDurationMs: 4000,
      autoMixMaxDurationMs: 12000,
    });
    assert.equal(svc.TRANSITION_LEAD_DEFAULT_MS, 1500);
  });

  await test('migration preserves stored visual lead and audio engine flag', async () => {
    const { h, svc } = settingsEnv();
    h.stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ transitionLeadMs: 3000, audioEngineEnabled: true }));
    const settings = await svc.getPlayerSettings();
    assert.equal(settings.transitionLeadMs, 3000, 'explicit stored lead preserved');
    assert.equal(settings.audioEngineEnabled, true);
    assert.equal(settings.audioTransitionMode, 'off');
    const updated = await svc.setAudioTransitionMode('crossfade');
    assert.equal(updated.transitionLeadMs, 3000);
    assert.equal(updated.audioEngineEnabled, true);
    const persisted = JSON.parse(h.stored.get('p1:@loma_player_settings_v1'));
    assert.equal(persisted.transitionLeadMs, 3000);
    assert.equal(persisted.audioTransitionMode, 'crossfade');
  });

  await test('mode and durations normalize to their ranges and steps', async () => {
    const { svc } = settingsEnv();
    assert.equal(svc.normalizeAudioTransitionMode('automix'), 'automix');
    assert.equal(svc.normalizeAudioTransitionMode('bogus'), 'off');
    assert.equal(svc.normalizeCrossfadeDurationMs(0), 1000);
    assert.equal(svc.normalizeCrossfadeDurationMs(99999), 12000);
    assert.equal(svc.normalizeCrossfadeDurationMs(4321), 4500);
    assert.equal(svc.normalizeCrossfadeDurationMs(undefined), 4000);
    assert.equal(svc.normalizeAutoMixMaxDurationMs(0), 4000);
    assert.equal(svc.normalizeAutoMixMaxDurationMs(99999), 20000);
    assert.equal(svc.normalizeAutoMixMaxDurationMs(12321), 12500);
    assert.equal(svc.normalizeAutoMixMaxDurationMs(undefined), 12000);
    assert.equal((await svc.setCrossfadeDurationMs(6000)).crossfadeDurationMs, 6000);
    assert.equal((await svc.setAutoMixMaxDurationMs(8000)).autoMixMaxDurationMs, 8000);
    assert.equal((await svc.setAudioTransitionMode('nope')).audioTransitionMode, 'off');
  });

  await test('settings are per profile and visual lead stays independent', async () => {
    const { profile, svc } = settingsEnv();
    await svc.setAudioTransitionMode('automix');
    await svc.setTransitionLeadMs(500);
    assert.equal((await svc.getPlayerSettings()).audioTransitionMode, 'automix',
      'changing the visual lead does not change the audio mode');
    profile.id = 'p2';
    profile.listener();
    const fresh = await svc.getPlayerSettings();
    assert.equal(fresh.audioTransitionMode, 'off');
    assert.equal(fresh.transitionLeadMs, 1500, 'new profile gets the 1.5s default');
    profile.id = 'p1';
    profile.listener();
    const back = await svc.getPlayerSettings();
    assert.equal(back.audioTransitionMode, 'automix');
    assert.equal(back.transitionLeadMs, 500, 'stored choice preserved per profile');
  });

  await test('prepare calls setTransitionMode + prepareNext once per identity', async () => {
    const calls = [];
    const { controller, args } = controllerEnv(fakeEngine(calls));
    assert.equal(await controller.prepare(args), true);
    assert.equal(await controller.prepare(args), true, 'deduped');
    assert.deepEqual(calls.map(([name]) => name), ['setTransitionMode', 'prepareNext']);
    assert.equal(calls[0][1].mode, 'crossfade');
    assert.equal(calls[0][1].crossfadeDurationMs, 4000);
    assert.equal(calls[1][1].uri, stream.url);
    assert.equal(controller.isPrepared(), true);
    assert.equal(controller.shouldSuppressFinish(), true);
  });

  await test('off mode and missing engine API never prepare', async () => {
    const calls = [];
    const off = controllerEnv(fakeEngine(calls));
    assert.equal(await off.controller.prepare({
      ...off.args, settings: { ...crossfade, audioTransitionMode: 'off' },
    }), false);
    assert.equal(calls.length, 0);
    const bare = controllerEnv({});
    assert.equal(await bare.controller.prepare(bare.args), false, 'guarded when absent');
    assert.equal(bare.controller.shouldSuppressFinish(), false,
      'classic advance stays in charge without the engine API');
    const noStream = controllerEnv(fakeEngine([]));
    assert.equal(await noStream.controller.prepare({ ...noStream.args, stream: null }), false);
  });

  await test('queue identity advances only on the completed event, once', async () => {
    const { controller, completed, args } = controllerEnv(fakeEngine([]));
    await controller.prepare(args);
    assert.equal(controller.handleStatus({ didJustFinish: true }), false);
    assert.equal(completed.length, 0, 'didJustFinish does not advance identity');
    assert.equal(controller.handleStatus({ transitionState: 'active' }), false);
    assert.equal(controller.isActive(), true);
    assert.equal(controller.handleStatus({ transitionCompleted: true }), true);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].nextIndex, 3);
    assert.equal(completed[0].nextKey, args.nextTrack.uri);
    assert.equal(controller.handleStatus({ transitionCompleted: true }), false);
    assert.equal(completed.length, 1, 'exactly once');
    assert.equal(controller.shouldSuppressFinish(), false);
  });

  await test('skip during a running transition completes it; before, it does not', async () => {
    const calls = [];
    const { controller, completed, args } = controllerEnv(fakeEngine(calls));
    await controller.prepare(args);
    assert.equal(await controller.skip(), false, 'not started: normal next runs');
    assert.equal(completed.length, 0);
    controller.notePosition({ positionMs: 197000, durationMs: 200000 });
    assert.equal(controller.isActive(), true, 'inside the crossfade window');
    assert.equal(await controller.skip(), true);
    assert.ok(calls.some(([name]) => name === 'completeTransition'));
    assert.equal(completed.length, 1);
    assert.equal(completed[0].source, 'skip');
  });

  await test('seek cancels and re-prepares the transition', async () => {
    const calls = [];
    const { controller, args } = controllerEnv(fakeEngine(calls));
    await controller.prepare(args);
    calls.length = 0;
    assert.equal(await controller.cancelAndReprepare(args), true);
    assert.deepEqual(calls.map(([name]) => name),
      ['cancelTransition', 'setTransitionMode', 'prepareNext']);
    assert.equal(calls[0][1].reason, 'seek');
    assert.equal(controller.isPrepared(), true);
    assert.equal(controller.isActive(), false, 're-prepared, not running');
  });

  await test('profile UI: section, descriptions and conditional controls', () => {
    const profile = read('src/screens/profile/ProfileActions.js');
    assert.match(profile, /Transição entre músicas/);
    assert.match(profile, /Transição de áudio: desligada/);
    assert.match(profile, /Transição de áudio: Crossfade/);
    assert.match(profile, /Transição de áudio: AutoMix/);
    assert.match(profile, /a próxima música só começa quando a atual termina/);
    assert.match(profile, /Mistura o fim da música atual com o começo da próxima/);
    assert.match(profile, /Analisa as músicas e escolhe onde e por quanto tempo misturar/);
    assert.match(profile, /audioTransitionMode === 'crossfade' && \(/);
    assert.match(profile, /audioTransitionMode === 'automix' && \(/);
    assert.match(profile, /Duração do Crossfade:/);
    assert.match(profile, /Duração máxima do AutoMix:/);
    assert.match(profile, /setAudioTransitionMode/);
    assert.match(profile, /setCrossfadeDurationMs/);
    assert.match(profile, /setAutoMixMaxDurationMs/);
    // Visual lead controls remain, independent from the audio mode.
    assert.match(profile, /Transição LomaMix:/);
    assert.match(profile, /TRANSITION_LEAD_DEFAULT_MS/);
  });

  await test('player wiring: prefetch prepare, completed advance, skip, seek', () => {
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /getPrefetchedStream\(nextTrack, 'audio'\)/);
    assert.match(playback, /onPrefetchChange/);
    assert.match(playback, /onPlayerSettingsChange/);
    assert.match(playback, /handleStatus\(status\)/);
    assert.match(playback, /shouldSuppressFinish\(\)/);
    assert.match(playback, /isActive\(\)\) \{\s*\n\s*touchVisibleControls\(\);\s*\n\s*await audioTransitionRef\.current\.skip\(\)/);
    assert.match(playback, /cancelAndReprepare/);
    assert.match(playback, /reprepareAudioTransitionAfterSeek/);
    // The visual lead hook is untouched by the audio mode.
    const visual = read('src/screens/player/useLomaMixTransition.js');
    assert.match(visual, /settings\.transitionLeadMs/);
    assert.doesNotMatch(visual, /audioTransitionMode/);
  });

  console.log(`\n${count} audio-transition tests passed`);
})().catch((error) => { console.error(error); process.exit(1); });
