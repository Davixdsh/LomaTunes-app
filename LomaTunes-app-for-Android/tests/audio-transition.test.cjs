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
      profileScopedKeyFor: (id, key) => `${id}:${key}`,
      onProfileChange: (fn) => { profile.listener = fn; },
    },
  });
  return { h, profile, svc: h.load('src/services/playerSettingsService.js') };
}

// Settings env with holdable storage reads/writes, to drive
// the setter races deterministically.
function deferredSettingsEnv() {
  const profile = { id: 'p1', listener: null };
  const stored = new Map();
  const writes = [];
  const reads = [];
  let holdWrites = false;
  let holdReads = false;
  const storage = {
    getItem: (key) => (holdReads
      ? new Promise((resolve) => {
        reads.push(() => resolve(stored.get(key) || null));
      })
      : Promise.resolve(stored.get(key) || null)),
    setItem: (key, value) => (holdWrites
      ? new Promise((resolve) => {
        writes.push({
          key,
          value,
          release: () => { stored.set(key, value); resolve(); },
        });
      })
      : (stored.set(key, value), Promise.resolve())),
    removeItem: (key) => (stored.delete(key), Promise.resolve()),
  };
  const h = harness({
    './profileService': {
      profileScopedKey: (key) => `${profile.id}:${key}`,
      profileScopedKeyFor: (id, key) => `${id}:${key}`,
      onProfileChange: (fn) => { profile.listener = fn; },
    },
    '@react-native-async-storage/async-storage': storage,
  });
  return {
    profile,
    stored,
    writes,
    reads,
    svc: h.load('src/services/playerSettingsService.js'),
    setHoldWrites: (value) => { holdWrites = value; },
    setHoldReads: (value) => { holdReads = value; },
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

const track = (id) => ({
  id, uri: `https://youtube.com/watch?v=${id}`, title: `Song ${id}`, artist: 'Artist',
});
const stream = { url: 'https://media.test/next', headers: { Range: 'bytes=0-' } };
const crossfade = {
  audioTransitionMode: 'crossfade', crossfadeDurationMs: 4000,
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

const validPlan = {
  hasPlan: true, kind: 'crossfade', fallbackReason: 'none',
  fadeSeconds: 4, startInSeconds: 30, exitSeconds: 200,
};
let seq = 0;
const ev = (event, state, extra = {}) => ({
  transition: {
    event, state, eventSeq: ++seq, result: 'success',
    toTrackId: 'next1234567', plan: validPlan, ...extra,
  },
});
function fakeEngine(calls, overrides = {}) {
  return {
    setTransitionMode: async (payload) => {
      calls.push(['setTransitionMode', payload]);
      return ev('transitionModeChanged', 'idle');
    },
    prepareNext: async (payload) => {
      calls.push(['prepareNext', payload]);
      return overrides.prepareNext
        ? overrides.prepareNext(payload)
        : ev('nextPreparing', 'preparing', { result: 'in-progress', plan: null });
    },
    skipToNext: async (payload) => {
      calls.push(['skipToNext', payload]);
      return overrides.skipToNext
        ? overrides.skipToNext(payload)
        : ev('transitionCompleted', 'completed', { positionMillis: 4000 });
    },
    cancelPrepareNext: async (payload) => {
      calls.push(['cancelPrepareNext', payload]);
      return ev('prepareNextCancelled', 'cancelled');
    },
    completeTransition: async (payload) => calls.push(['completeTransition', payload]),
    cancelTransition: async (payload) => calls.push(['cancelTransition', payload]),
  };
}
async function plannedController(calls = [], overrides) {
  const env = controllerEnv(fakeEngine(calls, overrides));
  await env.controller.prepare(env.args);
  env.controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
  return env;
}

(async () => {
  await test('new profile defaults: Crossfade on, visual lead 1.5s', async () => {
    const { svc } = settingsEnv();
    assert.deepEqual({ ...(await svc.getPlayerSettings()) }, {
      defaultsVersion: 2,
      transitionLeadMs: 1500,
      audioEngineEnabled: false,
      audioTransitionMode: 'crossfade',
      crossfadeDurationMs: 4000,
    });
    assert.equal(svc.TRANSITION_LEAD_DEFAULT_MS, 1500);
    assert.equal(svc.AUDIO_TRANSITION_MODE_DEFAULT, 'crossfade');
    assert.deepEqual([...svc.AUDIO_TRANSITION_MODES], ['off', 'crossfade']);
    assert.equal(svc.setAutoMixMaxDurationMs, undefined);
    assert.equal(svc.normalizeAutoMixMaxDurationMs, undefined);
  });

  await test('stored off / lead 0 preserved; stored AutoMix migrates to Crossfade', async () => {
    const { h, svc } = settingsEnv();
    h.stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ transitionLeadMs: 0, audioTransitionMode: 'off' }));
    const settings = await svc.getPlayerSettings();
    assert.equal(settings.transitionLeadMs, 0, 'explicit lead 0 preserved');
    assert.equal(settings.audioTransitionMode, 'off',
      'explicit off preserved, never turned on by defaults');
    // Stored AutoMix (removed) migrates to Crossfade at the
    // stored crossfadeDurationMs; the AutoMix cap is dropped.
    const { h: h2, svc: svc2 } = settingsEnv();
    h2.stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({
        transitionLeadMs: 3000, audioTransitionMode: 'automix',
        crossfadeDurationMs: 6000, autoMixMaxDurationMs: 18000,
      }));
    const kept = await svc2.getPlayerSettings();
    assert.equal(kept.transitionLeadMs, 3000);
    assert.equal(kept.audioTransitionMode, 'crossfade');
    assert.equal(kept.crossfadeDurationMs, 6000,
      'migration uses crossfadeDurationMs, not the AutoMix cap');
    assert.ok(!('autoMixMaxDurationMs' in kept));
    await svc2.setTransitionLeadMs(3000);
    const persisted = JSON.parse(h2.stored.get('p1:@loma_player_settings_v1'));
    assert.equal(persisted.audioTransitionMode, 'crossfade');
    assert.ok(!('autoMixMaxDurationMs' in persisted),
      'next write drops the legacy AutoMix cap');
  });

  await test('explicit stored off / lead 0 are preserved after migration', async () => {
    const { h, profile, svc } = settingsEnv();
    h.stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ defaultsVersion: 2, transitionLeadMs: 0, audioTransitionMode: 'off' }));
    const settings = await svc.getPlayerSettings();
    assert.equal(settings.transitionLeadMs, 0, 'explicit lead 0 preserved');
    assert.equal(settings.audioTransitionMode, 'off', 'explicit off preserved');
    // Round-trip through the setters and a profile switch (cache
    // dropped, reloaded from storage): still off / 0.
    await svc.setTransitionLeadMs(0);
    await svc.setAudioTransitionMode('off');
    profile.id = 'p2';
    profile.listener();
    const fresh = await svc.getPlayerSettings();
    assert.equal(fresh.audioTransitionMode, 'crossfade', 'new profile gets Crossfade');
    assert.equal(fresh.transitionLeadMs, 1500, 'new profile gets the 1.5s lead');
    profile.id = 'p1';
    profile.listener();
    const back = await svc.getPlayerSettings();
    assert.equal(back.audioTransitionMode, 'off', 'stored off survives reload');
    assert.equal(back.transitionLeadMs, 0, 'stored lead 0 survives reload');
  });

  await test('migration preserves stored visual lead and audio engine flag', async () => {
    const { h, svc } = settingsEnv();
    h.stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ transitionLeadMs: 3000, audioEngineEnabled: true }));
    const settings = await svc.getPlayerSettings();
    assert.equal(settings.transitionLeadMs, 3000, 'explicit stored lead preserved');
    assert.equal(settings.audioEngineEnabled, true);
    assert.equal(settings.audioTransitionMode, 'crossfade',
      'unset mode in an older payload gets the Crossfade default');
    const updated = await svc.setAudioTransitionMode('off');
    assert.equal(updated.transitionLeadMs, 3000);
    assert.equal(updated.audioEngineEnabled, true);
    const persisted = JSON.parse(h.stored.get('p1:@loma_player_settings_v1'));
    assert.equal(persisted.transitionLeadMs, 3000);
    assert.equal(persisted.audioTransitionMode, 'off',
      'explicit off is what gets persisted');
  });

  await test('corrupt stored settings never enable Crossfade', async () => {
    for (const raw of ['{not json', '"crossfade"', '[]', '42', 'null']) {
      const { h, svc } = settingsEnv();
      h.stored.set('p1:@loma_player_settings_v1', raw);
      const settings = await svc.getPlayerSettings();
      assert.equal(settings.audioTransitionMode, 'off',
        `corrupt payload ${JSON.stringify(raw)} stays off`);
      assert.equal(settings.transitionLeadMs, 0,
        'corrupt payload does not enable the visual lead either');
    }
  });

  await test('notify before load never enables Crossfade', async () => {
    const { h, profile, svc } = settingsEnv();
    h.stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ defaultsVersion: 2, transitionLeadMs: 0, audioTransitionMode: 'off' }));
    const seen = [];
    svc.onPlayerSettingsChange((settings) => {
      seen.push(settings.audioTransitionMode);
    });
    // Profile switch notifies before the new profile's stored
    // settings are loaded: that first notify must be the safe
    // off state, not the new-profile Crossfade default.
    profile.listener();
    assert.equal(seen[0], 'off', 'pre-load notify is off');
    const settings = await svc.getPlayerSettings();
    assert.equal(settings.audioTransitionMode, 'off', 'stored off loaded');
    assert.ok(!seen.includes('crossfade'),
      'no notify ever enabled Crossfade for a stored-off profile');
  });

  await test('mode and durations normalize to their ranges and steps', async () => {
    const { svc } = settingsEnv();
    assert.equal(svc.normalizeAudioTransitionMode('automix'), 'crossfade',
      'legacy AutoMix migrates to Crossfade');
    assert.equal(svc.normalizeAudioTransitionMode('off'), 'off');
    assert.equal(svc.normalizeAudioTransitionMode(undefined), 'crossfade',
      'only unset gets the default');
    assert.equal(svc.normalizeAudioTransitionMode(null), 'crossfade');
    assert.equal(svc.normalizeAudioTransitionMode(''), 'crossfade');
    assert.equal(svc.normalizeAudioTransitionMode('bogus'), 'off',
      'unrecognized stored value never turns a transition on');
    assert.equal(svc.normalizeTransitionLeadMs(0), 0, 'explicit lead 0 preserved');
    assert.equal(svc.normalizeTransitionLeadMs(undefined), 1500);
    assert.equal(svc.normalizeCrossfadeDurationMs(0), 1000);
    assert.equal(svc.normalizeCrossfadeDurationMs(99999), 12000);
    assert.equal(svc.normalizeCrossfadeDurationMs(4321), 4500);
    assert.equal(svc.normalizeCrossfadeDurationMs(undefined), 4000);
    assert.equal((await svc.setCrossfadeDurationMs(6000)).crossfadeDurationMs, 6000);
    assert.equal((await svc.setAudioTransitionMode('automix')).audioTransitionMode,
      'crossfade', 'setting legacy AutoMix stores Crossfade');
    assert.equal((await svc.setAudioTransitionMode('nope')).audioTransitionMode, 'off');
  });

  await test('settings are per profile and visual lead stays independent', async () => {
    const { profile, svc } = settingsEnv();
    await svc.setAudioTransitionMode('off');
    await svc.setTransitionLeadMs(500);
    assert.equal((await svc.getPlayerSettings()).audioTransitionMode, 'off',
      'changing the visual lead does not change the audio mode');
    profile.id = 'p2';
    profile.listener();
    const fresh = await svc.getPlayerSettings();
    assert.equal(fresh.audioTransitionMode, 'crossfade',
      'new profile gets Crossfade by default');
    assert.equal(fresh.transitionLeadMs, 1500, 'new profile gets the 1.5s default');
    profile.id = 'p1';
    profile.listener();
    const back = await svc.getPlayerSettings();
    assert.equal(back.audioTransitionMode, 'off');
    assert.equal(back.transitionLeadMs, 500, 'stored choice preserved per profile');
  });

  await test('concurrent setters merge and write in call order', async () => {
    const env = deferredSettingsEnv();
    const { svc, stored, writes } = env;
    env.setHoldWrites(true);
    // Three setters racing on the same profile: each patch
    // must survive, and storage writes must not overtake
    // each other (last writer used to drop the other patches).
    const mode = svc.setAudioTransitionMode('off');
    const duration = svc.setCrossfadeDurationMs(6000);
    const lead = svc.setTransitionLeadMs(500);
    await tick();
    assert.equal(writes.length, 1, 'writes are serialized');
    writes[0].release();
    await tick();
    assert.equal(writes.length, 2, 'second write starts after the first');
    writes[1].release();
    await tick();
    assert.equal(writes.length, 3);
    writes[2].release();
    const [, durationResult, leadResult] = await Promise.all(
      [mode, duration, lead]);
    assert.equal(durationResult.audioTransitionMode, 'off',
      'second setter merged onto the first');
    assert.equal(leadResult.audioTransitionMode, 'off');
    assert.equal(leadResult.crossfadeDurationMs, 6000);
    const persisted = JSON.parse(stored.get('p1:@loma_player_settings_v1'));
    assert.equal(persisted.audioTransitionMode, 'off');
    assert.equal(persisted.crossfadeDurationMs, 6000);
    assert.equal(persisted.transitionLeadMs, 500);
  });

  await test('profile switch during a write keeps the patch on its profile', async () => {
    const env = deferredSettingsEnv();
    const { svc, profile, stored, writes } = env;
    stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ defaultsVersion: 2, transitionLeadMs: 0, audioTransitionMode: 'crossfade' }));
    await svc.getPlayerSettings();
    const seen = [];
    svc.onPlayerSettingsChange((settings) => {
      seen.push(settings.audioTransitionMode);
    });
    env.setHoldWrites(true);
    const pending = svc.setAudioTransitionMode('off');
    await tick();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].key, 'p1:@loma_player_settings_v1');
    // Switch while the write is in flight: it must land on p1,
    // never in p2 storage/cache, and listeners must not be
    // told p2 is off.
    profile.id = 'p2';
    profile.listener();
    const seenAtSwitch = seen.length;
    await tick();
    assert.equal(stored.has('p2:@loma_player_settings_v1'), false);
    writes[0].release();
    assert.equal((await pending).audioTransitionMode, 'off');
    const fresh = await svc.getPlayerSettings();
    assert.equal(fresh.audioTransitionMode, 'crossfade',
      'incoming profile keeps its own default, not the outgoing patch');
    assert.equal(fresh.transitionLeadMs, 1500);
    assert.equal(stored.has('p2:@loma_player_settings_v1'), false,
      'outgoing patch never written under the incoming profile');
    assert.ok(!seen.slice(seenAtSwitch).includes('off'),
      'no notify presented the outgoing settings as the new profile');
    profile.id = 'p1';
    profile.listener();
    const back = await svc.getPlayerSettings();
    assert.equal(back.audioTransitionMode, 'off',
      'patch landed on the profile it was made for');
    assert.equal(back.transitionLeadMs, 0, 'other p1 fields preserved');
  });

  await test('switch during setter load; queued setter for new profile stays separate', async () => {
    const env = deferredSettingsEnv();
    const { svc, profile, stored, reads } = env;
    stored.set('p1:@loma_player_settings_v1',
      JSON.stringify({ defaultsVersion: 2, transitionLeadMs: 0, audioTransitionMode: 'off' }));
    stored.set('p2:@loma_player_settings_v1',
      JSON.stringify({ transitionLeadMs: 3000, audioTransitionMode: 'automix' }));
    env.setHoldReads(true);
    // Setter for p1 is still reading p1 when the switch happens.
    const pendingP1 = svc.setCrossfadeDurationMs(6000);
    await tick();
    assert.equal(reads.length, 1);
    profile.id = 'p2';
    profile.listener();
    const pendingP2 = svc.setTransitionLeadMs(500);
    await tick();
    assert.equal(reads.length, 1,
      'p2 setter queued behind the p1 update, not racing it');
    env.setHoldReads(false);
    reads[0]();
    assert.equal((await pendingP1).audioTransitionMode, 'off',
      'p1 patch merged onto p1 settings, not p2');
    assert.equal((await pendingP2).audioTransitionMode, 'crossfade',
      'p2 patch merged onto p2 settings (stored AutoMix migrated), not p1');
    const persistedP1 = JSON.parse(stored.get('p1:@loma_player_settings_v1'));
    assert.equal(persistedP1.crossfadeDurationMs, 6000);
    assert.equal(persistedP1.audioTransitionMode, 'off');
    assert.equal(persistedP1.transitionLeadMs, 0);
    const persistedP2 = JSON.parse(stored.get('p2:@loma_player_settings_v1'));
    assert.equal(persistedP2.transitionLeadMs, 500);
    assert.equal(persistedP2.audioTransitionMode, 'crossfade',
      'migration persisted on the next write');
    const current = await svc.getPlayerSettings();
    assert.equal(current.transitionLeadMs, 500);
    assert.equal(current.audioTransitionMode, 'crossfade');
  });

  await test('data clear reset: cleared settings never merge back', async () => {
    const env = deferredSettingsEnv();
    const { svc, profile, stored, writes } = env;
    await svc.setAudioTransitionMode('off');
    await svc.setTransitionLeadMs(500);
    // clearProfileData removed the stored key, then resets memory:
    // cache and last update must go, or the next setter would
    // merge onto off/500 and write the cleared values back.
    stored.delete('p1:@loma_player_settings_v1');
    svc.resetPlayerSettingsMemory('p1');
    const fresh = await svc.getPlayerSettings();
    assert.equal(fresh.audioTransitionMode, 'crossfade',
      'cleared profile reloads the new-profile default');
    assert.equal(fresh.transitionLeadMs, 1500);
    const patched = await svc.setTransitionLeadMs(1000);
    assert.equal(patched.audioTransitionMode, 'crossfade',
      'setter after the clear merges onto defaults, not cleared values');
    // A setter in flight when the clear lands is dropped: its
    // write must not resurrect the removed key.
    env.setHoldWrites(true);
    const pending = svc.setAudioTransitionMode('off');
    await tick();
    assert.equal(writes.length, 1);
    stored.delete('p1:@loma_player_settings_v1');
    svc.resetPlayerSettingsMemory('p1');
    writes[0].release();
    assert.equal((await pending).audioTransitionMode, 'crossfade',
      'in-flight setter dropped by the clear');
    assert.equal(stored.has('p1:@loma_player_settings_v1'), false,
      'dropped write removed again, cleared key stays gone');
    env.setHoldWrites(false);
    assert.equal((await svc.getPlayerSettings()).audioTransitionMode,
      'crossfade');
    // Resetting another (deleted) profile leaves the active
    // profile's cache and stored settings untouched.
    await svc.setAudioTransitionMode('off');
    svc.resetPlayerSettingsMemory('p2');
    assert.equal((await svc.getPlayerSettings()).audioTransitionMode,
      'off', 'active profile untouched by another profile reset');
    // App-wide clear resets every profile.
    stored.delete('p1:@loma_player_settings_v1');
    svc.resetPlayerSettingsMemory();
    assert.equal((await svc.getPlayerSettings()).audioTransitionMode,
      'crossfade', 'app-wide reset reloads defaults');
    assert.equal(profile.id, 'p1');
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
    // InProgress is only `preparing`: it must never suppress the
    // normal end-of-track advance.
    assert.equal(controller.getState(), 'preparing');
    assert.equal(controller.shouldSuppressFinish(), false);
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

  await test('state machine: preparing -> planned -> crossfading -> completed', async () => {
    const { controller, completed, args } = controllerEnv(fakeEngine([]));
    await controller.prepare(args);
    assert.equal(controller.getState(), 'preparing');
    assert.equal(controller.shouldSuppressFinish(), false,
      'preparing never suppresses finish');
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    assert.equal(controller.getState(), 'planned');
    assert.equal(controller.shouldSuppressFinish(), false,
      'planned but not started: normal advance still owns the end');
    assert.equal(controller.handleStatus({ didJustFinish: true }), false);
    assert.equal(completed.length, 0);
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(controller.getState(), 'crossfading');
    assert.equal(controller.isActive(), true);
    assert.equal(controller.shouldSuppressFinish(), true,
      'only confirmed crossfading suppresses');
    const done = ev('transitionCompleted', 'completed', { positionMillis: 4123 });
    assert.equal(controller.handleNativeEvent(done), true);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].nextIndex, 3);
    assert.equal(completed[0].positionMs, 4123,
      'incoming position preserved, not zeroed');
    assert.equal(controller.handleNativeEvent(done), false, 'seq dedupe');
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed')), false);
    assert.equal(completed.length, 1, 'exactly once');
    assert.equal(controller.shouldSuppressFinish(), false);
  });

  await test('modeChanged with preserved idle state never clears the pair (video repro)', async () => {
    // Davi video: MEGAVERSE -> Walkin On Water. prepare() calls
    // setTransitionMode first; the bridge emits
    // transitionModeChanged carrying the preserved state ('idle'
    // after load/seek). The old state dispatch read idle as a
    // seek cancellation, dropped the pair, and the real
    // CrossfadeCompleted was discarded: audio promoted, title/
    // cover/lyrics stayed on MEGAVERSE, duration/position were
    // already Walkin On Water's (2:29).
    const { controller, completed, args } = controllerEnv(fakeEngine([]));
    await controller.prepare(args);
    controller.handleNativeEvent(ev('transitionModeChanged', 'idle'));
    assert.equal(controller.getState(), 'preparing',
      'modeChanged/idle is informational, not a seek cancel');
    assert.equal(controller.isPrepared(), true);
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4000 })), true);
    assert.equal(completed.length, 1, 'identity promotes exactly once');
    assert.equal(completed[0].nextTrack.id, 'next1234567');
  });

  await test('modeChanged with preserved completed/planned state never acts on the new pair', async () => {
    const { controller, completed, args } = controllerEnv(fakeEngine([]));
    await controller.prepare(args);
    controller.handleNativeEvent(ev('transitionModeChanged', 'completed'));
    assert.equal(completed.length, 0, 'no early promotion');
    assert.equal(controller.getState(), 'preparing');
    controller.handleNativeEvent(ev('unknownAnalysisCompleted', 'planned'));
    assert.equal(controller.getState(), 'preparing',
      'unknown event does not invent a plan');
    // A real seekCompleted still cancels a planned pair.
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    assert.equal(controller.getState(), 'planned');
    controller.handleNativeEvent(ev('seekCompleted', 'idle'));
    assert.equal(controller.getState(), 'cancelled');
    assert.equal(controller.isPrepared(), false);
  });

  await test('fallback/planned copies never demote a sounding fade', async () => {
    const { controller, completed } = await plannedController();
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    controller.handleNativeEvent(ev('transitionFallback', 'crossfading',
      { stage: 'cancel-prepare-next' }));
    assert.equal(controller.getState(), 'crossfading');
    assert.equal(controller.shouldSuppressFinish(), true);
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    assert.equal(controller.getState(), 'crossfading');
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4000 })), true);
    assert.equal(completed.length, 1);
  });


  await test('status copy reconciles a completion whose first copy was dropped', async () => {
    const { controller, completed, args } = controllerEnv(fakeEngine([]));
    const done = ev('transitionCompleted', 'completed', { positionMillis: 4000 });
    assert.equal(controller.handleNativeEvent(done), true, 'no pair: reconciles identity');
    assert.equal(completed.length, 1);
    assert.equal(controller.handleStatus(done), false, 'still exactly once');
  });

  await test('pair cleared mid-prepare never reaches native prepareNext', async () => {
    const calls = [];
    let env;
    const engine = fakeEngine(calls);
    const baseSetMode = engine.setTransitionMode;
    engine.setTransitionMode = async (payload) => {
      const status = await baseSetMode(payload);
      env.controller.handleNativeEvent(ev('seekCompleted', 'idle'));
      return status;
    };
    env = controllerEnv(engine);
    assert.equal(await env.controller.prepare(env.args), false);
    assert.ok(!calls.some(([name]) => name === 'prepareNext'),
      'untracked native deck never created');
  });

  await test('canonical key: uri spelling change keeps identity', async () => {
    const h = harness();
    const { audioTransitionTrackKey } = h.load('src/utils/audioTransitionController.js');
    const a = audioTransitionTrackKey({ uri: 'https://music.youtube.com/watch?v=next1234567&list=x' });
    const b = audioTransitionTrackKey({ uri: 'https://youtu.be/next1234567?t=3' });
    const c = audioTransitionTrackKey({ videoId: 'next1234567', uri: 'https://www.youtube.com/watch?v=next1234567' });
    assert.equal(a, 'next1234567');
    assert.equal(a, b);
    assert.equal(a, c);
  });

  await test('DurationUnknown plan is fallback, never planned', async () => {
    const { controller, args } = controllerEnv(fakeEngine([]));
    await controller.prepare(args);
    controller.handleNativeEvent(ev('transitionPlanned', 'planned', {
      plan: {
        hasPlan: true, kind: 'crossfade',
        fallbackReason: 'duration-unknown',
        fadeSeconds: 0, startInSeconds: 0, exitSeconds: 0,
      },
    }));
    assert.equal(controller.getState(), 'fallback');
    assert.equal(controller.isPrepared(), false);
    assert.equal(controller.shouldSuppressFinish(), false);
  });

  await test('legacy AutoMix settings prepare as Crossfade; valid fallback plan stays planned', async () => {
    const calls = [];
    const { controller, args } = controllerEnv(fakeEngine(calls));
    await controller.prepare({
      ...args,
      settings: {
        audioTransitionMode: 'automix', crossfadeDurationMs: 6000,
        autoMixMaxDurationMs: 18000,
      },
    });
    assert.equal(calls[0][1].mode, 'crossfade',
      'legacy mode migrates before reaching the engine');
    assert.equal(calls[0][1].crossfadeDurationMs, 6000);
    assert.ok(!('autoMixMaxDurationMs' in calls[0][1]));
    assert.ok(!('autoMixMaxDurationMs' in calls[1][1]));
    assert.equal(controller.getPrepared().mode, 'crossfade');
    controller.handleNativeEvent(ev('transitionFallback', 'fallback', {
      stage: 'fallback-plan',
      plan: { ...validPlan, kind: 'crossfade', fallbackReason: 'fallback-plan' },
    }));
    assert.equal(controller.getState(), 'planned');
  });

  await test('audio engine bridges: modes off/crossfade, stored automix migrates', async () => {
    const nativeCalls = [];
    const h = harness({
      'react-native': {
        Platform: { OS: 'android' },
        NativeModules: {
          LomaAudioEngine: {
            testingBuild: true, available: true,
            setTransitionMode: async (...args) => {
              nativeCalls.push(args);
              return JSON.stringify({
                isLoaded: true,
                transition: { mode: args[0], coreMode: 'automix', state: 'idle' },
              });
            },
          },
        },
        NativeEventEmitter: class { addListener() { return { remove() {} }; } },
      },
    });
    const engine = h.load('src/services/audioEngineService.js');
    assert.deepEqual([...engine.TRANSITION_MODES], ['off', 'crossfade']);
    assert.equal(engine.normalizeTransitionMode('automix'), 'crossfade');
    const status = await engine.setTransitionMode({
      mode: 'automix', crossfadeDurationMs: 6000, autoMixMaxDurationMs: 18000,
      transitionId: 'tx-7',
    });
    assert.deepEqual(nativeCalls[0], ['crossfade', 6000, 'tx-7'],
      'native gets Crossfade at crossfadeDurationMs + audit tx');
    assert.equal(status.transition.mode, 'crossfade');
    assert.equal(status.transition.coreMode, 'crossfade',
      'a stored coreMode value is reported as Crossfade');
    assert.ok(!('autoMixMaxMs' in status.transition));
    assert.ok(!('autoMixSupported' in status.transition));
    // Windows bridge mirrors the same JS contract (source-level:
    // it imports the RNW spec, not loadable here).
    const win = fs.readFileSync(path.join(
      __dirname, '..', '..', 'LomaTunes-app-for-Windows', 'src',
      'adapters', 'audioEngine.windows.js'), 'utf8');
    assert.match(win, /TRANSITION_MODES = \['off', 'crossfade'\]/);
    assert.match(win, /normalized === 'automix'\) return 'crossfade'/);
    assert.doesNotMatch(win, /autoMixMaxMs|autoMixSupported/);
    // Native bridges carry no AutoMix shim at all:
    // setTransitionMode is off/crossfade only (+ audit tx).
    for (const rel of [
      ['LomaTunes-app-for-Windows', 'native', 'LomaTunesPlayer', 'AudioEngineFacade.cpp'],
      ['LomaTunes-app-for-Windows', 'native', 'LomaTunesPlayer', 'AudioEngineFacade.h'],
      ['LomaTunes-app-for-Windows', 'native', 'LomaTunesPlayer', 'PlayerEngine.cpp'],
      ['LomaTunes-app-for-Windows', 'native', 'LomaTunesPlayer', 'PlayerEngine.h'],
      ['LomaTunes-app-for-Windows', 'native', 'LomaTunesPlayer', 'LomaTunesPlayerModule.h'],
      ['LomaTunes-app-for-Windows', 'src', 'specs', 'NativeLomaTunesPlayer.ts'],
      ['LomaTunes-app-for-Android', 'android', 'app', 'src', 'main', 'cpp', 'LomaAudioEngineJni.cpp'],
      ['LomaTunes-app-for-Android', 'android', 'app', 'src', 'main', 'java',
        'com', 'lomatunes', 'app', 'LomaAudioEngineModule.kt'],
    ]) {
      const src = fs.readFileSync(path.join(__dirname, '..', '..', ...rel), 'utf8');
      assert.doesNotMatch(src, /automix/i, rel.join('/'));
    }
  });

  await test('stale event for another next track is dropped', async () => {
    const { controller, completed, args } = await plannedController();
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading',
      { toTrackId: 'someoneelse1' }));
    assert.equal(controller.getState(), 'planned');
    assert.equal(completed.length, 0);
    void args;
  });

  await test('next unavailable / provider blocked clears stale pair', async () => {
    const calls = [];
    const { controller, args } = await plannedController(calls);
    assert.equal(await controller.prepare({ ...args, stream: null }), false);
    assert.equal(controller.getState(), 'cancelled');
    assert.equal(controller.shouldSuppressFinish(), false);
    assert.ok(calls.some(([name]) => name === 'cancelPrepareNext'));
  });

  await test('cancel during in-flight prepare does not resurrect', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const engine = fakeEngine(calls, {
      prepareNext: async () => {
        await gate;
        return ev('nextPreparing', 'preparing', { plan: null });
      },
    });
    const { controller, args } = controllerEnv(engine);
    const preparing = controller.prepare(args);
    await new Promise((resolve) => setImmediate(resolve));
    await controller.cancel('load');
    release();
    assert.equal(await preparing, false);
    assert.equal(controller.isPrepared(), false);
    assert.equal(controller.shouldSuppressFinish(), false);
  });

  await test('duration parsing: mm:ss strings reach the engine as ms', async () => {
    const h = harness();
    const { parseTrackDurationMs, isValidTransitionPlan } =
      h.load('src/utils/audioTransitionController.js');
    assert.equal(parseTrackDurationMs({ duration: '3:45' }), 225000);
    assert.equal(parseTrackDurationMs({ duration: '1:02:03' }), 3723000);
    assert.equal(parseTrackDurationMs({ duration: 225 }), 225000);
    assert.equal(parseTrackDurationMs({ durationMs: 1234 }), 1234);
    assert.equal(parseTrackDurationMs({ duration: '00:00' }), 0);
    assert.equal(isValidTransitionPlan(validPlan), true);
    assert.equal(isValidTransitionPlan({ ...validPlan, fadeSeconds: 0 }), false);
    const meta = h.load('src/utils/streamMetadata.js');
    const source = meta.createPlaybackSource(
      { url: 'https://media.test/a.m4a' }, 'audio',
      { title: 'Song', duration: '3:45', videoId: 'abc12345678' },
    );
    assert.equal(source.durationMillis, 225000);
    assert.equal(source.trackId, 'abc12345678');
  });

  await test('skip during crossfading completes via engine; before, it does not', async () => {
    const calls = [];
    const { controller, completed } = await plannedController(calls);
    assert.equal(await controller.skip(), false, 'planned: normal next runs');
    assert.equal(completed.length, 0);
    controller.notePosition({ positionMs: 197000, durationMs: 200000 });
    assert.equal(controller.isActive(), false,
      'position alone never proves the transition started');
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(await controller.skip(), true);
    assert.ok(calls.some(([name]) => name === 'skipToNext'));
    assert.equal(completed.length, 1);
    assert.equal(completed[0].source, 'skip');
    assert.equal(completed[0].positionMs, 4000);
  });

  await test('failed skipToNext never promotes in JS', async () => {
    const { controller, completed } = await plannedController([], {
      skipToNext: async () => ev('transitionFallback', 'crossfading',
        { result: 'invalid-state', stage: 'skip-to-next' }),
    });
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(await controller.skip(), false);
    assert.equal(completed.length, 0);
    assert.equal(controller.getState(), 'crossfading');
  });

  await test('seek cancels and re-prepares the transition', async () => {
    const calls = [];
    const { controller, args } = controllerEnv(fakeEngine(calls));
    await controller.prepare(args);
    calls.length = 0;
    assert.equal(await controller.cancelAndReprepare(args), true);
    assert.deepEqual(calls.map(([name]) => name),
      ['cancelPrepareNext', 'setTransitionMode', 'prepareNext']);
    assert.equal(calls[0][1].reason, 'seek');
    assert.equal(controller.getState(), 'preparing',
      're-prepared, awaiting native planned confirmation');
    assert.equal(controller.isActive(), false);
  });

  await test('cancel next-unavailable/mode-off during crossfading keeps pair, completed promotes', async () => {
    const calls = [];
    const { controller, completed } = await plannedController(calls);
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(await controller.cancel('next-unavailable'), false);
    assert.equal(controller.getState(), 'crossfading');
    assert.equal(controller.shouldSuppressFinish(), true);
    assert.equal(await controller.cancel('mode-off'), false);
    assert.equal(controller.getPrepared().nextIndex, 3, 'pair identity kept');
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4000 })), true);
    assert.equal(completed.length, 1, 'promotion not lost');
    assert.equal(completed[0].nextTrack.id, 'next1234567');
  });

  await test('prepare during crossfading with re-extracted URL is a no-op', async () => {
    const calls = [];
    const { controller, completed, args } = await plannedController(calls);
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    calls.length = 0;
    assert.equal(await controller.prepare({
      ...args, stream: { url: 'https://media.test/renewed', headers: null },
    }), true);
    assert.equal(controller.getState(), 'crossfading', 'not demoted to preparing');
    assert.equal(calls.length, 0, 'no second prepareNext mid-fade');
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4000 })), true);
    assert.equal(completed.length, 1);
  });

  await test('superseding cancel refused by engine keeps pair for completion', async () => {
    const calls = [];
    const engine = fakeEngine(calls);
    engine.cancelPrepareNext = async () => ev('transitionStarted', 'crossfading',
      { result: 'invalid-state' });
    const { controller, completed, args } = controllerEnv(engine);
    await controller.prepare(args);
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(await controller.cancel('seek'), false);
    assert.equal(controller.getState(), 'crossfading');
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4000 })), true);
    assert.equal(completed.length, 1);
  });

  await test('identity sync wiring: generation claim, queue search, stale guards', () => {
    const playback = read('src/screens/player/usePlayerPlayback.js');
    // Completion claims chain+generation so a stale load of the
    // previous track cannot republish title/cover/lyrics.
    assert.match(playback, /activeChainRef\.current = \+\+chainCounterRef\.current;\s*\n\s*loadGenerationRef\.current \+= 1;/);
    // Track resolved by identity (queue search + done.nextTrack),
    // not only by the index captured at prepare time.
    assert.match(playback, /q\.findIndex\(/);
    assert.match(playback, /done\.nextTrack/);
    assert.match(playback, /queueIndexRef\.current === done\.nextIndex/);
    assert.match(playback, /done\.nextIndex < 0\)\) return;/);
    // Real incoming duration/position, never zeroed.
    assert.match(playback, /parseTrackDurationMs\(nextTrack\)/);
    const player = read('src/screens/Player.js');
    assert.match(player, /const stillDisplayed = \(\) => key === trackKeyOf\(currentTrackRef\.current\);/);
    assert.match(player, /!stillDisplayed\(\)\) return;/);
    const mini = read('src/services/miniPlayerService.js');
    assert.match(mini, /transitionCompleted: status\.transitionCompleted === true/);
  });

  await test('player settings menu UI: section, mode rows, conditional controls', () => {
    const menu = read('src/screens/player/PlayerSettingsMenu.js');
    assert.match(menu, /Transição entre músicas/);
    // Redesigned compact dropdown: one row per mode, labelled
    // Desligada/Crossfade (AutoMix removed), each row wired to
    // its mode and showing the check only while selected.
    assert.doesNotMatch(menu, /Transição de áudio:/);
    assert.match(menu, /row\('audio-transition-off', '○', 'Desligada',\s*\n\s*\(\) => changeAudioTransitionMode\('off'\),\s*\n\s*audioTransitionMode === 'off' \? '✓' : ''\)/);
    assert.match(menu, /row\('audio-transition-crossfade', '⇄', 'Crossfade',\s*\n\s*\(\) => changeAudioTransitionMode\('crossfade'\),\s*\n\s*audioTransitionMode === 'crossfade' \? '✓' : ''\)/);
    assert.doesNotMatch(menu, /AutoMix|automix|setAutoMix/);
    // The Crossfade duration slider renders only under Crossfade.
    assert.match(menu, /audioTransitionMode === 'crossfade' && sliderRow\(\s*\n\s*'crossfade-duration', 'Duração do Crossfade',/);
    assert.match(menu, /setAudioTransitionMode/);
    assert.match(menu, /setCrossfadeDurationMs/);
    assert.match(menu, /Configurar letras/);
    // Visual lead controls remain, independent from the audio mode.
    assert.match(menu, /transitionLeadMs > 0 \? 'Transição LomaMix' : 'Transição LomaMix: desligada'/);
    assert.match(menu, /TRANSITION_LEAD_DEFAULT_MS/);
    // Moved out of Profile: account/recommendations/hot update stay.
    const profile = read('src/screens/profile/ProfileActions.js');
    assert.doesNotMatch(profile, /Transição entre músicas|Configurar letras/);
    assert.match(profile, /Pegar arquivos do GitHub/);
    assert.match(profile, /Recomendações: YouTube/);
    assert.doesNotMatch(read('src/screens/Profile.js'), /LyricsPickerModal/);
  });

  await test('three-dot menu focus: Android D-pad group, back closes, focus returns', () => {
    const player = read('src/screens/Player.js');
    assert.match(player, /id="player-settings-menu-button"\s*\n\s*group="player"/);
    assert.match(player, /⋮/);
    const menu = read('src/screens/player/PlayerSettingsMenu.js');
    // Every item is a Focusable in the menu group (visible ring
    // on Android; inert wrapper + mouse/touch on Windows).
    assert.match(menu, /group="player-settings-menu"/);
    assert.match(menu, /setActiveGroups\(\['player-settings-menu'\]/);
    assert.match(menu, /pushBackHandler\(close\)/);
    assert.match(menu, /hardwareBackPress/);
    assert.match(menu, /FocusManager\.focus\('player-settings-lyrics'\)/);
    assert.match(menu, /FocusManager\.focus\('player-settings-menu-button'\)/);
    assert.match(menu, /returnFocusId="player-settings-menu-button"/);
    // Overlay is the root view (fragment root did not paint on
    // Windows Fabric: three dots showed nothing, 0.3.8Testing).
    assert.doesNotMatch(menu, /return \(\s*<>\s*\{visible && \(/);
    assert.match(menu, /if \(lyricsVisible\) \{/);
    assert.match(menu, /panel: \{[^}]*backgroundColor: '#212121'/);
    for (const id of ['lyrics', 'audio-transition-off',
      'audio-transition-crossfade']) {
      assert.ok(menu.includes(`'${id}'`), `menu item ${id} focusable`);
    }
    // No close row in the compact dropdown: Back and a click
    // outside close it (asserted above and below).
    assert.doesNotMatch(menu, /row\('close'/);
    // Duration steppers are generated per slider row
    // (`<slider>-minus` / `<slider>-plus`, both Focusables), so
    // every slider keeps its D-pad -/+ pair.
    assert.match(menu, /stepper\(`\$\{id\}-minus`, '−'/);
    assert.match(menu, /stepper\(`\$\{id\}-plus`, '\+'/);
    for (const id of ['transition-lead', 'crossfade-duration']) {
      assert.ok(menu.includes(`'${id}'`), `slider ${id} steppers focusable`);
    }
  });

  await test('three-dot menu renders in Windows adapters, not only Android views', () => {
    // Regression (Davi 0.3.9Testing): Player.js passed
    // playerSettingsMenu to both views and the Android views
    // rendered it, but the .windows.js adapters never did -- the
    // button set state and nothing mounted on Windows.
    for (const rel of ['PlayerAudioView.windows.js', 'PlayerVideoView.windows.js']) {
      const adapter = fs.readFileSync(path.join(
        __dirname, '..', '..', 'LomaTunes-app-for-Windows', 'src',
        'adapters', rel), 'utf8');
      assert.match(adapter, /playerSettingsMenu,\n/, `${rel} destructures the menu`);
      assert.match(adapter, /\{playerSettingsMenu\}/, `${rel} renders the menu`);
    }
    for (const rel of ['src/screens/player/PlayerAudioView.js',
      'src/screens/player/PlayerVideoView.js']) {
      assert.match(read(rel), /\{playerSettingsMenu\}/, `${rel} renders the menu`);
    }
  });

  await test('player wiring: prefetch prepare, completed advance, skip, seek', () => {
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /getPrefetchedStream\(nextTrack, 'audio'\)/);
    assert.match(playback, /onPrefetchChange/);
    assert.match(playback, /onPlayerSettingsChange/);
    assert.match(playback, /handleStatus\(status\)/);
    assert.match(playback, /addTransitionListener/);
    assert.match(playback, /handleNativeEvent\(event\)/);
    assert.match(playback, /adoptTransitionTrack\(nextTrack\)/);
    assert.doesNotMatch(playback, /positionRef\.current = 0;\s*\n\s*setPosition\(0\);\s*\n\s*desiredPlayingRef/);
    const media = read('src/services/mediaService.js');
    assert.match(media, /transitionCompleted: status\.transitionCompleted/);
    assert.match(media, /export function adoptTransitionTrack/);
    const player = read('src/screens/Player.js');
    assert.match(player, /transition: status\.transition/);
    assert.match(playback, /shouldSuppressFinish\(\)/);
    assert.match(playback, /isActive\(\)[\s\S]{0,200}audioTransitionRef\.current\.skip\(\)/);
    assert.match(playback, /cancelAndReprepare/);
    assert.match(playback, /reprepareAudioTransitionAfterSeek/);
    // The visual lead hook is untouched by the audio mode.
    const visual = read('src/screens/player/useLomaMixTransition.js');
    assert.match(visual, /settings\.transitionLeadMs/);
    assert.doesNotMatch(visual, /audioTransitionMode/);
  });


  await test('watchdog suspends while paused mid-fade, re-arms on resume', async () => {
    const h = harness();
    const { createAudioTransitionController } =
      h.load('src/utils/audioTransitionController.js');
    let stuck = 0;
    const controller = createAudioTransitionController({
      getEngine: async () => fakeEngine([]),
      onCompleted: () => {},
      onStuck: () => { stuck += 1; },
      watchdogSlackMs: 30,
    });
    const args = {
      settings: crossfade, currentTrack: track('current1234'),
      nextTrack: track('next1234567'), nextIndex: 3, stream,
    };
    await controller.prepare(args);
    controller.handleNativeEvent(ev('transitionPlanned', 'planned', {
      plan: { ...validPlan, fadeSeconds: 0.05 },
    }));
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    controller.notePlayback(false);
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(stuck, 0, 'long pause never advances/plays on its own');
    assert.equal(controller.getState(), 'crossfading');
    controller.notePlayback(true);
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(stuck, 1, 'resumed fade that never completes falls back once');
    assert.equal(controller.getState(), 'fallback');
  });

  await test('abandon drops superseded fade: no watchdog, no promotion', async () => {
    const { controller, completed } = await plannedController([]);
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    assert.equal(controller.abandon('load-superseded'), true);
    assert.equal(controller.shouldSuppressFinish(), false);
    assert.equal(controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4000 })), false);
    assert.equal(completed.length, 0);
  });

  await test('completed without position estimates fade, never 0:00', async () => {
    const { controller, completed } = await plannedController([]);
    controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 0 }));
    assert.equal(completed.length, 1);
    assert.equal(completed[0].positionMs, 4000, 'plan fade estimate');
  });

  await test('snapshot/adopt hands live pair to the returning Player', async () => {
    const first = await plannedController([]);
    first.controller.handleNativeEvent(ev('transitionStarted', 'crossfading'));
    const snap = first.controller.snapshot();
    const second = controllerEnv(fakeEngine([]));
    assert.equal(second.controller.adopt(snap), true);
    assert.equal(second.controller.getState(), 'crossfading');
    assert.equal(second.controller.shouldSuppressFinish(), true);
    assert.equal(second.controller.handleNativeEvent(
      ev('transitionCompleted', 'completed', { positionMillis: 4100 })), true);
    assert.equal(second.completed.length, 1, 'promotes once in new Player');
    assert.equal(first.completed.length, 0);
  });

  await test('neighbor wiring: seek/previous/flip blocked mid-fade, pause preserved', () => {
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /Seek ignorado durante transição de áudio/);
    assert.match(playback, /Anterior ignorada durante transição de áudio/);
    assert.match(playback, /Troca de modo ignorada durante transição de áudio/);
    assert.match(playback, /if \(modeSwitchingRef\.current\) return false;/,
      'no re-prepare under a flip');
    assert.match(playback, /notePlayback\(desiredPlayingRef\.current\)/);
    assert.match(playback, /notePlayback\(status\.isPlaying === true\)/);
    assert.match(playback, /const shouldPlay = desiredPlayingRef\.current !== false;/);
    assert.match(playback, /if \(transitionCompletedNow\) return;/,
      'outgoing sample never published over promoted track');
    assert.match(playback, /abandon\('load-superseded'\)/);
    assert.match(playback, /detachedTransitionSession = \{/);
    assert.match(playback, /audioTransitionRef\.current\.adopt\(snap\)/);
    assert.doesNotMatch(playback, /if \(offTransition\) offTransition\(\);/,
      'listener survives leaving the Player');
  });


  await test('empty diagnostic never renders all-Não-disponível box', () => {
    const h = harness();
    const errors = h.load('src/utils/errors.js');
    assert.equal(errors.hasDiagnosticEvidence({}), false);
    assert.equal(errors.hasDiagnosticEvidence(null), false);
    assert.equal(errors.hasDiagnosticEvidence({ code: 'X' }), true);
    const normalized = errors.withRetryContext({}, { attempts: [{}] });
    assert.ok(normalized.code && normalized.stage && normalized.source,
      'empty shell rebuilt with real code/stage/source');
    assert.doesNotMatch(normalized.message, /Não disponível/);
    assert.doesNotMatch(errors.formatStreamDebug({}), /Não disponível/);
    assert.doesNotMatch(errors.formatStreamError({ mediaType: 'audio' }),
      /Não disponível/);
    const pause = errors.createStreamDiagnostic(new Error('boom'),
      { stage: 'PLAYER_PAUSE', mediaType: 'audio' });
    assert.equal(pause.code, 'PLAYER_PAUSE_ERROR');
    assert.match(pause.message, /boom/);
  });

  await test('error box lifecycle: cleared on successful playback', () => {
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /hasDiagnosticEvidence\(diagnostic\)/);
    assert.match(playback, /status\.isLoaded && status\.isPlaying && errorDiagnostic/);
    assert.match(playback, /errorDiagnostic\.mediaType === mediaTypeRef\.current/);
    const media = read('src/services/mediaService.js');
    assert.match(media, /isPlaying: diagnosticOptions\.shouldPlay !== false, didJustFinish: false, error: null, errorCode: null, diagnostic: null/);
  });

  await test('completed with lost pair reconciles identity once', () => {
    const { controller, completed } = controllerEnv(fakeEngine([]));
    const done = ev('transitionCompleted', 'completed', { positionMillis: 4200 });
    assert.equal(controller.handleNativeEvent(done), true);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].nextKey, 'next1234567');
    assert.equal(completed[0].positionMs, 4200);
    controller.handleNativeEvent(done);
    assert.equal(completed.length, 1, 'duplicate status copy deduped');
  });

  await test('next lyrics below during fade, controls preserved, clock resets', () => {
    const player = read('src/screens/Player.js');
    assert.match(player, /showNextLyrics/);
    assert.match(player, /nextLyricsClockRef/);
    assert.match(player, /interactive=\{false\}/);
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /preserveLyrics/);
    assert.match(playback, /Fresh clock for the promoted track/);
    assert.doesNotMatch(player, /preparingUrl=\{preparingUrl\}\s+preparingUrl=/);
  });

  await test('preserved idle/completed status snapshots never kill or re-promote', async () => {
    const { controller, completed, args } = controllerEnv(fakeEngine([]));
    await controller.prepare(args);
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    assert.equal(controller.getState(), 'planned');
    // Load/unload snapshot: event name cleared, state idle,
    // seq from before this controller existed.
    controller.handleStatus({ transition: { event: '', state: 'idle', eventSeq: seq + 100, toTrackId: '' } });
    assert.equal(controller.getState(), 'planned', 'idle snapshot keeps pair');
    assert.equal(controller.isPrepared(), true);
    // TrackUnloaded snapshot: old completed event, state idle.
    const { controller: c2, completed: done2 } = controllerEnv(fakeEngine([]));
    assert.equal(c2.handleStatus({ transition: {
      event: 'transitionCompleted', state: 'idle', eventSeq: seq + 200,
      toTrackId: 'next1234567' } }), false);
    assert.equal(done2.length, 0, 'idle completed snapshot does not promote');
    assert.equal(completed.length, 0);
    // Menu: Crossfade option above the visual lead, no scroll needed.
    const menu = read('src/screens/player/PlayerSettingsMenu.js');
    assert.ok(menu.indexOf('Transição entre músicas')
      < menu.indexOf('Transição LomaMix'), 'crossfade section first');
    assert.match(menu, /audio-transition-crossfade/);
    // Panel bounded by the real window height, never a percentage
    // of the overscan modal wrapper (options cut off top/bottom).
    assert.match(menu, /useWindowDimensions/);
    assert.match(menu, /maxHeight: panelMaxHeight/);
    assert.doesNotMatch(menu, /maxHeight: '95%'/);
    // Backdrop locks the Player behind and click outside closes;
    // the panel claims touches starting inside it. No ancestor
    // claims move responder, or it would fight the duration
    // slider once a drag leaves the track's bounds.
    assert.match(menu, /onStartShouldSetResponder=\{\(\) => true\}/);
    assert.doesNotMatch(menu, /onMoveShouldSetResponder=/);
    assert.match(menu, /style=\{styles\.overlay\}\s*\n\s*onPress=\{onClose\}/);
  });

  await test('crossfade audit: transitionId correlates prepare/native/cancel, no URL logged', async () => {
    const h = harness();
    const { createAudioTransitionController, parseTransitionAuditLine } =
      h.load('src/utils/audioTransitionController.js');
    const diags = [];
    const calls = [];
    const controller = createAudioTransitionController({
      getEngine: async () => fakeEngine(calls),
      onCompleted: () => {},
      onDiagnostic: (d) => diags.push(d),
    });
    const args = {
      settings: crossfade, currentTrack: track('current1234'),
      nextTrack: track('next1234567'), nextIndex: 1,
      stream: { ...stream, ext: 'm4a', protocol: 'https',
        latencyMs: 1234, fromCache: false },
      reason: 'prefetch-change',
    };
    await controller.prepare(args);
    const started = diags.find((d) => d.event === 'transition_prepare_started');
    assert.ok(started, 'prepare_started logged');
    assert.match(started.transitionId, /^tx-\d+$/);
    assert.equal(started.prepareReason, 'prefetch-change');
    assert.equal(started.nextKey, 'next1234567');
    assert.equal(started.extra.extractionLatencyMs, 1234);
    // transitionId rides to the native prepareNext payload.
    const prepareCall = calls.find(([name]) => name === 'prepareNext');
    assert.equal(prepareCall[1].transitionId, started.transitionId);
    assert.equal(prepareCall[1].reason, 'prefetch-change');
    // Native audit line: logged, parsed, state untouched.
    const stateBefore = controller.getState();
    const handled = controller.handleNativeEvent({
      event: 'transitionDiagnostic',
      audit: `tx=${started.transitionId} ev=planning deck=both `
        + 'curDurMs=200000 nextDurMs=180000 validPlan=1 fadeMs=4000 '
        + 'updatePlanCalled=0 why=mixer-rebuild-next-installed',
    });
    assert.equal(handled, false);
    assert.equal(controller.getState(), stateBefore);
    const native = diags.find((d) => d.event === 'native_audit');
    assert.equal(native.transitionId, started.transitionId);
    assert.equal(native.audit.ev, 'planning');
    assert.equal(native.audit.curDurMs, 200000);
    assert.equal(native.audit.updatePlanCalled, 0);
    // Cancel carries reason + same transitionId.
    await controller.cancel('seek');
    const cancel = diags.find((d) => d.event === 'transition_cancel_requested');
    assert.equal(cancel.reason, 'seek');
    assert.equal(cancel.transitionId, started.transitionId);
    // No diagnostic ever contains the stream URL or headers.
    const blob = JSON.stringify(diags);
    assert.ok(!blob.includes('media.test'), 'stream URL never logged');
    assert.ok(!blob.includes('bytes=0-'), 'headers never logged');
    // Parser drops malformed/oversized tokens.
    assert.deepEqual({ ...parseTransitionAuditLine('tx=tx-1 ev=x bad token=') },
      { tx: 'tx-1', ev: 'x' });
    assert.equal(parseTransitionAuditLine(''), null);
    assert.equal(parseTransitionAuditLine(null), null);
  });

  await test('crossfade audit wiring: diagnostics sink + extraction + native plumbing', async () => {
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /Crossfade audit:/);
    assert.match(playback, /extraction-not-ready/);
    assert.match(playback, /getPrefetchState/);
    assert.match(playback, /reason: 'prefetch-change'/);
    assert.match(playback, /reason: 'status-tick'/);
    assert.match(playback, /seek_reprepare/);
    const prefetch = read('src/services/prefetchService.js');
    assert.match(prefetch, /extraction_success/);
    assert.match(prefetch, /extraction_failed/);
    assert.match(prefetch, /auditEvent: 'extraction'/);
    const facade = fs.readFileSync(path.join(__dirname, '..', '..',
      'LomaTunes-app-for-Windows/native/LomaTunesPlayer/AudioEngineFacade.cpp'), 'utf8');
    assert.match(facade, /TransitionDiagnostic/);
    assert.match(facade, /crossfade_audit /);
    assert.match(facade, /transitionDiagnostic/);
    const core = fs.readFileSync(path.join(__dirname, '..', '..',
      'shared/native/loma-audio-engine/src/PublicApi.cpp'), 'utf8');
    for (const ev of ['prepare_next', 'decoder_open_start', 'decode_start',
      'prebuffer_result', 'next_installed', 'planning', 'update_plan',
      'transition_start', 'transition_progress', 'transition_complete',
      'transition_waiting', 'cancel_applied']) {
      assert.ok(core.includes(`ev=${ev}`) || core.includes(`mixerAudit("${ev}"`), `core audit ${ev}`);
    }
    assert.ok(!core.includes('track.input +'), 'input never in audit line');
  });


  await test('crossfade audit: no stale tx after pair is gone', async () => {
    const h = harness();
    const { createAudioTransitionController } =
      h.load('src/utils/audioTransitionController.js');
    const diags = [];
    const calls = [];
    const controller = createAudioTransitionController({
      getEngine: async () => fakeEngine(calls),
      onCompleted: () => {},
      onDiagnostic: (d) => diags.push(d),
    });
    const args = {
      settings: crossfade, currentTrack: track('current1234'),
      nextTrack: track('next1234567'), nextIndex: 1,
      stream, reason: 'status-tick',
    };
    await controller.prepare(args);
    const started = diags.find((d) => d.event === 'transition_prepare_started');
    // setTransitionMode payload carries the same tx (adapters
    // forward it to the native bridges; wiring asserted below).
    const modeCall = calls.find(([name]) => name === 'setTransitionMode');
    assert.equal(modeCall[1].transitionId, started.transitionId);
    await controller.cancel('seek');
    const cancelResult = diags.find(
      (d) => d.event === 'transition_cancel_result');
    assert.equal(cancelResult.transitionId, started.transitionId);
    diags.length = 0;
    // No pair: a dropped event and a no-op cancel must not
    // inherit the cancelled pair's transitionId.
    controller.handleNativeEvent(ev('transitionPlanned', 'planned'));
    await controller.cancel('next-unavailable');
    assert.ok(diags.length > 0);
    for (const d of diags) {
      assert.equal(d.transitionId, null,
        `${d.event} must not carry stale ${started.transitionId}`);
    }
    const src = read('src/utils/audioTransitionController.js');
    assert.ok(!src.includes('lastTransitionId'),
      'stale-tx fallback removed');
  });

  await test('crossfade audit wiring: tx forwarding + Android drain + refused cancel', async () => {
    const root = path.join(__dirname, '..', '..');
    const readRoot = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    // Both JS adapters forward transitionId to native.
    for (const rel of [
      'LomaTunes-app-for-Android/src/services/audioEngineService.js',
      'LomaTunes-app-for-Windows/src/adapters/audioEngine.windows.js',
    ]) {
      const src = readRoot(rel);
      assert.match(src, /transitionId = String\(mode\.transitionId/);
      assert.match(src, /setTransitionMode\(\s*normalized,[\s\S]*?transitionId,\s*\)/);
    }
    // Windows native chain carries it to the facade/core.
    assert.match(readRoot(
      'LomaTunes-app-for-Windows/src/specs/NativeLomaTunesPlayer.ts'),
      /transitionId: string/);
    assert.match(readRoot(
      'LomaTunes-app-for-Windows/native/LomaTunesPlayer/LomaTunesPlayerModule.h'),
      /std::string transitionId/);
    const facade = readRoot(
      'LomaTunes-app-for-Windows/native/LomaTunesPlayer/AudioEngineFacade.cpp');
    assert.match(facade, /ev=facade_load/);
    assert.match(facade, /"crossfade_audit tx=" \+ AuditToken\(loadTx\)/);
    assert.match(facade, /ev=facade_cancel_prepare_next[\s\S]*?refused=1/);
    assert.ok(!facade.includes('"crossfade_audit ev='),
      'every facade audit line carries tx=');
    // Android: Kotlin passes auditId/reason + tx, drains the
    // JNI audit queue to JS/logcat; JNI queues
    // TransitionDiagnostic without touching eventSeq and
    // stamps auditId on the core track.
    const kotlin = readRoot(
      'LomaTunes-app-for-Android/android/app/src/main/java/com/lomatunes/app/LomaAudioEngineModule.kt');
    assert.match(kotlin, /nativeSetTransitionMode\(mode, crossfadeMs, transitionId\)/);
    assert.match(kotlin, /track\.optString\("transitionId"\)/);
    assert.match(kotlin, /track\.optString\("auditReason"\)/);
    assert.match(kotlin, /nativeDrainAuditLines/);
    assert.match(kotlin, /transitionDiagnostic/);
    const jni = readRoot(
      'LomaTunes-app-for-Android/android/app/src/main/cpp/LomaAudioEngineJni.cpp');
    assert.match(jni, /EventType::TransitionDiagnostic/);
    assert.match(jni, /QueueAuditLocked\(holder, ev\.audit\)/);
    assert.match(jni, /track\.auditId = tx/);
    assert.match(jni, /track\.auditReason = reason/);
    assert.match(jni, /ev=jni_cancel_prepare_next[\s\S]*?refused=1/);
    assert.match(jni, /nativeDrainAuditLines/);
    // Core: pair id adopted only on install, waiting capped.
    const core = readRoot(
      'shared/native/loma-audio-engine/src/PublicApi.cpp');
    const adoptSites = core.match(/setPairAuditId\(track\.auditId\)/g) || [];
    assert.equal(adoptSites.length, 1,
      'prepareNext must not adopt before install');
    assert.match(core, /kWaitingAuditCap = 10/);
    assert.match(core, /waitingSignature/);
    assert.match(core, /result=enqueue-failed/);
    assert.match(core, /ev=planning_skipped deck=both pairTx=/);
    // Warn level covers native audit names + refused/failure.
    const playback = read('src/screens/player/usePlayerPlayback.js');
    assert.match(playback, /refused\|rejected\|invalid\|waiting/);
    assert.match(playback, /diag\.audit\?\.ev/);
  });

  console.log(`\n${count} audio-transition tests passed`);
})().catch((error) => { console.error(error); process.exit(1); });
