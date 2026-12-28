// Stage 3 player contracts: pure JS logic + adapter/native surface checks.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {buildLoadRequest, normalizeStatus, statusError, upgradeArtworkUrl, formatAlbumLine, formatArtistLine} =
  require('../src/adapters/playerLogic.cjs');

const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('load request preserves yt-dlp url, headers and aligned position', () => {
  const req = buildLoadRequest(
    {uri: 'https://cdn.example/v.mp4?expire=1', headers: {Referer: 'https://x/'},
     overrideFileExtensionAndroid: 'mp4', title: 'T', artist: 'A'},
    {shouldPlay: true, positionMillis: 95000, volume: 0.5}, 'video');
  assert.equal(req.mediaType, 'video');
  assert.equal(req.positionMs, 95000);
  assert.equal(req.headers.Referer, 'https://x/');
  assert.equal(req.ext, 'mp4');
  assert.equal(req.volume, 0.5);
});

test('windows video is MP4-only; audio path unchanged', () => {
  // Adaptive/WebM/non-AVC video is rejected before the native load
  // with the specific code JS uses to restore audio.
  for (const source of [
    {uri: 'https://cdn.example/manifest.m3u8', protocol: 'm3u8_native',
     mime_type: 'application/vnd.apple.mpegurl'},
    {uri: 'https://cdn.example/clip.webm', ext: 'webm'},
    {uri: 'https://cdn.example/videoplayback', ext: 'mp4',
     format: {vcodec: 'vp09.00.10.08', acodec: 'opus'}},
    {uri: 'https://cdn.example/videoplayback',
     mimeType: 'video/mp4; codecs="av01.0.08M.08, opus"'},
  ]) {
    assert.throws(() => buildLoadRequest(source, {}, 'video'),
      (error) => error.code === 'STREAM_INCOMPATIBLE_FORMAT');
  }
  // Muxed/remuxed MP4 and extensionless signed MP4 pass.
  assert.equal(buildLoadRequest(
    {uri: 'https://cdn.example/videoplayback?expire=1', ext: 'mp4',
     format: {vcodec: 'avc1.640028', acodec: 'mp4a.40.2'}}, {}, 'video').ext,
    'mp4');
  assert.equal(buildLoadRequest(
    {uri: 'file:///C:/cache/clip.mp4', ext: 'mp4'}, {}, 'video').mediaType,
    'video');
  // Audio keeps its existing contract, adaptive included.
  const audio = buildLoadRequest(
    {uri: 'https://cdn.example/manifest.m3u8', protocol: 'm3u8_native',
     mime_type: 'application/vnd.apple.mpegurl'}, {}, 'audio');
  assert.equal(audio.protocol, 'm3u8_native');
});

test('status normalization matches expo-av shape', () => {
  const s = normalizeStatus(JSON.stringify({
    isLoaded: true, isPlaying: true, positionMillis: 1000,
    durationMillis: 200000, didJustFinish: false, error: null}));
  assert.equal(s.isLoaded, true);
  assert.equal(s.positionMillis, 1000);
  assert.equal(s.error, null);
  assert.equal(statusError(s), null);
});

test('expired url error carries code and http status', () => {
  const s = normalizeStatus({isLoaded: false, error: 'expirou',
    errorCode: 'STREAM_URL_EXPIRED', httpStatus: 403});
  const e = statusError(s);
  assert.equal(e.code, 'STREAM_URL_EXPIRED');
  assert.equal(e.httpStatus, 403);
});

test('idle audio engine is not an error; real failures survive', () => {
  // Flipping to the videoclip unloads the audio engine on
  // purpose. The old native idle status reported that as
  // AUDIO_ENGINE_NOT_LOADED and JS killed the clip load with it;
  // normalizeStatus clears exactly that idle shape (hot-updated
  // bundle over an older native build included).
  const idle = normalizeStatus(JSON.stringify({
    isLoaded: false, isPlaying: false, isLoading: false,
    generation: 9, mediaType: 'audio', audioEngine: true,
    error: 'Nenhuma faixa carregada no motor de audio.',
    errorCode: 'AUDIO_ENGINE_NOT_LOADED',
    diagnostic: {engine: 'loma-audio-engine', stage: 'command',
      code: 'AUDIO_ENGINE_NOT_LOADED', nativeCode: 0, generation: 9},
  }));
  assert.equal(idle.isLoaded, false);
  assert.equal(idle.isPlaying, false);
  assert.equal(idle.error, null);
  assert.equal(idle.errorCode, null);
  assert.equal(idle.diagnostic, null);
  assert.equal(idle.generation, 9);
  assert.equal(statusError(idle), null);
  // Diagnostic-only spelling of the same idle state clears too.
  const idleDiagOnly = normalizeStatus({isLoaded: false,
    error: 'idle', diagnostic: {code: 'AUDIO_ENGINE_NOT_LOADED'}});
  assert.equal(idleDiagOnly.error, null);
  assert.equal(idleDiagOnly.diagnostic, null);
  // A real engine failure while not loaded is untouched...
  const failed = normalizeStatus({isLoaded: false,
    error: 'O motor de audio nao conseguiu reproduzir a faixa.',
    errorCode: 'AUDIO_ENGINE_LOAD_FAILED',
    diagnostic: {code: 'AUDIO_ENGINE_LOAD_FAILED', stage: 'spawn'}});
  assert.equal(failed.errorCode, 'AUDIO_ENGINE_LOAD_FAILED');
  assert.equal(failed.diagnostic.stage, 'spawn');
  assert.equal(statusError(failed).code, 'AUDIO_ENGINE_LOAD_FAILED');
  // ...and the not-loaded code on a loaded status is not idle.
  const loaded = normalizeStatus({isLoaded: true, isPlaying: true,
    error: 'x', errorCode: 'AUDIO_ENGINE_NOT_LOADED',
    diagnostic: {code: 'AUDIO_ENGINE_NOT_LOADED'}});
  assert.equal(loaded.errorCode, 'AUDIO_ENGINE_NOT_LOADED');
  assert.equal(loaded.error, 'x');
});

test('dispatch: explicit generation only, generation 0 is stale', () => {
  // Extract the real dispatch from the adapter and run it: a
  // native event stamped generation 0 (idle engine after the
  // flip to the clip) must be discarded, never re-stamped with
  // the current session generation and delivered to the clip.
  const src = read('src/adapters/expo-av.windows.js');
  assert.doesNotMatch(src, /status\?\.generation \|\| session\.generation/);
  assert.match(src, /dispatch\(status, status\.generation\)/);
  const start = src.indexOf('function dispatch(');
  const body = src.slice(start, src.indexOf('\nfunction stopPolling()'));
  const session = {generation: 5};
  const delivered = [];
  const owner = {generation: 5, onStatus: s => delivered.push(s)};
  const applied = [];
  const applyNativeStatus = (sess, generation) => {
    applied.push(generation);
    return generation === sess.generation;
  };
  const dispatchGate = {accept: status => status};
  const dispatch = new Function(
    'session', 'owner', 'applyNativeStatus', 'dispatchGate',
    `${body}; return dispatch;`)(
    session, owner, applyNativeStatus, dispatchGate);
  const idle = normalizeStatus({isLoaded: false, generation: 0,
    mediaType: 'audio', audioEngine: true, error: null});
  assert.equal(dispatch(idle), false, 'generation 0 event discarded');
  assert.equal(dispatch(idle, 0), false, 'explicit 0 discarded');
  assert.equal(dispatch(normalizeStatus({isLoaded: false})), false,
    'missing generation discarded');
  // Idle residue stamped generation 0 stays discarded even when
  // a command path passes its handle generation explicitly:
  // delivering it downgraded the session to not-loaded.
  assert.equal(dispatch(idle, 5, true), false,
    'generation 0 status discarded despite explicit generation');
  assert.deepEqual(delivered, []);
  assert.deepEqual(applied, [], 'stale idle never reaches the session');
  // A previous track's generation is stale too; the current
  // generation still delivers.
  assert.equal(dispatch(normalizeStatus(
    {isLoaded: true, isPlaying: true, generation: 4})), false);
  assert.deepEqual(delivered, []);
  const current = normalizeStatus(
    {isLoaded: true, isPlaying: true, generation: 5});
  assert.equal(dispatch(current), true);
  assert.equal(dispatch(current, 5, true), true);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].generation, 5);
});

test('adapter exposes expo-av surface used by shared code', () => {
  const src = read('src/adapters/expo-av.windows.js');
  for (const name of ['createAsync', 'loadAsync', 'playAsync', 'pauseAsync',
    'stopAsync', 'unloadAsync', 'setPositionAsync', 'setVolumeAsync',
    'setIsMutedAsync', 'setRateAsync', 'setStatusAsync', 'getStatusAsync',
    'setOnPlaybackStatusUpdate', 'ResizeMode', 'onMediaButton']) {
    assert.ok(src.includes(name), `missing ${name}`);
  }
  assert.ok(!src.includes('console.log'), 'adapter must not log stream data');
});

test('native engine covers SMTC, adaptive, range headers, no url logging', () => {
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  const range = read('native/LomaTunesPlayer/HttpRangeStream.cpp');
  for (const needle of ['SystemMediaTransportControls', 'ButtonPressed',
    'AdaptiveMediaSource::CreateFromUriAsync', 'MediaOpened', 'MediaEnded',
    'MediaFailed', 'DisplayUpdater']) {
    assert.ok(engine.includes(needle), `engine missing ${needle}`);
  }
  // WinRT HttpHeaders has no typed Range/ContentRange accessors: the
  // contract is manual Range via TryAppendWithoutValidation (preserves
  // yt-dlp User-Agent/Referer/custom values verbatim) + manual
  // Content-Range parsing + expired-url status mapping.
  assert.ok(!range.includes('HttpRangeHeaderValue'));
  assert.ok(range.includes('TryAppendWithoutValidation(name, value)'));
  assert.ok(range.includes('L"Range", L"bytes=0-0"'));
  assert.ok(range.includes('Lookup(L"Content-Range")'));
  assert.ok(range.includes('status == 403 || status == 410'));
  assert.ok(engine.includes('TryAppendWithoutValidation(name, value)'));
  // Progressive HTTP: platform Media Foundation source first (Android-like),
  // exact-header range stream as fallback; intermediate failure is hidden.
  assert.ok(engine.indexOf('modes.push_back("direct-uri")') < engine.indexOf('modes.push_back("range-headers")'));
  assert.ok(engine.includes('load_fallback generation='));
  assert.ok(engine.includes('m_fallbackPending'));
  assert.ok(!/\bprintf|OutputDebugString|std::cout/.test(engine + range),
    'native player must not log urls/headers');
});

test('fabric video component registered and codegen present', () => {
  const view = read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  // Real pixels: WebView2 (Chromium, isolated processes) via a
  // composition controller into a system ContainerVisual island
  // connected through the ContentIslandComponentView. The WinUI
  // WebView2 control in a XamlIsland is unsupported and painted
  // grey with playing audio; Media Foundation rejected the clip
  // stream even as H.264 720p (0.5.7) after the 0.5.6 shell
  // collapse; audio keeps the single MediaPlayer behind the
  // same status contract.
  assert.ok(view.includes('SetContentIslandComponentViewInitializer'));
  assert.ok(view.includes('IReactViewComponentBuilder>().XamlSupport(true)'));
  assert.ok(!view.includes('MediaPlayerElement'));
  assert.ok(view.includes('Microsoft::UI::Xaml::Controls::WebView2'));
  assert.ok(!view.includes('CreateForSystemVisual'));
  assert.ok(view.includes('EnsureCoreWebView2Async(environment)'));
  assert.match(view, /WebVideoEngine::Instance\(\)\.Attach\(\s*m_core, m_dispatcher, m_surfaceGeneration,/);
  assert.ok(view.includes('Destroying'), 'island teardown tied to view lifetime');
  assert.ok(!view.includes('CreateSurfaceBrush'), 'no empty brush surface');
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.ok(!engine.includes('CreateBrush'), 'empty-brush stub removed');
  assert.ok(fs.existsSync(path.join(__dirname,
    '../windows/LomaTunesWindows/codegen/react/components/LomaTunesWindowsSpec/LomaTunesVideoView.g.h')));
  assert.ok(fs.existsSync(path.join(__dirname,
    '../windows/LomaTunesWindows/codegen/NativeLomaTunesPlayerSpec.g.h')));
});

test('SMTC artwork upgrades Google thumbnails to a moderate size', () => {
  assert.equal(
    upgradeArtworkUrl('https://yt3.ggpht.com/abc=s176-c-k-c0x00ffffff-no-rj'),
    'https://yt3.ggpht.com/abc=s512-c-k-c0x00ffffff-no-rj');
  assert.equal(
    buildLoadRequest({uri: 'https://cdn.example/v.mp4',
      artworkUrl: 'https://lh3.googleusercontent.com/abc=w120-h90'}).artworkUrl,
    'https://lh3.googleusercontent.com/abc=w512-h384');
  assert.equal(
    upgradeArtworkUrl('https://lh3.googleusercontent.com/abc=s0'),
    'https://lh3.googleusercontent.com/abc=s0');
  assert.equal(
    upgradeArtworkUrl('https://example.com/abc=s120'),
    'https://example.com/abc=s120');
});

test('SMTC flyout metadata: song, artist, album line and cover reach native', () => {
  const req = buildLoadRequest(
    {uri: 'https://cdn.example/a.m4a', title: 'DIVINE', artist: 'Stray Kids',
     album: 'DO IT', artworkUrl: 'https://lh3.googleusercontent.com/x=w120-h120'},
    {shouldPlay: true}, 'audio');
  assert.equal(req.title, 'DIVINE');
  assert.equal(req.artist, 'Stray Kids \u00b7 on LomaTunes');
  assert.equal(req.album, 'DO IT \u2022 LomaTunes');
  assert.match(req.artworkUrl, /w512-h512/);
  // Unknown album still shows the app line; unknown title never shows exe.
  assert.equal(formatAlbumLine(''), 'LomaTunes');
  assert.equal(formatAlbumLine({name: 'MAXIDENT'}), 'MAXIDENT \u2022 LomaTunes');
  const bare = buildLoadRequest({uri: 'https://cdn.example/a.m4a'}, {}, 'audio');
  assert.equal(bare.title, 'LomaTunes');
  assert.equal(bare.album, 'LomaTunes');
  assert.equal(bare.artist, 'on LomaTunes');
});

test('SMTC identity: explicit AUMID in process and process', () => {
  const main = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  assert.match(main, /SetCurrentProcessExplicitAppUserModelID\(lomatunes_identity::AppUserModelId\(\)\)/);
  const identity = read('native/LomaTunesPlayer/AppIdentity.h');
  assert.match(identity, /ThisIsLoma\.LomaTunes"/);
  assert.match(identity, /ThisIsLoma\.LomaTunesTesting/);
  assert.match(identity, /LomaTunes Testing/);
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /IsNextEnabled\(true\)/);
  assert.match(engine, /IsPreviousEnabled\(true\)/);
  assert.match(engine, /UpdateTimelineProperties/);
  assert.match(engine, /updater\.ClearAll\(\)/);
});

test('SMTC app credit normalized natively on every metadata path', () => {
  // Regression: the "· on LomaTunes" artist marking only existed in
  // the JS load request (buildLoadRequest). prepareNext captures the
  // raw artist/album, so the transition-completion promotion (and
  // setMetadata) overwrote the flyout without the marking. The one
  // native boundary, ApplyMetadata, must restore it idempotently.
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /music\.Title\(SmtcTitle\(title\)\)/);
  assert.match(engine, /music\.Artist\(SmtcArtistLine\(artist\)\)/);
  assert.match(engine, /music\.AlbumTitle\(SmtcAlbumLine\(album\)\)/);
  assert.match(engine, /while \(EndsWithCredit\(trimmed, L"on LomaTunes", &base, &hadBullet\)\)/);
  assert.match(engine, /trimmed \+ L" \\u00b7 on LomaTunes"/);
  assert.match(engine, /trimmed \+ L" \\u2022 LomaTunes"/);
  // Raw artist must never reach the DisplayUpdater directly again.
  assert.doesNotMatch(engine, /music\.Artist\(artist\)/);
  assert.doesNotMatch(engine, /music\.AlbumTitle\(album\)/);
});

test('SMTC credit composition: JS line through the native rule never doubles', () => {
  // Regression: EndsWithCredit recognized only the old U+2022
  // bullet, so the native boundary appended a second credit to
  // the "Artist · on LomaTunes" (U+00B7) line JS already marked.
  // The native rule transcribed here is tied to the C++ source
  // by the assertions below: both bullets, empty head (credit
  // is the whole line), strip-and-re-emit normalization.
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /head\.back\(\) != L'\\u00b7' && head\.back\(\) != L'\\u2022'/);
  assert.match(engine, /if \(head\.empty\(\)\) \{/);
  assert.match(engine, /hadBullet \? L"\\u00b7 on LomaTunes"/);
  const nativeArtistLine = (value) => {
    let trimmed = value.trim();
    if (!trimmed) return 'on LomaTunes';
    for (;;) {
      const bullet = trimmed.match(/^(.*?)\s*[\u00b7\u2022]\s*on LomaTunes$/i);
      if (bullet) {
        const base = bullet[1].trim();
        if (!base) return '\u00b7 on LomaTunes';
        trimmed = base;
        continue;
      }
      if (/^on LomaTunes$/i.test(trimmed)) return 'on LomaTunes';
      break;
    }
    return `${trimmed} \u00b7 on LomaTunes`;
  };
  const cases = [
    ['Stray Kids', 'Stray Kids \u00b7 on LomaTunes'],
    // JS output (U+00B7) crossing the native boundary: the
    // original double-credit defect.
    ['Stray Kids \u00b7 on LomaTunes', 'Stray Kids \u00b7 on LomaTunes'],
    // Legacy U+2022 spelling normalizes to the exact marking.
    ['Stray Kids \u2022 on LomaTunes', 'Stray Kids \u00b7 on LomaTunes'],
    ['Stray Kids\u2022ON LOMATUNES', 'Stray Kids \u00b7 on LomaTunes'],
    // Empty head: the credit alone, with either bullet or none.
    ['\u00b7 on LomaTunes', '\u00b7 on LomaTunes'],
    ['\u2022 on LomaTunes', '\u00b7 on LomaTunes'],
    ['on LomaTunes', 'on LomaTunes'],
    ['', 'on LomaTunes'],
    // Already doubled by the old check: collapses to one.
    ['Stray Kids \u00b7 on LomaTunes \u00b7 on LomaTunes',
      'Stray Kids \u00b7 on LomaTunes'],
  ];
  for (const [input, expected] of cases) {
    // JS then native, native then JS, and each alone agree.
    assert.equal(nativeArtistLine(formatArtistLine(input)), expected, input);
    assert.equal(formatArtistLine(nativeArtistLine(input)), expected, input);
    assert.equal(formatArtistLine(input), expected, input);
    assert.equal(nativeArtistLine(input), expected, input);
    assert.equal((expected.match(/on LomaTunes/g) || []).length, 1, input);
  }
  // Album line composes the same way around its U+2022 credit.
  assert.equal(formatAlbumLine('DO IT \u2022 LomaTunes'), 'DO IT \u2022 LomaTunes');
  assert.equal(formatAlbumLine('DO IT \u00b7 LomaTunes'), 'DO IT \u2022 LomaTunes');
  assert.equal(formatAlbumLine('\u2022 LomaTunes'), 'LomaTunes');
  assert.equal(formatAlbumLine('LomaTunes'), 'LomaTunes');
  assert.equal(
    formatAlbumLine('DO IT \u2022 LomaTunes \u2022 LomaTunes'),
    'DO IT \u2022 LomaTunes');
});

test('SMTC identity survives the Windows streamMetadata adapter', () => {
  // Regression (0.3.0 test #4): shared callers pass trackMeta as the third
  // argument, but the Windows adapter dropped it, so the flyout only ever
  // showed "LomaTunes". Load the adapter and prove identity flows through
  // createPlaybackSource into the native load request.
  const artistSource = fs.readFileSync(path.join(__dirname, '..', '..',
    'LomaTunes-app-for-Android/src/services/artistService.js'), 'utf8')
    .replace(/^export\s+default\s+/gm, 'const __artistDefault = ')
    .replace(/^export\s+/gm, '');
  const adapterSource = artistSource + '\n' +
    read('src/adapters/streamMetadata.windows.js')
      .replace(/^import[^;]+;\s*$/m, '')
      .replace(/^export\s+/gm, '');
  const adapter = new Function(
    `${adapterSource}; return { createPlaybackSource };`)();
  const source = adapter.createPlaybackSource(
    { url: 'https://cdn.example/a.m4a', ext: 'm4a' },
    'audio',
    { title: '위인전 (Hall of Fame)', artist: 'Stray Kids',
      album: { name: '★★★★★ (5-STAR)' },
      artworkUrl: 'https://lh3.googleusercontent.com/x=w120-h120' });
  assert.equal(source.title, '위인전 (Hall of Fame)');
  assert.equal(source.artist, 'Stray Kids');
  assert.equal(source.album, '★★★★★ (5-STAR)');
  const req = buildLoadRequest(source, { shouldPlay: true }, 'audio');
  assert.equal(req.title, '위인전 (Hall of Fame)');
  assert.equal(req.artist, 'Stray Kids \u00b7 on LomaTunes');
  assert.equal(req.album, '★★★★★ (5-STAR) • LomaTunes');
  assert.match(req.artworkUrl, /w512-h512/);
});

test('flip/history/token audit guards', () => {
  const playback = fs.readFileSync(path.join(__dirname, '..', '..',
    'LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js'), 'utf8');
  // Spurious finish never advances the queue; clip opens aligned.
  assert.match(playback, /spuriousFinish/);
  assert.match(playback, /initialPositionMillis/);
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  assert.match(engine, /DesiredLiveOffset/);
  assert.match(engine, /mediaEnded ignored spurious/);
  assert.match(engine, /beyondReported/);
  const surface = read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  assert.match(surface, /DefaultBackgroundColor/);
  // Surface fills the Fabric frame: target visual relative size
  // plus controller bounds from layout metrics (was XAML stretch
  // alignment in the unsupported XamlIsland hosting).
  assert.match(surface, /HorizontalAlignment::Stretch/);
  assert.match(surface, /double const width = m_frameWidth > 0 \? m_frameWidth/);
  assert.match(surface, /m_element\.Width\(width\)/);
  // Token: web clients only, fresh-token retry, account recs wired.
  const innertube = read('../shared/python/ytdlp/innertube.py');
  assert.match(innertube, /auth_mode == "web"/);
  assert.match(innertube, /web_client = client_name in \("WEB", "WEB_REMIX", "TVHTML5"\)/);
  assert.match(innertube, /force_refresh/);
  assert.match(innertube, /authenticated=True/);
  assert.match(innertube, /application\/vnd\.apple\.mpegurl/);
  const home = fs.readFileSync(path.join(__dirname, '..', '..',
    'LomaTunes-app-for-Android/src/screens/Home.js'), 'utf8');
  assert.match(home, /youtubeHome\(30\)/);
  assert.match(home, /Recomendado para você/);
  const authScreen = fs.readFileSync(path.join(__dirname, '..', '..',
    'LomaTunes-app-for-Android/src/screens/AuthScreen.js'), 'utf8');
  assert.match(authScreen, /Sim, salvar no histórico/);
  assert.doesNotMatch(authScreen, /Alert\.alert\(\s*'Salvar no histórico/);
  const app = read('src/App.js');
  assert.match(app, /name="DataManagement"/);
});

test('empty-code diagnostic shell is not an error (0.4.41 audio loop)', () => {
  // Davi's log: every ~0.4s "Clipe falhou após carregar;
  // voltando ao áudio" code:"" then the audio restarted. The
  // audio engine stamped diagnostic {code:'',message:''} on
  // every status sample; a loaded-but-not-yet-playing sample
  // must normalize clean, while a real failure keeps its
  // diagnostic.
  const healthy = normalizeStatus({
    isLoaded: true, isPlaying: false, mediaType: 'audio',
    generation: 7, error: null, errorCode: null,
    diagnostic: {engine: 'loma-audio-engine', stage: '',
      code: '', nativeCode: 0, nativeHr: 0, message: '',
      generation: 7},
  });
  assert.equal(healthy.error, null);
  assert.equal(healthy.errorCode, null);
  assert.equal(healthy.diagnostic, null);
  assert.equal(statusError(healthy), null);
  const failed = normalizeStatus({
    isLoaded: false, mediaType: 'audio', generation: 8,
    error: 'falhou', errorCode: 'AUDIO_ENGINE_LOAD_FAILED',
    diagnostic: {engine: 'loma-audio-engine', stage: 'spawn',
      code: 'AUDIO_ENGINE_LOAD_FAILED', message: 'falhou'},
  });
  assert.equal(failed.diagnostic.code, 'AUDIO_ENGINE_LOAD_FAILED');
  // Native half: healthy engine status emits diagnostic:null
  // inside EngineStatusJson specifically (EngineNotLoadedJson
  // already did, so an unscoped match proves nothing).
  const engine = read('native/LomaTunesPlayer/PlayerEngine.cpp');
  const body = engine.slice(
    engine.indexOf('std::string PlayerEngine::EngineStatusJson'),
    engine.indexOf('void PlayerEngine::OnWebVideoStatus'));
  assert.match(body, /\\"diagnostic\\":null/);
  assert.match(body, /if \(!engine\.error\.empty\(\)\) \{[\s\S]*\\"diagnostic\\":\{/);
});
