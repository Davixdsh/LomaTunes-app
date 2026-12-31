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

test('audio engine policy: only mechanism in Testing, audio-only', () => {
  const p = loadPolicy();
  assert.equal(p.shouldUseAudioEngine({ testingBuild: true, mediaType: 'audio' }), true);
  assert.equal(p.shouldUseAudioEngine({ testingBuild: false, mediaType: 'audio' }), false);
  assert.equal(p.shouldUseAudioEngine({ testingBuild: true, mediaType: 'video' }), false);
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
  // Track identity must reach the native engine (analysis cache
  // key); dropping it made every load "current".
  const identified = buildLoadRequest(
    { uri: 'https://example.invalid/a.m4a', trackId: 'vid123' },
    { audioEngine: true },
    'audio',
  );
  assert.equal(identified.trackId, 'vid123');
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

test('Testing: no toggle, no fallback, failures surfaced', () => {
  const profile = read(A + 'src/screens/profile/ProfileActions.js');
  assert.match(profile, /isAudioEngineToggleVisible\(\)/);
  assert.match(profile, /Motor de áudio: LomaAudioEngine \(Testing\)/);
  assert.doesNotMatch(profile, /toggleAudioEngine|setAudioEngineEnabled/);

  const adapter = read(W + 'src/adapters/expo-av.windows.js');
  assert.match(adapter, /appIdentity\?\.testing === true && this\.mediaType === 'audio'/);
  assert.match(adapter, /request\.audioEngine = true/);
  assert.doesNotMatch(adapter, /audioEngine: false/); // no MediaPlayer retry

  const media = read(A + 'src/services/mediaService.js');
  assert.match(media, /createEngineSound/);
  assert.doesNotMatch(media, /fallback ExoPlayer/);
  assert.match(media, /audioEngine: useAudioEngine/);
  // Structured diagnostic into diagnosticsService, deduped.
  assert.match(media, /LomaAudioEngine falhou ao carregar/);
  assert.match(media, /lastEngineDiagnosticKey/);
  assert.match(media, /nativeCode: diag\.nativeCode/);

  const metro = read(W + 'metro-resolver.cjs');
  assert.match(metro, /audioEngineService/);
  assert.match(metro, /audioEngine\.windows\.js/);
});

test('native gates: Testing identity, transition opt-in, video untouched', () => {
  const player = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(player, /lomatunes_identity::IsTesting\(\)/);
  assert.match(player, /AUDIO_ENGINE_UNAVAILABLE/);
  assert.match(player, /ONLY audio mechanism in Testing/);
  // Video branch still WebVideoEngine; engine unloaded on flip.
  assert.match(player, /NativeClipEngine::Instance\(\)\.Load/);
  assert.match(player, /Flip to clip: the audio engine must not sound/);

  const facade = read(W + 'native/LomaTunesPlayer/AudioEngineFacade.cpp');
  assert.match(facade, /default mode is off/);
  assert.match(facade, /prepareNext/);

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
  assert.match(flags, /--enable-muxer=mp4,pcm_f32le/); // configure component name; format stays f32le
  assert.doesNotMatch(flags, /--disable-network|--enable-gpl|--enable-nonfree/);
  // FFmpeg's configuration line keeps only the last occurrence of
  // a repeated --enable-<kind>= flag, so the pin must merge each
  // kind into one flag or the payload gate rejects its own build
  // (CI run 51659180505: '--enable-parser=h264,aac' missing).
  for (const kind of ['demuxer', 'muxer', 'parser', 'decoder', 'protocol']) {
    const hits = pin.configureFlags.filter((f) => f.startsWith(`--enable-${kind}=`));
    assert.equal(hits.length, 1, `exactly one --enable-${kind}= flag`);
  }
  assert.equal(pin.license, 'LGPL-2.1-or-later');
});

test('idle engine status: not loaded, but no error anywhere', () => {
  // Flipping to the videoclip unloads the engine on purpose;
  // EngineNotLoadedJson used to report that idle state as an
  // AUDIO_ENGINE_NOT_LOADED error, which JS treated as the clip
  // load failing. Idle keeps isLoaded/isPlaying/isLoading false
  // with error/errorCode/diagnostic all null.
  const player = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  const idle = player.slice(
    player.indexOf('std::string PlayerEngine::EngineNotLoadedJson()'),
    player.indexOf('std::string PlayerEngine::EngineStatusJson'));
  assert.match(idle, /\\"isLoaded\\":false,\\"isPlaying\\":false,\\"isLoading\\":false/);
  // Generation 0: idle owns no load and must never pass JS
  // dispatch as the current track (0.4.29 clip residue).
  assert.match(idle, /\\"generation\\":0/);
  assert.doesNotMatch(idle, /m_clientGeneration/);
  assert.match(idle, /\\"mediaType\\":\\"audio\\",\\"audioEngine\\":true/);
  assert.match(idle, /\\"transition\\":"/);
  assert.match(idle, /\\"error\\":null,\\"errorCode\\":null,\\"diagnostic\\":null/);
  assert.doesNotMatch(idle, /AUDIO_ENGINE_NOT_LOADED|Nenhuma faixa/);
  // JS side of the same contract: an older native idle status
  // (hot-updated bundle) normalizes to no error, while the real
  // load failure below keeps its code and diagnostic.
  const { statusError } = require('../src/adapters/playerLogic.cjs');
  const normalized = normalizeStatus({
    isLoaded: false, isPlaying: false, isLoading: false,
    generation: 3, mediaType: 'audio', audioEngine: true,
    error: 'Nenhuma faixa carregada no motor de audio.',
    errorCode: 'AUDIO_ENGINE_NOT_LOADED',
    diagnostic: { engine: 'loma-audio-engine', stage: 'command',
      code: 'AUDIO_ENGINE_NOT_LOADED', nativeCode: 0, generation: 3 },
  });
  assert.equal(normalized.isLoaded, false);
  assert.equal(normalized.error, null);
  assert.equal(normalized.errorCode, null);
  assert.equal(normalized.diagnostic, null);
  assert.equal(statusError(normalized), null);
});

test('failure status: code/stage/message/diagnostic preserved', () => {
  const { statusError } = require('../src/adapters/playerLogic.cjs');
  const status = normalizeStatus(JSON.stringify({
    isLoaded: false,
    error: 'O motor de audio nao conseguiu reproduzir a faixa.',
    errorCode: 'AUDIO_ENGINE_LOAD_FAILED',
    audioEngine: true,
    generation: 7,
    diagnostic: {
      engine: 'loma-audio-engine', stage: 'spawn',
      code: 'AUDIO_ENGINE_LOAD_FAILED', nativeCode: 2, generation: 7,
    },
  }));
  assert.equal(status.errorCode, 'AUDIO_ENGINE_LOAD_FAILED');
  assert.equal(status.diagnostic.stage, 'spawn');
  assert.equal(status.diagnostic.nativeCode, 2);
  assert.equal(status.diagnostic.generation, 7);
  const err = statusError(status);
  assert.equal(err.code, 'AUDIO_ENGINE_LOAD_FAILED');
  assert.equal(err.diagnostic.stage, 'spawn');
  assert.match(err.message, /motor de audio/);
  console.log(
    'DIAG example js: event=error stage=spawn ' +
    'code=AUDIO_ENGINE_LOAD_FAILED nativeCode=2 generation=7');
});

test('audit: old audio player entry points unreachable in Testing', () => {
  // Every Audio.Sound creation site in shared JS.
  const media = read(A + 'src/services/mediaService.js');
  assert.equal((media.match(/Audio\.Sound\.createAsync/g) || []).length, 1);
  assert.match(media, /useAudioEngine && Platform\.OS !== 'windows'/);
  // Video surface untouched on both platforms.
  assert.match(read(A + 'src/screens/player/PlayerVideoView.js'),
    /import \{ Video \} from 'expo-av'/);
  assert.match(read(W + 'src/adapters/PlayerVideoView.windows.js'),
    /import \{ Video \} from 'expo-av'/);
  // Native Windows: audio branch forced in Testing, commands guarded.
  const player = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  // Anything that is not the WebView2 clip is audio in Testing:
  // missing/unexpected mediaType cannot reach MediaPlayer audio.
  assert.match(player, /mediaType != "video" &&\s*\(lomatunes_identity::IsTesting\(\)/);
  assert.match(player, /mediaOpened ignored testing-identity/);
  assert.match(player, /never the MediaPlayer\s*\/\/ session/);
  assert.equal((player.match(/EngineNotLoadedJson\(\)/g) || []).length >= 6, true);
  // Android module: payload failure surfaced, structured log.
  const kotlin = read(A + 'android/app/src/main/java/com/lomatunes/app/LomaAudioEngineModule.kt');
  assert.match(kotlin, /stage=payload code=AUDIO_ENGINE_UNAVAILABLE/);
  assert.match(kotlin, /Log\.e\(TAG, "audio_engine event=load_failed/);
  // Core: no logging in realtime callback (Mixer has no log calls).
  const mixer = read('shared/native/loma-audio-engine/src/Mixer.cpp');
  assert.doesNotMatch(mixer, /printf|cout|Log|Write\(/);
});

test('windows device: WASAPI shared pinned, HRESULT diagnostics', () => {
  const core = read('shared/native/loma-audio-engine/src/PublicApi.cpp');
  // Backend pinned on Windows, shared mode explicit, no fallback
  // chain and no exclusive mode anywhere in the device path.
  assert.match(core, /ma_backend backends\[\] = \{ma_backend_wasapi\}/);
  assert.match(core, /dc\.playback\.shareMode = ma_share_mode_shared/);
  assert.doesNotMatch(core, /ma_share_mode_exclusive/);
  assert.match(core, /lastDeviceStage_ = "device-init"/);
  assert.match(core, /lastDeviceStage_ = "device-start"/);
  assert.match(core, /ma_log_register_callback/);

  const facade = read(W + 'native/LomaTunesPlayer/AudioEngineFacade.cpp');
  assert.match(facade, /AUDCLNT_SHAREMODE_SHARED/);
  assert.doesNotMatch(facade, /AUDCLNT_SHAREMODE_EXCLUSIVE/);
  assert.match(facade, /event=wasapi_probe/);
  assert.match(facade, /nativeHr=/);

  const player = read(W + 'native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(player, /\\"nativeHr\\":" << engine\.nativeHr/);
  assert.match(player, /\\"message\\":\\"" << JsonEscape\(engine\.message\)/);

  // Isolated CI: manual dispatch, no installer/Release/publish.
  const wf = read('.github/workflows/loma-audio-engine-windows.yml');
  assert.match(wf, /workflow_dispatch/);
  assert.match(wf, /windows-2025-vs2026/);
  assert.match(wf, /loma_audio_engine_smoke/);
  assert.doesNotMatch(wf, /makensis|gh release|publish/);
});

test('0.2.1: HTTP pacing, reconnect and ring cushion', () => {
  const decoder = read('shared/native/loma-audio-engine/src/Decoder.cpp');
  // Native-rate HTTP reads + burst prebuffer; local files unpaced
  // (the args only exist inside the http branch).
  assert.match(decoder, /"-readrate", "1"/);
  assert.match(decoder, /"-readrate_initial_burst", "2"/);
  assert.match(decoder, /"-reconnect_on_network_error", "1"/);
  assert.match(decoder, /"-reconnect_on_http_error", "408,429,500,502,503,504"/);
  assert.doesNotMatch(decoder, /reconnect_on_http_error", "[^"]*403/);
  const deck = read('shared/native/loma-audio-engine/include/Deck.hpp');
  // One ring cushion for Off/Crossfade: 1<<19 frames per deck,
  // used as the Deck default; the empty placeholder stays tiny.
  assert.match(deck, /kDeckRingFramesStandard = 1u << 19/);
  assert.match(deck, /ringCapacityFrames =\s*kDeckRingFramesStandard/);
  assert.doesNotMatch(deck, /AutoMix|deckRingCapacityFrames/);
  // CI proves the options exist in the bundled minimal FFmpeg.
  const wf = read('.github/workflows/lomatunes-windows.yml');
  assert.match(wf, /readrate_initial_burst/);
  assert.match(wf, /reconnect_on_network_error/);
});

test('0.2.1: engine diagnostic survives to the final failure log', () => {
  const errors = read(A + 'src/utils/errors.js');
  // Code preserved (not remapped to PLAYER_LOAD_ERROR) and the
  // load failure stays retryable so the fresh-URL ladder runs.
  assert.match(errors, /supplied\.startsWith\('AUDIO_ENGINE_'\)/);
  assert.match(errors, /'AUDIO_ENGINE_LOAD_FAILED',\r?\n/);
  assert.match(errors, /engineStage: error\.diagnostic\?\.stage/);
  const media = read(A + 'src/services/mediaService.js');
  assert.match(media, /diagnostic: status\.diagnostic \|\| null/);
  assert.match(media, /nativeLog: error\.nativeLog \|\| diagnostic\.nativeLog \|\| ''/);
  const hook = read(A + 'src/screens/player/usePlayerPlayback.js');
  assert.match(hook, /playbackError\.nativeLog = result\.nativeLog/);
  assert.match(hook, /engineStage: finalDiagnostic\.engineStage/);
});

test('pipe protocol: payloads, gates, non-retryable output failure', () => {
  // Both payloads enable pipe (stdout PCM output '-'); Android
  // muxer component is pcm_f32le, not the format name f32le.
  const winPin = JSON.parse(read(W + 'installer/ffmpeg-payload.json'));
  const winFlags = winPin.configureFlags.join(' ');
  assert.match(winFlags, /--enable-protocol=file,http,https,tcp,tls,crypto,pipe/);
  const andPin = JSON.parse(read(A + 'tools/ffmpeg-android-payload.json'));
  const andFlags = andPin.configureFlags.join(' ');
  assert.match(andFlags, /--enable-protocol=file,http,https,tcp,tls,crypto,udp,pipe/);
  assert.match(andFlags, /--enable-muxer=pcm_f32le/);
  assert.doesNotMatch(andFlags, /--enable-muxer=f32le/);

  // Gates validate the binary, not just the pin: Windows asks
  // -protocols/-formats and smokes binary stdout PCM with the
  // exact Decoder argv tail, local and HTTPS; Android gates
  // config_components.h + the embedded configuration string.
  const ps1 = read(W + 'tools/build-ffmpeg.ps1');
  assert.match(ps1, /'https', 'tls', 'http', 'tcp', 'file', 'crypto', 'pipe'/);
  assert.match(ps1, /Invoke-FFmpegStdoutBytes/);
  assert.equal((ps1.match(/'-f', 'f32le', '-ac', '2', '-ar', '48000', '-'/g) || []).length, 2);
  const sh = read(A + 'tools/build-ffmpeg-android.sh');
  assert.match(sh, /CONFIG_PIPE_PROTOCOL/);
  assert.match(sh, /CONFIG_HTTPS_PROTOCOL/);
  assert.match(sh, /CONFIG_PCM_F32LE_MUXER/);
  const andWf = read('.github/workflows/lomatunes-android-audio-engine.yml');
  assert.match(andWf, /Validate payload protocols in staged binaries/);

  // Decoder classification + native code mapping on both
  // platforms: output-pipe-init is its own non-retryable code.
  const decoder = read('shared/native/loma-audio-engine/src/Decoder.cpp');
  assert.match(decoder, /"output-pipe-init"/);
  assert.match(decoder, /"input-protocol-init"/);
  assert.doesNotMatch(decoder, /"protocol-init"/);
  for (const rel of [
    W + 'native/LomaTunesPlayer/AudioEngineFacade.cpp',
    A + 'android/app/src/main/cpp/LomaAudioEngineJni.cpp',
  ]) {
    const src = read(rel);
    assert.match(src, /ev\.stage == "output-pipe-init"[\s\S]*?AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE/);
  }
  const errors = read(A + 'src/utils/errors.js');
  assert.match(errors, /PERMANENT_PLAYER_CODES[\s\S]*?'AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE'/);
  assert.match(errors, /engineStage === 'output-pipe-init'/);
  // Generic load failure stays retryable (fresh-URL ladder).
  assert.match(errors, /'AUDIO_ENGINE_LOAD_FAILED',\r?\n/);

  // Functional: the retry ladder itself rejects output-side
  // payload failures (by code and by stage) and keeps the
  // generic load failure retryable.
  const sandbox = {};
  vm.runInNewContext(
    errors.replace(/^export default \{[\s\S]*$/m, '').replace(/^export /gm, '') +
      '\nthis.api = {isRetryablePlayerLoadError};',
    sandbox,
  );
  const retryable = sandbox.api.isRetryablePlayerLoadError;
  assert.equal(retryable({ code: 'AUDIO_ENGINE_OUTPUT_PROTOCOL_UNAVAILABLE' }), false);
  assert.equal(retryable({ code: 'AUDIO_ENGINE_OUTPUT_FORMAT_UNAVAILABLE' }), false);
  assert.equal(retryable({
    code: 'AUDIO_ENGINE_LOAD_FAILED', engineStage: 'output-pipe-init',
  }), false);
  assert.equal(retryable({ code: 'AUDIO_ENGINE_LOAD_FAILED' }), true);
  assert.equal(retryable({
    code: 'AUDIO_ENGINE_LOAD_FAILED', engineStage: 'input-protocol-init',
  }), true);
  // Sibling permanent payload failures: missing encoder/filter
  // and the Android CA-bundle fail-closed never enter the ladder.
  assert.equal(retryable({ code: 'AUDIO_ENGINE_CA_UNAVAILABLE' }), false);
  assert.equal(retryable({
    code: 'AUDIO_ENGINE_LOAD_FAILED', engineStage: 'output-filter-init',
  }), false);
  assert.equal(retryable({
    code: 'AUDIO_ENGINE_LOAD_FAILED', engineStage: 'ca-bundle',
  }), false);
  for (const rel of [
    W + 'native/LomaTunesPlayer/AudioEngineFacade.cpp',
    A + 'android/app/src/main/cpp/LomaAudioEngineJni.cpp',
  ]) {
    const src = read(rel);
    assert.match(src, /ev\.stage == "output-filter-init"/, rel);
    assert.match(src, /ev\.stage == "ca-bundle"[\s\S]*?AUDIO_ENGINE_CA_UNAVAILABLE/, rel);
  }
  assert.match(decoder, /"output-filter-init"/);
  assert.match(decoder, /"ca-bundle"/);

  // Runtime validation log names pipe beside https, and the
  // UTF-8 path widens through CP_UTF8 (no byte-wise widening,
  // which corrupts non-ASCII install paths).
  const facade = read(W + 'native/LomaTunesPlayer/AudioEngineFacade.cpp');
  assert.match(facade, /event=ffmpeg_validate/);
  assert.match(facade, /hasProtocol\("https"\)/);
  assert.match(facade, /" pipe=" \+ \(hasProtocol\("pipe"\)/);
  assert.match(facade, /MultiByteToWideChar\(CP_UTF8/);
  assert.doesNotMatch(facade, /std::wstring\(\w+\.begin\(\), \w+\.end\(\)\)/);
});
