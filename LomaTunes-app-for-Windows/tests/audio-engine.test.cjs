const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';
const W = 'LomaTunes-app-for-Windows/';
const { buildLoadRequest, normalizeStatus } = require('../src/adapters/playerLogic.cjs');

function loadPolicy() {
  const src = read(A + 'src/utils/audioEnginePolicy.js').replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(
    src + '\nthis.api = {shouldUseAudioEngine, isAudioEngineErrorCode, normalizeAudioEngineEnabled};',
    sandbox,
  );
  return sandbox.api;
}

test('audio engine policy: opt-in, available, audio-only, rate 1', () => {
  const p = loadPolicy();
  assert.equal(p.shouldUseAudioEngine({ enabled: true, available: true, rate: 1, mediaType: 'audio' }), true);
  assert.equal(p.shouldUseAudioEngine({ enabled: false, available: true, rate: 1, mediaType: 'audio' }), false);
  assert.equal(p.shouldUseAudioEngine({ enabled: true, available: false, rate: 1, mediaType: 'audio' }), false);
  assert.equal(p.shouldUseAudioEngine({ enabled: true, available: true, rate: 1.5, mediaType: 'audio' }), false);
  assert.equal(p.shouldUseAudioEngine({ enabled: true, available: true, rate: 1, mediaType: 'video' }), false);
  assert.equal(p.shouldUseAudioEngine({}), false);
  assert.equal(p.isAudioEngineErrorCode('AUDIO_ENGINE_LOAD_FAILED'), true);
  assert.equal(p.isAudioEngineErrorCode('PLAYER_LOAD_ERROR'), false);
  assert.equal(p.normalizeAudioEngineEnabled(true), true);
  assert.equal(p.normalizeAudioEngineEnabled('true'), false);
});

test('playerLogic: audioEngine flag only for audio, duration plumbed', () => {
  const audio = buildLoadRequest(
    { uri: 'https://example.invalid/a.m4a', durationMillis: 123000 },
    { audioEngine: true },
    'audio',
  );
  assert.equal(audio.audioEngine, true);
  assert.equal(audio.durationMs, 123000);
  const video = buildLoadRequest(
    { uri: 'https://example.invalid/v.mp4', ext: 'mp4' },
    { audioEngine: true },
    'video',
  );
  assert.equal(video.audioEngine, false);
  const off = buildLoadRequest({ uri: 'https://example.invalid/a.m4a' }, {}, 'audio');
  assert.equal(off.audioEngine, false);
  assert.equal(normalizeStatus({ audioEngine: true }).audioEngine, true);
  assert.equal(normalizeStatus({}).audioEngine, false);
});

test('settings default off, toggle Testing-only, fallback wired', () => {
  const settings = read(A + 'src/services/playerSettingsService.js');
  assert.match(settings, /audioEngineEnabled: value\?\.audioEngineEnabled === true/);
  assert.match(settings, /setAudioEngineEnabled/);

  const profile = read(A + 'src/screens/profile/ProfileActions.js');
  assert.match(profile, /isAudioEngineToggleVisible\(\)/);
  assert.match(profile, /Motor de áudio LomaAudioEngine \(Testing\)/);

  const adapter = read(W + 'src/adapters/expo-av.windows.js');
  assert.match(adapter, /AUDIO_ENGINE_/);
  assert.match(adapter, /audioEngine: false/); // MediaPlayer retry

  const media = read(A + 'src/services/mediaService.js');
  assert.match(media, /createEngineSound/);
  assert.match(media, /fallback ExoPlayer/);
  assert.match(media, /audioEngine: useAudioEngine/);

  const metro = read(W + 'metro.config.js');
  assert.match(metro, /audioEngineService/);
  assert.match(metro, /audioEngine\.windows\.js/);
});

test('native gates: Testing identity, no crossfade, video untouched', () => {
  const player = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(player, /lomatunes_identity::IsTesting\(\)/);
  assert.match(player, /AUDIO_ENGINE_UNAVAILABLE/);
  // Video branch still WebVideoEngine; engine unloaded on flip.
  assert.match(player, /WebVideoEngine::Instance\(\)\.Load/);
  assert.match(player, /Flip to clip: the audio engine must not sound/);

  const facade = read(W + 'native/LomaTunesPlayer/AudioEngineFacade.cpp');
  assert.match(facade, /crossfadeEnabled = false/);
  assert.doesNotMatch(facade, /prepareNext/);

  const kotlin = read(A + 'android/app/src/main/java/com/lomatunes/app/LomaAudioEngineModule.kt');
  assert.match(kotlin, /LOMA_AUDIO_ENGINE_TESTING/);
  assert.match(kotlin, /libffmpeg\.so/);
  assert.match(kotlin, /AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK/);

  const gradle = read(A + 'android/app/build.gradle');
  assert.match(gradle, /lomaAudioEngineTesting/);
  assert.match(gradle, /if \(lomaAudioEngineTesting\) \{\s*\n\s*externalNativeBuild/);
});

test('ffmpeg payload: decoders and network added, LGPL kept', () => {
  const pin = JSON.parse(read(W + 'installer/ffmpeg-payload.json'));
  const flags = pin.configureFlags.join(' ');
  assert.match(flags, /--enable-network/);
  assert.match(flags, /--enable-schannel/);
  assert.match(flags, /--enable-decoder=aac,mp3float,opus,vorbis/);
  assert.match(flags, /--enable-protocol=file,http,https/);
  assert.match(flags, /--enable-muxer=f32le/);
  assert.doesNotMatch(flags, /--disable-network|--enable-gpl|--enable-nonfree/);
  assert.equal(pin.license, 'LGPL-2.1-or-later');
});
