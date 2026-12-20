// Static contracts for the WebView2 videoclip proof.
// Davi's 0.5.6 flip collapsed the Windows shell through Media
// Foundation HLS retries; 0.5.7 contained it but the same HLS was
// still rejected as H.264 720p (MF_E_INVALID_STREAM_DATA). The clip
// now renders in Chromium (separate processes) behind the same JS
// status contract; audio stays on the single MediaPlayer. Only a
// real Windows build + Davi's PC prove pixels; these pin the
// mechanisms so they cannot silently regress.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const web = () => read('native/LomaTunesPlayer/WebVideoEngine.cpp');
const engine = () => read('native/LomaTunesPlayer/PlayerEngine.cpp');
const view = () => read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');

test('clip surface is WebView2 in the island, not MediaPlayerElement', () => {
  const src = view();
  assert.match(src, /Controls::WebView2\{\}/);
  assert.doesNotMatch(src, /MediaPlayerElement/);
  assert.doesNotMatch(src, /SetMediaPlayer/);
  assert.match(src, /WebVideoEngine::Instance\(\)\.Attach\(m_element, m_dispatcher\)/);
  assert.match(src, /WebVideoEngine::Instance\(\)\.Detach\(m_element\)/);
  assert.match(src, /m_element\.Close\(\)/);
  assert.match(src, /IsHitTestVisible\(false\)/);
  // Isolated profile, never the web-session login folder.
  assert.match(src, /WEBVIEW2_USER_DATA_FOLDER/);
  assert.match(src, /webview2-video/);
  assert.doesNotMatch(src, /\\\\web-session|WebSessionWindow/);
  assert.match(src, /--autoplay-policy=no-user-gesture-required/);
});

test('page is local, hls.js vendored, 720p cap and one attempt kept', () => {
  const src = web();
  assert.doesNotMatch(src, /NavigateToString/);
  assert.match(src, /#include "HlsJs\.inc"/);
  assert.ok(fs.existsSync(path.join(root,
    'native/LomaTunesPlayer/hls.min.js')));
  assert.ok(fs.existsSync(path.join(root,
    'native/LomaTunesPlayer/HLS_JS_LICENSE')));
  assert.match(src, /level\.height<=720/);
  assert.match(src, /autoLevelCapping/);
  // Bounded wait, timeout is an error, never a retry loop.
  assert.match(src, /wait_for\(lock, std::chrono::seconds\(10\)/);
  assert.match(src, /wait_for\(lock, std::chrono::seconds\(20\)/);
  assert.match(src, /WEBVIDEO_LOAD_TIMEOUT/);
  assert.doesNotMatch(src, /for \(.*retry|while \(.*attempt/);
});

test('navigation, downloads and permissions are locked down', () => {
  const src = web();
  assert.match(src, /NavigationStarting/);
  assert.match(src, /args\.Cancel\(true\)/);
  assert.match(src, /NewWindowRequested/);
  assert.match(src, /DownloadStarting/);
  assert.match(src, /PermissionRequested/);
  assert.match(src, /CoreWebView2PermissionState::Deny/);
  assert.match(src, /AreDevToolsEnabled\(false\)/);
  assert.match(src, /IsPasswordAutosaveEnabled\(false\)/);
  // Process death becomes an error status (JS restores audio).
  assert.match(src, /ProcessFailed/);
  assert.match(src, /WEBVIEW2_PROCESS_FAILED/);
});

test('media headers replayed by allowlist, never logged', () => {
  const src = web() + engine();
  assert.match(src, /AddWebResourceRequestedFilter\(\s*L"https:\/\/\*\.googlevideo\.com\/\*"/);
  assert.match(engine(), /lower == L"user-agent" \|\| lower == L"referer"/);
  assert.match(web(), /Access-Control-Allow-Origin/);
  // No log line carries the stream uri or header values.
  for (const line of web().split('\n')) {
    if (line.includes('player_log::Write')) {
      assert.doesNotMatch(line, /uri|header/i, line);
    }
  }
});

test('player contract unchanged: flip, commands, SMTC delegate', () => {
  const src = engine();
  assert.match(src, /if \(mediaType == "video"\)/);
  assert.match(src, /WebVideoEngine::Instance\(\)\.Load\(/);
  // Audio detached before clip load; clip stopped on audio load.
  assert.match(src, /m_player\.Source\(nullptr\)/);
  assert.match(src, /WebVideoEngine::Instance\(\)\.Unload\(\)/);
  for (const cmd of ['Play', 'Pause', 'Stop', 'SeekTo', 'SetVolume',
                     'SetMuted', 'SetRate']) {
    assert.match(src, new RegExp(
      `WebVideoEngine::Instance\\(\\)\\.${cmd}\\(`), cmd);
  }
  // Ended reported once through the same status bridge.
  assert.match(src, /OnWebVideoStatus\(bool ended\)/);
  assert.match(src, /m_endedGeneration == m_generation\) return;/);
  // SMTC timeline/status mirror the web clock in clip mode.
  assert.match(src, /UpdateTimelineProperties\(timeline\)/);
  assert.match(src, /web\.playing \? MediaPlaybackStatus::Playing/);
  // Same status JSON shape as the MediaPlayer path.
  const webStatus = src.slice(src.indexOf('WebStatusJson(bool'),
    src.indexOf('void PlayerEngine::SetCallbacks') > -1
      ? src.length : src.length);
  for (const field of ['isLoaded', 'isPlaying', 'positionMillis',
                       'durationMillis', 'didJustFinish', 'mediaType',
                       'videoWidth', 'errorCode']) {
    assert.ok(webStatus.includes(field), field);
  }
});

test('vcxproj compiles the web engine; Android untouched by design', () => {
  const proj = read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(proj, /WebVideoEngine\.cpp/);
  assert.match(proj, /WebVideoEngine\.h/);
  // Shared JS surface unchanged: same spec, same adapter contract.
  const spec = read('src/specs/LomaTunesVideoViewNativeComponent.ts');
  assert.match(spec, /resizeMode/);
  assert.match(spec, /active/);
});

test('0.5.8 handshake: virtual host page, stage logs, page errors', () => {
  const src = web();
  // No giant inline-string document anymore.
  assert.doesNotMatch(src, /NavigateToString/);
  assert.match(src, /SetVirtualHostNameToFolderMapping\(\s*L"lomatunes-video\.local"/);
  assert.match(src, /CoreWebView2HostResourceAccessKind::Deny/);
  assert.match(src, /Navigate\(winrt::hstring\(L"https:\/\/lomatunes-video\.local\/index\.html"\)\)/);
  assert.match(src, /webview2-video-page/);
  assert.match(src, /hls\.min\.js/);
  // Only the virtual host (and about:) may navigate.
  assert.match(src, /https:\/\/lomatunes-video\.local\//);
  // Every stage logs, so one log distinguishes the failure point.
  for (const stage of ['webvideo navigate virtual-host',
                       'webvideo navigation starting local=',
                       'webvideo navigation completed success=',
                       'webvideo dom content loaded',
                       'webvideo page ready',
                       'webvideo page error name=']) {
    assert.ok(src.includes(stage), stage);
  }
  // Error hook installed before hls.js; name only, never message.
  assert.ok(src.indexOf("addEventListener('error'") <
            src.indexOf('src=\\"hls.min.js\\"'));
  assert.match(src, /WEBVIDEO_PAGE_ERROR/);
  // Load stays queued until page ready; timeout logs both flags.
  assert.match(src, /if \(!m_pageReady\) m_pendingLoadJson = json;/);
  assert.match(src, /coreReady=/);
  assert.match(src, /pageReady=/);
});

test('failed clip hides the surface: no grey residue over audio', () => {
  const src = web();
  assert.match(src, /SetSurfaceVisible\(false\)/);
  assert.match(src, /Visibility::Collapsed/);
  assert.match(src, /SetSurfaceVisible\(true\)/);
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /active=\{surfaceActive\}/);
  assert.match(adapter, /setSurfaceActive\(false\)/);
});

test('0.5.9 network: media proxied natively with CORS from the start', () => {
  const src = web();
  // ResponseReceived header append was too late for CORS
  // (WEBVIDEO_NETWORK_ERROR httpStatus=0 with page ready).
  assert.doesNotMatch(src, /core\.WebResourceResponseReceived\(/);
  assert.match(src, /ProxyMediaRequest/);
  assert.match(src, /args\.GetDeferral\(\)/);
  assert.match(src, /CreateWebResourceResponse/);
  assert.match(src, /Access-Control-Allow-Origin: \*/);
  assert.match(src, /Access-Control-Allow-Headers: Range/);
  assert.match(src, /TryAppendWithoutValidation/);
  assert.match(src, /GetHeader\(L"Range"\)/);
  assert.match(src, /Content-Range: /);
  assert.match(src, /webvideo proxy kind=/);
  assert.match(src, /webvideo proxy error kind=/);
  // Proxy logs carry kind/status/bytes only, never the signed URL.
  for (const line of src.split('\n')) {
    if (line.includes('player_log::Write') && line.includes('proxy')) {
      assert.doesNotMatch(line, /uri|header/i, line);
    }
  }
});

test('0.5.9 grey residue: failure unmounts island, not just collapse', () => {
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /if \(!surfaceActive\) return null;/);
  const view = read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
  assert.match(view, /m_island\.Content\(nullptr\)/);
  assert.match(view, /video-surface active=/);
  assert.match(view, /video-surface teardown/);
  // Page error destroys hls and clears the element source.
  assert.match(web(), /function fail\(code,http\)\{ destroyHls\(\);/);
});

test('0.6.0 timeout: startPosition, stage logs, bounded recovery', () => {
  const src = web();
  // Master manifest proxied 200, then silence: position must go
  // through hls.js (fragments at the flip point), play retried
  // on canplay, worker blob removed, cap without forced switch.
  assert.match(src, /startPosition:startAt>0\.35\?startAt:-1/);
  assert.match(src, /enableWorker:false/);
  assert.doesNotMatch(src, /hls\.currentLevel=best/);
  assert.match(src, /MEDIA_ATTACHED/);
  assert.match(src, /stage\('manifest-parsed'/);
  assert.match(src, /stage\('level-loaded'/);
  assert.match(src, /stage\('frag-loaded'/);
  assert.match(src, /stage\('buffer-appended'/);
  assert.match(src, /stage\('hls-error'/);
  assert.match(src, /stage\('play-rejected'/);
  assert.match(src, /recoverMediaError/);
  assert.match(src, /hls\.startLoad\(\)/);
  // Element error must not kill a recoverable hls.js session.
  assert.match(src, /if\(hls\) return;/);
  // Proxy: shared client, explicit length/type, media evidence.
  assert.match(src, /static http::HttpClient client;/);
  assert.match(src, /Content-Length: /);
  assert.match(src, /application\/vnd\.apple\.mpegurl/);
  assert.match(src, /elapsedMs=/);
  assert.match(src, /https:\/\/googlevideo\.com\/\*/);
  // Stage logs are enum tokens only, sanitized natively.
  assert.match(src, /webvideo stage=/);
  for (const line of src.split('\n')) {
    if (line.includes('player_log::Write') && line.includes('stage')) {
      assert.doesNotMatch(line, /uri|header/i, line);
    }
  }
});

test('0.6.1 bridge loader: adaptive loads bypass synthesized response', () => {
  const src = web();
  // Davi 0.6.1: manifest proxied 200, loader timed out at 15s,
  // same master refetched, no manifest-parsed/segment. Adaptive
  // loads now go through the message bridge, never page XHR/CORS.
  assert.match(src, /loader:BridgeLoader/);
  assert.match(src, /type:'fetch'/);
  assert.match(src, /fetch-chunk/);
  assert.match(src, /FetchForPage/);
  assert.match(src, /IsGoogleVideoUri/);
  assert.match(src, /webvideo bridge kind=/);
  // Proxy siblings fixed for the progressive fallback: stream
  // built on a background thread, response set on the UI thread,
  // newline-delimited headers (no stray \r in values).
  assert.match(src, /resume_background\(\)/);
  assert.match(src, /resume_foreground\(dispatcher\)/);
  assert.doesNotMatch(src, /Access-Control-Allow-Origin: \*\\r\\n/);
  for (const line of src.split('\n')) {
    if (line.includes('player_log::Write') &&
        (line.includes('bridge') || line.includes('proxy'))) {
      assert.doesNotMatch(line, /uri|header/i, line);
    }
  }

  // Run the actual page script with mocks and drive the loader.
  const script = src.match(/<script>\n(\(function\(\)[\s\S]*?)<\/script>/)[1];
  const posted = [];
  let messageHandler = null;
  let hlsConfig = null;
  const handlers = {};
  function Hls(config) {
    hlsConfig = config;
    this.on = (event, fn) => { handlers[event] = fn; };
    this.attachMedia = () => handlers[Hls.Events.MEDIA_ATTACHED]();
    this.loadSource = () => {};
    this.destroy = () => {};
  }
  Hls.isSupported = () => true;
  Hls.Events = {MEDIA_ATTACHED: 'ma', MANIFEST_PARSED: 'mp',
    LEVEL_LOADED: 'll', FRAG_LOADED: 'fl', BUFFER_APPENDED: 'ba',
    ERROR: 'err'};
  Hls.ErrorTypes = {NETWORK_ERROR: 'networkError',
    MEDIA_ERROR: 'mediaError'};
  const video = {style: {}, readyState: 0, paused: true, ended: false,
    currentTime: 0, duration: NaN, volume: 1, muted: false,
    playbackRate: 1, videoWidth: 0, videoHeight: 0,
    addEventListener() {}, pause() {}, load() {},
    removeAttribute() {}, canPlayType: () => ''};
  const sandbox = {
    document: {getElementById: () => video},
    chrome: {webview: {
      postMessage: (json) => posted.push(JSON.parse(json)),
      addEventListener: (name, fn) => { messageHandler = fn; },
    }},
    window: {Hls}, Hls, console, setTimeout, clearTimeout,
    performance, TextDecoder, atob,
  };
  vm.runInNewContext(script, sandbox);
  messageHandler({data: {type: 'load', generation: 1,
    uri: 'https://manifest.googlevideo.com/api/manifest/x.m3u8',
    adaptive: true, positionMs: 42000, shouldPlay: false,
    volume: 1, muted: false, rate: 1, resizeMode: 'contain'}});
  assert.equal(typeof hlsConfig.loader, 'function');

  const b64 = (bytes) => Buffer.from(bytes).toString('base64');
  const drive = (context, chunks, status = 200) => {
    let result = null;
    const loader = new hlsConfig.loader(hlsConfig);
    loader.load(context, {timeout: 5000}, {
      onSuccess: (response, stats) => { result = {response, stats}; },
      onError: (error) => { result = {error}; },
      onTimeout: () => { result = {timeout: true}; },
    });
    const fetchPost = posted.filter((m) => m.type === 'fetch').pop();
    chunks.forEach((data, seq) => messageHandler({data: {
      type: 'fetch-chunk', id: fetchPost.id, seq,
      total: chunks.length, status,
      error: status >= 400, data,
    }}));
    return {result, fetchPost, loader};
  };

  // Master/variant playlist: text response.
  const manifest = drive(
    {url: 'https://manifest.googlevideo.com/x.m3u8', responseType: ''},
    [b64('#EXTM3U\n')]);
  assert.equal(manifest.result.response.data, '#EXTM3U\n');
  assert.equal(manifest.result.stats.loaded, 8);
  assert.ok(manifest.result.stats.loading.end >=
    manifest.result.stats.loading.start);

  // Media segment: ranged arraybuffer reassembled from chunks.
  const segment = drive(
    {url: 'https://rr1.googlevideo.com/videoplayback',
     responseType: 'arraybuffer', rangeStart: 10, rangeEnd: 20},
    [b64([1, 2, 3]), b64([4, 5])]);
  assert.equal(segment.fetchPost.rangeStart, 10);
  assert.equal(segment.fetchPost.rangeEnd, 20);
  assert.deepEqual([...new Uint8Array(segment.result.response.data)],
    [1, 2, 3, 4, 5]);

  // Expired signed URL surfaces as the HTTP code for hls.js.
  const expired = drive(
    {url: 'https://rr1.googlevideo.com/videoplayback',
     responseType: 'arraybuffer'}, [''], 403);
  assert.equal(expired.result.error.code, 403);
});

test('loading clip shows cover/lyrics/loading, never grey surface', () => {
  // Davi: while the clip could not play it stayed on a grey
  // screen. The surface now loads underneath an opaque
  // cover/lyrics/loading overlay revealed only by first frame.
  const overlay = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/player/PlayerVideoLoadingOverlay.js'), 'utf8');
  assert.match(overlay, /TrackArtwork/);
  assert.match(overlay, /ActivityIndicator/);
  assert.match(overlay, /Carregando videoclipe/);
  assert.match(overlay, /autoLyrics/);
  assert.match(overlay, /pointerEvents="none"/);
  assert.match(overlay, /backgroundColor: '#121212'/);

  const winView = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(winView, /PlayerVideoLoadingOverlay/);
  assert.match(winView, /!firstFrameReady/);
  assert.match(winView, /onReadyForDisplay/);
  assert.match(winView, /status\?\.firstFrameReady/);
  // Reset per load generation: a new clip starts covered again,
  // buffering after the first frame never brings the overlay back.
  assert.match(winView, /setFirstFrameReady\(false\)[\s\S]*videoSource\.loadGeneration/);
  assert.match(winView, /hud: \{zIndex: 2\}/);

  const androidView = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/player/PlayerVideoView.js'), 'utf8');
  assert.match(androidView, /PlayerVideoLoadingOverlay/);
  assert.match(androidView, /onReadyForDisplay/);
  assert.match(androidView, /!firstFrameReady/);

  const player = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/Player.js'), 'utf8');
  assert.match(player, /autoLyrics=\{autoLyrics\}/);

  // First-frame signal end to end: page loadeddata/playing/rVFC ->
  // native state -> status JSON -> normalize -> adapter callback.
  const src = web();
  assert.match(src, /firstFrameReady:firstFrame/);
  assert.match(src, /loadeddata/);
  assert.match(src, /requestVideoFrameCallback/);
  assert.match(src, /stage\('first-frame'/);
  assert.match(src, /m_state\.firstFrameReady = Bool\(message, L"firstFrameReady"/);
  assert.match(engine(), /firstFrameReady/);
  const logic = read('src/adapters/playerLogic.cjs');
  assert.match(logic, /firstFrameReady: status\.firstFrameReady === true/);
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /onReadyForDisplay/);
  assert.match(adapter, /firstFrameNotifiedRef/);
  // Failure still unmounts the island: audio returns with no grey.
  assert.match(adapter, /if \(!surfaceActive\) return null;/);
});
