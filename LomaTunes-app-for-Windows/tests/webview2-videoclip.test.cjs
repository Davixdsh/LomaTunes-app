// Static + page-script contracts for the WebView2 videoclip.
// Davi's 0.5.6 flip collapsed the Windows shell through Media
// Foundation retries; 0.5.7 contained it but the clip stream was
// still rejected as H.264 720p (MF_E_INVALID_STREAM_DATA). The clip
// now renders in Chromium (separate processes) behind the same JS
// status contract; audio stays on the single MediaPlayer. The
// Windows clip is progressive MP4 only (H.264/AAC, muxed or
// locally remuxed): one <video src>, a chunked Range proxy for the
// signed remote MP4, native Range serving for the local remux. Only a
// real Windows build + Davi's PC prove pixels; these pin the
// mechanisms so they cannot silently regress.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {execFileSync, spawnSync} = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const web = () => read('native/LomaTunesPlayer/WebVideoEngine.cpp');
const webHeader = () => read('native/LomaTunesPlayer/WebVideoEngine.h');
const engine = () => read('native/LomaTunesPlayer/PlayerEngine.cpp');
const view = () => read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');

test('clip surface is WinUI WebView2 in XamlIsland with RNW XamlSupport', () => {
  const src = view();
  // Proven RNW pattern: builder.as<winrt::Microsoft::ReactNative::IReactViewComponentBuilder>().XamlSupport(true) bootstraps the
  // WinUI XAML framework, WinUI WebView2 control in a XamlIsland
  // connected through ContentIslandComponentView. The previous
  // system-visual composition island mismatched RNW's Microsoft-
  // visual ChildSiteLink and presented grey while audio played.
  assert.match(src, /builder\.as<winrt::Microsoft::ReactNative::IReactViewComponentBuilder>\(\)\.XamlSupport\(true\)/);
  assert.match(src, /Microsoft::UI::Xaml::Controls::WebView2/);
  assert.match(src, /Microsoft::UI::Xaml::XamlIsland/);
  assert.match(src, /m_island\.Content\(m_root\)/);  // parented once, never reparented on active
  assert.match(src, /Connect\(m_island\.ContentIsland\(\)\)/);
  assert.doesNotMatch(src, /CreateForSystemVisual|RootVisualTarget|CompositionController/);
  assert.doesNotMatch(src, /MediaPlayerElement|SetMediaPlayer/);
  assert.match(src, /EnsureCoreWebView2Async\(environment\)/);
  assert.match(src, /WebVideoEngine::Instance\(\)\.Attach\(\s*m_core, m_dispatcher, m_surfaceGeneration,/);
  assert.match(src, /Detach\(m_core\)/);
  assert.match(src, /m_element\.Close\(\)/);
  assert.match(src, /m_island\.Close\(\)/);
  assert.match(src, /CoreWebView2Environment::CreateWithOptionsAsync/);
  assert.match(src, /CoreWebView2EnvironmentOptions/);
  assert.match(src, /AdditionalBrowserArguments/);
  assert.doesNotMatch(src, /WEBVIEW2_USER_DATA_FOLDER|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS/);
  assert.match(src, /webview2-video/);
  assert.match(src, /--autoplay-policy=no-user-gesture-required/);
  // Davi 2026-12-30 F11: surfaceVisible acked, grey screen.
  // DirectComposition hardware video overlay plane presented
  // grey on his GPU; Chromium must composite video itself.
  assert.match(src, /--disable-direct-composition-video-overlays/);
  assert.match(src, /m_element\.Width\(width\)/);
  assert.match(src, /m_element\.Height\(height\)/);
  // Reveal never gates by opacity (grey video plane, Davi
  // 2026-12-30): element/root stay Opacity 1, inactive collapses,
  // and a 0 frame clears the pinned size instead of leaving stale.
  assert.match(src, /m_element\.Opacity\(1\.0\)/);
  assert.match(src, /m_root\.Opacity\(1\.0\)/);
  assert.doesNotMatch(src, /Opacity\(opacity\)/);
  assert.match(src, /quiet_NaN/);
  assert.doesNotMatch(src, /width - m_frameWidth > 1/);  // no deadband
  assert.match(src, /video-surface core timeout/);
  assert.match(src, /MarkCoreFailed\(\s*(?:self->)?m_surfaceGeneration\)/);
});
test('MP4 only: no adaptive player library, manifest or bridge loader', () => {
  for (const gone of ['hls.min.js', 'HLS_JS_LICENSE', 'HlsJs.inc']) {
    assert.ok(!fs.existsSync(path.join(root,
      'native/LomaTunesPlayer', gone)), gone);
  }
  const nativeDir = path.join(root, 'native/LomaTunesPlayer');
  const native = fs.readdirSync(nativeDir)
    .filter((name) => /\.(cpp|h)$/.test(name))
    .map((name) => fs.readFileSync(path.join(nativeDir, name), 'utf8'))
    .join('\n');
  const adapters = ['YtDlpBridge.windows.js', 'streamMetadata.windows.js',
    'playerLogic.cjs', 'expo-av.windows.js', 'PlayerVideoView.windows.js']
    .map((name) => read(`src/adapters/${name}`)).join('\n');
  for (const banned of [/hls\.js/i, /HlsJs/, /BridgeLoader/, /fetch-chunk/,
                        /MANIFEST_PARSED/, /application\/vnd\.apple\.mpegurl/]) {
    assert.doesNotMatch(native, banned, String(banned));
    assert.doesNotMatch(adapters, banned, String(banned));
  }
  const proj = read('windows/LomaTunesWindows/LomaTunesWindows.vcxproj');
  assert.match(proj, /WebVideoEngine\.cpp/);
  assert.doesNotMatch(proj, /HlsJs|hls\.min/);
  // One <video>, one src assignment path, no MSE.
  const src = web();
  assert.match(src, /<video id="v" playsinline preload="auto"><\/video>/);
  assert.match(src, /v\.src=msg\.uri;/);
  assert.doesNotMatch(src, /MediaSource|SourceBuffer|attachMedia/);
  // Adaptive flag/path removed from the engine contract.
  assert.doesNotMatch(webHeader(), /bool adaptive/);
  assert.doesNotMatch(src, /msg\.adaptive/);
  assert.doesNotMatch(engine(), /Load\(\s*uriText, adaptive/);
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
  // Process death becomes an error status (JS restores audio) and
  // settles/notifies any Load waiter.
  assert.match(src, /ProcessFailed/);
  assert.match(src, /WEBVIEW2_PROCESS_FAILED/);
});

test('page handshake: virtual host, ready releases one queued load', () => {
  const src = web();
  assert.doesNotMatch(src, /NavigateToString/);
  assert.match(src, /SetVirtualHostNameToFolderMapping\(\s*L"lomatunes-video\.local"/);
  assert.match(src, /CoreWebView2HostResourceAccessKind::Deny/);
  assert.match(src, /Navigate\(winrt::hstring\(L"https:\/\/lomatunes-video\.local\/index\.html"\)\)/);
  assert.match(src, /webview2-video-page/);
  for (const stage of ['webvideo navigate virtual-host',
                       'webvideo navigation starting local=',
                       'webvideo navigation completed success=',
                       'webvideo dom content loaded',
                       'webvideo page ready',
                       'webvideo page error name=']) {
    assert.ok(src.includes(stage), stage);
  }
  assert.match(src, /WEBVIDEO_PAGE_ERROR/);
  // Exactly one delivery: queued only when not ready, posted once
  // by the ready handler; ready itself notifies waiters outside
  // the lock (a parked Load must wake even with nothing queued).
  assert.match(src, /if \(!pageReady\) m_pendingLoadJson = json;/);
  assert.match(src, /pendingLoad = m_pendingLoadJson;\s*m_pendingLoadJson\.clear\(\);/);
  assert.match(src, /if \(notify \|\| settled\) m_cv\.notify_all\(\);/);
  // Detach settles and notifies too.
  const detach = src.slice(src.indexOf('bool WebVideoEngine::Detach'),
    src.indexOf('void WebVideoEngine::SetResizeMode'));
  assert.match(detach, /m_loadSettled = true;/);
  assert.match(detach, /m_cv\.notify_all\(\);/);
  // Generation guard on every page message kind.
  assert.match(src, /generation != 0 && generation != m_loadGeneration/);
  assert.match(src, /generation != m_loadGeneration \|\| !m_state\.active/);
  // Loaded is canplay only; first frame is rVFC armed after
  // the initial seek settles, loadeddata only as fallback.
  // Playing/loadeddata at the pre-seek position never reveal.
  assert.match(src, /loaded:v\.readyState>=3/);
  assert.match(src, /addEventListener\('canplay'/);
  assert.match(src, /addEventListener\('loadeddata'/);
  assert.match(src, /requestVideoFrameCallback/);
  assert.doesNotMatch(src, /loaded:true/);
  // Order: seeked settles the seek, settling arms rVFC, and
  // markFirstFrame itself refuses to run before that.
  const seeked = src.slice(src.indexOf("addEventListener('seeked'"),
    src.indexOf("addEventListener('canplay'"));
  assert.match(seeked, /if\(pendingSeek>=0\) settleSeek\(\);/);
  const settle = src.slice(src.indexOf('function settleSeek()'),
    src.indexOf('function tryPlay()'));
  assert.ok(settle.indexOf('seekSettled=true;') <
    settle.indexOf('watchFrame(generation);'),
    'seek settles before rVFC is armed');
  assert.match(src, /if\(firstFrame\|\|failed\|\|unloading\|\|!seekSettled\) return;/);
  const playing = src.slice(src.indexOf("addEventListener('playing'"),
    src.indexOf("addEventListener('waiting'"));
  assert.doesNotMatch(playing, /markFirstFrame/);
  const loadeddata = src.slice(src.indexOf("addEventListener('loadeddata'"),
    src.indexOf("addEventListener('playing'"));
  assert.ok(loadeddata.indexOf('if(!seekSettled) return;') <
    loadeddata.indexOf("markFirstFrame('loadeddata')"),
    'loadeddata fallback only after the seek settles');
  assert.match(loadeddata,
    /if\(!v\.requestVideoFrameCallback\) markFirstFrame\('loadeddata'\);/);
});

test('teardown during async creation settles Load; stale failure keeps attached surface', () => {
  const src = web();
  const viewSrc = view();
  // The view claims a surface generation up front and carries
  // it through attach/failure/teardown.
  assert.match(viewSrc, /m_surfaceGeneration =\s*lomatunes::WebVideoEngine::Instance\(\)\.BeginSurfaceCreation\(\);/);
  const teardown = viewSrc.slice(viewSrc.indexOf('::Teardown() noexcept'),
    viewSrc.indexOf('void LomaTunesVideoViewComponentView::ApplyFrameSize'));
  // Attached controller: Detach. Still creating: SurfaceTornDown
  // (Detach would never run, leaving Load parked to timeout).
  assert.match(teardown, /if \(m_core\)[\s\S]*Detach\(m_core\)[\s\S]*else[\s\S]*SurfaceTornDown\(\s*m_surfaceGeneration\)/);
  const tornDown = src.slice(
    src.indexOf('void WebVideoEngine::SurfaceTornDown'),
    src.indexOf('void WebVideoEngine::SetResizeMode'));
  // Waiting Load settles immediately as an error (JS restores
  // audio), without poisoning the next Load.
  assert.match(tornDown, /if \(m_loadSettled\) return;/);
  assert.match(tornDown, /FailLocked\(\s*"WEBVIDEO_SURFACE_TORN_DOWN"/);
  assert.match(tornDown, /NotifyFailure\(generation\);/);
  assert.doesNotMatch(tornDown, /m_coreFailed = true;/);
  // Stale generation or a valid attached controller: ignored,
  // in both teardown and creation failure, and the guards run
  // before any poisoning/settling under the same lock.
  for (const body of [tornDown, src.slice(
      src.indexOf('void WebVideoEngine::MarkCoreFailed'),
      src.indexOf('void WebVideoEngine::SurfaceTornDown'))]) {
    assert.match(body, /m_pendingSurfaceGeneration != 0[\s\S]*stale surface ignored/);
    assert.match(body, /if \(m_core &&\s*m_attachedSurfaceGeneration != surfaceGeneration\) \{[\s\S]*attached surface kept/);
    assert.ok(body.indexOf('attached surface kept') <
      body.indexOf('FailLocked('), 'attached guard precedes settle');
  }
  const markFailed = src.slice(
    src.indexOf('void WebVideoEngine::MarkCoreFailed'),
    src.indexOf('void WebVideoEngine::SurfaceTornDown'));
  assert.ok(markFailed.indexOf('attached surface kept') <
    markFailed.indexOf('m_coreFailed = true;'),
    'attached guard precedes coreFailed poisoning');
  // FailLocked is the single settle mutation; NotifyFailure
  // wakes the waiter and hides/emits outside the lock.
  assert.match(src, /uint64_t WebVideoEngine::FailLocked/);
  assert.match(src, /void WebVideoEngine::NotifyFailure[\s\S]*m_cv\.notify_all\(\);[\s\S]*SetSurfaceVisible\(false, generation\);[\s\S]*Notify\(false\);/);
});

test('stale Attach generation never replaces the newer surface', () => {
  const src = web();
  const attach = src.slice(src.indexOf('void WebVideoEngine::Attach'),
    src.indexOf('bool WebVideoEngine::Detach'));
  // Older than the surface still creating or already attached
  // (or no generation at all): rejected under the same lock,
  // before m_core/core/page readiness are touched.
  assert.match(attach, /stale = surfaceGeneration == 0 \|\|\s*surfaceGeneration < m_pendingSurfaceGeneration \|\|\s*\(m_core &&\s*surfaceGeneration < m_attachedSurfaceGeneration\);/);
  assert.ok(attach.indexOf('stale = surfaceGeneration') <
    attach.indexOf('m_core = core;'),
    'stale guard precedes replacing the controller');
  assert.match(attach, /if \(stale\) \{\s*player_log::Write\("webvideo attach stale surface ignored"\);/);
  // The rejected controller is hidden, but never the one the
  // engine is actually using, and StartCore never runs for it.
  assert.match(attach, /hideStale = !SameCore\(m_core, core\);/);
  assert.match(attach, /if \(hideStale && setSurfaceVisible\) setSurfaceVisible\(false\);/);
  assert.ok(attach.indexOf('attach stale surface ignored') <
    attach.indexOf('StartCore(core);'),
    'stale Attach returns before StartCore');
});

test('remote MP4 proxy: chunked ranges, exact 200/206, expired status', () => {
  const src = web();
  assert.match(src, /AddWebResourceRequestedFilter\(\s*L"https:\/\/\*\.googlevideo\.com\/\*"/);
  assert.match(src, /https:\/\/googlevideo\.com\/\*/);
  assert.match(engine(), /lower == L"user-agent" \|\| lower == L"referer"/);
  assert.match(src, /ProxyMediaRequest/);
  assert.match(src, /args\.GetDeferral\(\)/);
  assert.match(src, /CreateWebResourceResponse/);
  assert.match(src, /Access-Control-Allow-Origin: \*/);
  assert.match(src, /Access-Control-Allow-Headers: Range/);
  assert.match(src, /TryAppendWithoutValidation/);
  assert.match(src, /GetHeader\(L"Range"\)/);
  // Bounded chunks: 1 MiB opening / 4 MiB continuation cap,
  // parsed + capped range, input-stream read that stops at
  // the cap; never a whole-file buffer.
  assert.match(src, /web_video::ProxySliceCap\(/);
  assert.match(src, /http_range::ParseRangeHeader\(range\)/);
  assert.match(src, /http_range::CapRangeRequest\(parsed, sliceCap\)/);
  assert.match(src, /ReadAsInputStreamAsync\(\)/);
  assert.doesNotMatch(src, /ReadAsBufferAsync/);
  // Invalid range -> 416; upstream 416 forwarded with its total.
  assert.match(src, /FormatUnsatisfiableRange\(0, false\)/);
  assert.match(src, /status == 416/);
  // Range ignored at a nonzero start -> 502, never wrong bytes.
  assert.match(src, /capped\.start > 0 \|\| suffixTooBig/);
  assert.match(src, /outStatus = 502/);
  // Synthesized 206 for a 200 first chunk; headers preserved.
  assert.match(src, /FormatContentRange\(/);
  assert.match(src, /Content-Range: /);
  assert.match(src, /LookupHeader\(response, L"ETag"\)/);
  assert.match(src, /LookupHeader\(response, L"Last-Modified"\)/);
  assert.match(src, /Accept-Ranges: bytes/);
  assert.match(src, /kind == "dash-audio" \? L"audio\/mp4" : L"video\/mp4"/);
  // HEAD is headers-only.
  assert.match(src, /http::HttpMethod::Head\(\)/);
  assert.match(src, /if \(!head && bytes\.size\(\) > bytesOffset\)/);
  // Expired signed URL refined from the recorded proxy status.
  assert.match(src, /RecordProxyHttpStatus/);
  assert.match(src, /m_lastProxyHttpStatus == 403/);
  assert.match(src, /STREAM_URL_EXPIRED/);
  // Stream built on a background thread, response set on the UI
  // thread, newline-delimited headers.
  assert.match(src, /resume_background\(\)/);
  assert.match(src, /ResumeOnDispatcher\{dispatcher\}/);
  assert.doesNotMatch(src, /Access-Control-Allow-Origin: \*\\r\\n/);
  // Proxy logs carry kind/status/bytes/rangeStart only. Kind is
  // mp4 for the remux/local path and dash-video/dash-audio for
  // the streaming DASH path, so the log line is built dynamically.
  assert.match(src, /webvideo proxy kind="\) \+ kind \+/);
  assert.match(src, /"dash-video"/);
  assert.match(src, /"dash-audio"/);
  assert.match(src, /rangeStart=/);
  for (const line of src.split('\n')) {
    if (line.includes('player_log::Write')) {
      assert.doesNotMatch(line, /uri|header/i, line);
    }
  }
});

test('range parser compiles: explicit/open/suffix/invalid and cap', (t) => {
  const compiler = ['g++', 'clang++', 'c++'].find((cmd) =>
    spawnSync(cmd, ['--version'], {encoding: 'utf8'}).status === 0);
  if (!compiler) { t.skip('no host C++ compiler'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lomatunes-mp4range-'));
  const harness = path.join(dir, 'range_test.cpp');
  fs.writeFileSync(harness, `
#include "HttpRangeProbe.h"
#include <cassert>
#include <iostream>
using namespace lomatunes::http_range;
int main() {
  auto none = ParseRangeHeader(L"");
  assert(!none.present && none.valid);
  auto cappedNone = CapRangeRequest(none, 4194304);
  assert(!cappedNone.suffix && cappedNone.start == 0 &&
         cappedNone.end == 4194303);
  auto explicitRange = ParseRangeHeader(L"bytes=100-199");
  assert(explicitRange.present && explicitRange.valid &&
         explicitRange.start == 100 && explicitRange.end == 199);
  auto open = ParseRangeHeader(L"bytes=10000000-");
  auto cappedOpen = CapRangeRequest(open, 4194304);
  assert(cappedOpen.start == 10000000 &&
         cappedOpen.end == 10000000 + 4194303);
  auto huge = ParseRangeHeader(L"bytes=0-999999999");
  assert(CapRangeRequest(huge, 4194304).end == 4194303);
  auto suffix = ParseRangeHeader(L"bytes=-500");
  assert(suffix.valid && suffix.suffix && suffix.suffixLength == 500);
  assert(CapRangeRequest(suffix, 4194304).suffixLength == 500);
  auto bigSuffix = ParseRangeHeader(L"bytes=-999999999");
  assert(CapRangeRequest(bigSuffix, 4194304).suffixLength == 4194304);
  assert(!ParseRangeHeader(L"bytes=200-100").valid);
  assert(!ParseRangeHeader(L"bytes=-0").valid);
  assert(!ParseRangeHeader(L"bytes=-").valid);
  assert(!ParseRangeHeader(L"bytes=abc-def").valid);
  assert(!ParseRangeHeader(L"bytes=1-2-3").valid);
  // Ignored per RFC: unknown unit and multi-range.
  assert(!ParseRangeHeader(L"items=0-10").present);
  assert(!ParseRangeHeader(L"bytes=0-10,20-30").present);
  assert(FormatContentRange(0, 99, 1000, false) == L"bytes 0-99/1000");
  assert(FormatContentRange(0, 99, 0, true) == L"bytes 0-99/*");
  assert(FormatUnsatisfiableRange(1000, true) == L"bytes */1000");
  assert(FormatUnsatisfiableRange(0, false) == L"bytes */*");
  // Local file of known size: exact 200/206/416, bounded slices.
  auto whole = ResolveLocalRange(ParseRangeHeader(L""), 1000, 4194304);
  assert(whole.status == 200 && whole.start == 0 && whole.end == 999);
  auto firstSlice = ResolveLocalRange(ParseRangeHeader(L""), 10000000, 4194304);
  assert(firstSlice.status == 206 && firstSlice.start == 0 &&
         firstSlice.end == 4194303);
  auto seek = ResolveLocalRange(ParseRangeHeader(L"bytes=4500000-"), 10000000, 4194304);
  assert(seek.status == 206 && seek.start == 4500000 &&
         seek.end == 4500000 + 4194303);
  auto tail = ResolveLocalRange(ParseRangeHeader(L"bytes=-500"), 10000, 4194304);
  assert(tail.status == 206 && tail.start == 9500 && tail.end == 9999);
  auto clamped = ResolveLocalRange(ParseRangeHeader(L"bytes=9000-999999"), 10000, 4194304);
  assert(clamped.status == 206 && clamped.end == 9999);
  assert(ResolveLocalRange(ParseRangeHeader(L"bytes=10000-"), 10000, 4194304).status == 416);
  assert(ResolveLocalRange(ParseRangeHeader(L"bytes=200-100"), 10000, 4194304).status == 416);
  assert(ResolveLocalRange(ParseRangeHeader(L""), 0, 4194304).status == 416);
  // Source classification: https googlevideo only, empty distinct.
  assert(ClassifyRemoteSource("") == RemoteSourceKind::kEmpty);
  assert(ClassifyRemoteSource(
      "https://rr1---sn-x.googlevideo.com/videoplayback?expire=1") ==
      RemoteSourceKind::kGoogleVideoHttps);
  assert(ClassifyRemoteSource("http://rr1.googlevideo.com/v") ==
         RemoteSourceKind::kRejected);
  assert(ClassifyRemoteSource("https://evilgooglevideo.com/v") ==
         RemoteSourceKind::kRejected);
  assert(ClassifyRemoteSource("https://googlevideo.com.evil.com/v") ==
         RemoteSourceKind::kRejected);
  assert(ClassifyRemoteSource("https://user@rr1.googlevideo.com/v") ==
         RemoteSourceKind::kRejected);
  assert(ClassifyRemoteSource("https://rr1.googlevideo.com:443/v") ==
         RemoteSourceKind::kRejected);
  // Chromium treats backslash as slash: this must not classify
  // as googlevideo while loading host "evil" in the page.
  assert(ClassifyRemoteSource("https://evil\\\\.googlevideo.com/v") ==
         RemoteSourceKind::kRejected);
  assert(ClassifyRemoteSource("https://rr1%2egooglevideo.com/v") ==
         RemoteSourceKind::kRejected);
  // Header sanitize: allowlist, dedupe last-wins, CRLF stripped.
  auto headers = SanitizeWebHeaders({
      {L"user-agent", L"UA1"}, {L"User-Agent", L"UA2\\r\\nX-Evil: 1"},
      {L"Cookie", L"secret"}, {L"referer", L" https://example.com/ "},
      {L"Origin", L""}});
  assert(headers.size() == 2);
  assert(headers[0].first == L"User-Agent" &&
         headers[0].second == L"UA2X-Evil: 1");
  assert(headers[1].first == L"Referer" &&
         headers[1].second == L"https://example.com/");
  // HEAD honest length.
  assert(HeadContentLength(200, 1000, false) == 1000);
  assert(HeadContentLength(206, 500, true) == 500);
  assert(HeadContentLength(206, 500, false) == 0);
  assert(HeadContentLength(403, 1000, false) == 0);
  assert(HeadContentLength(416, 1000, true) == 0);
  // 206 validate/truncate.
  assert(Validate206Slice(0, 99, 1000, false, false, 0, true, 99,
                          4194304, 100) == 100);
  assert(Validate206Slice(0, 9999999, 20000000, false, false, 0, true,
                          4194303, 4194304, std::nullopt) == 4194304);
  assert(Validate206Slice(100, 199, 1000, false, false, 0, true, 99,
                          4194304, 100) == 0);  // wrong start
  assert(Validate206Slice(900, 999, 1000, false, true, 0, false, 0,
                          4194304, 100) == 100);  // suffix tail
  assert(Validate206Slice(900, 998, 1000, false, true, 0, false, 0,
                          4194304, 99) == 0);  // suffix not at EOF
  assert(Validate206Slice(0, 99, 1000, false, false, 0, true, 99,
                          4194304, 0) == 0);  // CL 0 invalid
  assert(Validate206Slice(0, 99, 1000, false, false, 0, true, 99,
                          4194304, 40) == 40);  // CL truncates
  std::cout << "mp4-range-ok\\n";
}`);
  const exe = path.join(dir, 'range_test');
  execFileSync(compiler, ['-std=c++17', '-I',
    path.join(root, 'native/LomaTunesPlayer'), harness, '-o', exe]);
  assert.match(execFileSync(exe, {encoding: 'utf8'}), /mp4-range-ok/);
});

test('local remux MP4: native Range serving, no folder mapping', () => {
  const src = web();
  assert.match(src, /lomatunes-media\.local/);
  assert.match(src, /AddWebResourceRequestedFilter\(\s*L"https:\/\/lomatunes-media\.local\/\*"/);
  assert.match(src, /ServeLocalMediaRequest/);
  assert.match(src, /http_range::ResolveLocalRange\(\s+parsed, total,\s+web_video::ProxySliceCap\(/);
  assert.match(src, /Content-Type: video\/mp4/);
  assert.match(src, /webvideo local kind=local-mp4 status=/);
  assert.match(src, /rangeStart=/);
  // Davi 0.6.3: the folder mapping was applied mid-navigation and
  // the clip stalled into code4 with no byte served. The media
  // host must never be folder-mapped again (page host Deny stays).
  assert.doesNotMatch(src, /ApplyMediaMapping|QueueMediaMapping|ClearVirtualHostNameToFolderMapping/);
  assert.doesNotMatch(src,
    /SetVirtualHostNameToFolderMapping\(\s*L"lomatunes-media\.local"/);
  assert.match(src, /CoreWebView2HostResourceAccessKind::Deny/);
  // Only the exact segment resolved for the current load is
  // readable; the path is recorded before the load command posts.
  assert.match(src, /segment == localSegment/);
  assert.match(src, /m_localMediaPath = resolved\.mediaPath;/);
  const load = src.slice(src.indexOf('WebVideoState WebVideoEngine::Load'));
  assert.ok(load.indexOf('m_localMediaPath = resolved.mediaPath;') <
            load.indexOf('PostCommand(json, web_video::CommandKind::kLoad, generation);'));
  assert.match(src, /LOCAL_MP4_MISSING/);
  assert.match(src, /LOCAL_MP4_INVALID/);
  assert.match(src, /GetFileAttributesExW/);
  assert.match(src, /PercentEncodeSegment\(fileName\)/);
  // Stale requests after unload/failure reach nothing.
  assert.match(src, /m_localMediaPath\.clear\(\);/);
  assert.match(src, /m_localMediaSegment\.clear\(\);/);
  // Non-MP4 remote/local sources rejected before the page.
  assert.match(src, /STREAM_INCOMPATIBLE_FORMAT/);
  assert.match(src, /EndsWith\(path, "\.webm"\)/);
  // Element error/stalled stages carry ready/network state so the
  // next log separates transport from decode without URLs.
  assert.match(src, /networkState:v\.networkState/);
});

test('player contract: MP4 guard before load, commands, SMTC delegate', () => {
  const src = engine();
  assert.match(src, /if \(mediaType == "video"\)/);
  assert.match(src, /incompatibleVideo/);
  assert.ok(src.indexOf('if (incompatibleVideo)') <
            src.indexOf('WebVideoEngine::Instance().Load('));
  assert.match(src, /STREAM_INCOMPATIBLE_FORMAT/);
  // Audio detached before clip load; clip stopped on audio load.
  assert.match(src, /m_player\.Source\(nullptr\)/);
  assert.match(src, /WebVideoEngine::Instance\(\)\.Unload\(\)/);
  for (const cmd of ['Play', 'Pause', 'Stop', 'SeekTo', 'SetVolume',
                     'SetMuted', 'SetRate']) {
    assert.match(src, new RegExp(
      `WebVideoEngine::Instance\\(\\)\\.${cmd}\\(`), cmd);
  }
  assert.match(src, /OnWebVideoStatus\(bool ended\)/);
  assert.match(src, /m_endedGeneration == m_generation\) return;/);
  assert.match(src, /UpdateTimelineProperties\(timeline\)/);
  assert.match(src, /web\.playing \? MediaPlaybackStatus::Playing/);
  for (const field of ['isLoaded', 'firstFrameReady', 'isPlaying',
                       'positionMillis', 'durationMillis',
                       'didJustFinish', 'mediaType', 'videoWidth',
                       'errorCode']) {
    assert.ok(src.includes(field), field);
  }
});

test('failed clip hides the surface: no grey residue over audio', () => {
  const src = web();
  assert.match(src, /SetSurfaceVisible\(false, generation\)/);
  // Controller IsVisible=false is transparent/not rendered; the
  // flag is recorded before async controller creation finishes.
  assert.match(src, /setVisible\(visible\)/);
  assert.match(src, /m_surfaceVisible = visible;/);
  // Invisible until first frame, in order: Attach forces
  // invisible before StartCore (never applies a recorded
  // visible=true to the frameless page), Load hides before
  // the load command is queued/posted, and the single show
  // is the first-frame status, before JS is notified.
  assert.match(src, /ApplySurfaceVisible[\s\S]*visible = m_surfaceVisible;/);
  const attach = src.slice(src.indexOf('void WebVideoEngine::Attach'),
    src.indexOf('bool WebVideoEngine::Detach'));
  assert.doesNotMatch(attach, /visible = m_surfaceVisible;/);
  assert.match(attach, /m_surfaceVisible = false;/);
  assert.ok(attach.indexOf('setSurfaceVisible(false);',
      attach.indexOf('"webvideo attach")')) <
    attach.indexOf('StartCore(core);'),
    'Attach hides before StartCore');
  const load = src.slice(src.indexOf('WebVideoState WebVideoEngine::Load'),
    src.indexOf('void WebVideoEngine::Play()'));
  assert.doesNotMatch(load, /SetSurfaceVisible\(true,/);
  assert.ok(load.indexOf('m_surfaceVisible = false;') <
    load.indexOf('SetSurfaceVisible(false, generation);'),
    'Load records invisible under the lock before applying');
  assert.ok(load.indexOf('SetSurfaceVisible(false, generation);',
      load.indexOf('std::string json')) <
    load.indexOf('if (!pageReady) m_pendingLoadJson = json;'),
    'Load hides before queueing/posting the load command');
  assert.equal((src.match(/SetSurfaceVisible\(true, generation\)/g) || []).length, 2,
    'reveal plus suspension-resume re-apply, both generation-guarded');
  const onMessage = src.slice(
    src.indexOf('void WebVideoEngine::OnPageMessage'),
    src.indexOf('uint64_t WebVideoEngine::FailLocked'));
  assert.match(onMessage,
    /reveal = m_state\.firstFrameReady &&\s+\(!m_surfaceVisible \|\| !m_surfaceVisibleAcked\) &&/);
  assert.ok(onMessage.indexOf('if (reveal) SetSurfaceVisible(true, generation);') <
    onMessage.indexOf('if (notify) Notify(ended);'),
    'reveal precedes the JS status notify');
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /active=\{surfaceActive\}/);
  assert.match(adapter, /setSurfaceActive\(false\)/);
  assert.match(adapter, /if \(!surfaceActive\) return null;/);
  const viewSrc = view();
  // Inactive hides the island root; teardown closes island and
  // controller with the component view.
  assert.match(viewSrc, /bool const show = m_active && !m_tornDown;/);
  assert.match(viewSrc, /video-surface active=/);
  // Page error clears the element source.
  assert.match(src, /function fail\(code,http\)\{/);
  assert.match(src, /clearSource\(\);/);
});

test('JS Windows: platform, MP4 guards, flip 1080p, prefetch 720p fallback', () => {
  const bridge = read('src/adapters/YtDlpBridge.windows.js');
  assert.equal((bridge.match(/platform: 'windows'/g) || []).length, 3);
  assert.match(bridge, /video_stream/);
  assert.match(bridge, /video_file/);
  assert.match(bridge, /stream_url/);
  const metadata = read('src/adapters/streamMetadata.windows.js');
  assert.match(metadata, /assertWindowsVideoMp4/);
  assert.match(metadata, /STREAM_INCOMPATIBLE_FORMAT/);
  // Progressive MP4 or the in-flow DASH pair (ext mpd only with
  // manifest + both sides; behavioral fixture in player-js-fixes).
  assert.match(metadata, /dash \? 'mpd' : 'mp4'/);
  assert.match(metadata, /dashClipSides/);
  const logic = read('src/adapters/playerLogic.cjs');
  assert.match(logic, /assertWindowsVideoMp4/);
  assert.doesNotMatch(logic, /m3u8_native|http_dash_segments/);
  // Guard throw surfaces as a load error, not an unhandled rejection.
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.ok(adapter.indexOf('try {') <
            adapter.indexOf('const request = {...buildLoadRequest'));
  const playback = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js'),
    'utf8');
  assert.match(playback, /Platform\.OS === 'windows' \? '1080p' : '1440p'/);
  assert.match(playback, /prefetchedVideo\.quality === targetVideoQuality/);
  assert.match(playback, /videoStream = prefetchedStream;/);
  const prefetch = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/services/prefetchService.js'),
    'utf8');
  assert.match(prefetch,
    /quality: mediaType === 'video'[\s\S]*?mode !== 'video' \|\| Platform\.OS === 'windows'[\s\S]*?'720p' : null/);
});

test('page script: MP4 load, seek, first frame, errors, generation', () => {
  const src = web();
  const script = src.match(/<script>\r?\n(\(function\(\)[\s\S]*?)<\/script>/)[1];
  const posted = [];
  let messageHandler = null;
  const listeners = {};
  const video = {
    style: {}, readyState: 0, paused: true, ended: false,
    currentTime: 0, duration: NaN, volume: 1, muted: false,
    playbackRate: 1, videoWidth: 0, videoHeight: 0, error: null,
    src: '', playCalls: 0, loadCalls: 0,
    get currentSrc() { return this.src; },
    addEventListener(name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
    },
    dispatch(name) {
      (listeners[name] || []).forEach((fn) => fn());
    },
    pause() { this.paused = true; },
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    load() { this.loadCalls++; },
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    requestVideoFrameCallback(fn) { this.frameCallback = fn; },
  };
  const sandbox = {
    document: {getElementById: () => video},
    chrome: {webview: {
      postMessage: (json) => posted.push(JSON.parse(json)),
      addEventListener: (name, fn) => { messageHandler = fn; },
    }},
    console, setTimeout, clearTimeout,
  };
  vm.runInNewContext(script, sandbox);
  // Ready is stamped generation 0 and is not a loaded status.
  assert.deepEqual(posted[0], {type: 'ready', v: 1, generation: 0});

  messageHandler({data: {type: 'load', generation: 7,
    uri: 'https://rr1.googlevideo.com/videoplayback?expire=1',
    positionMs: 42000, shouldPlay: true,
    volume: 0.5, muted: false, rate: 1.25, resizeMode: 'cover'}});
  assert.equal(video.src,
    'https://rr1.googlevideo.com/videoplayback?expire=1');
  assert.equal(video.volume, 0.5);
  assert.equal(video.playbackRate, 1.25);
  assert.equal(video.style.objectFit, 'cover');
  assert.equal(posted.at(-1).type, 'stage');
  assert.equal(posted.at(-1).generation, 7);

  // Metadata seeks to the flip position; play waits for seeked.
  video.duration = 200; video.videoWidth = 1920; video.videoHeight = 1080;
  video.readyState = 1;
  video.dispatch('loadedmetadata');
  assert.equal(video.currentTime, 42);
  assert.equal(video.playCalls, 0);
  let status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.loaded, false);
  assert.equal(status.firstFrameReady, false);
  // loadeddata at the pre-seek position is not the flip frame.
  video.readyState = 2;
  video.dispatch('loadeddata');
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.firstFrameReady, false);
  video.dispatch('seeked');
  assert.equal(video.playCalls, 1);
  // After seeked, loadeddata alone still does not reveal while
  // rVFC exists; the presented frame does. Loaded is canplay.
  video.dispatch('loadeddata');
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.firstFrameReady, false);
  assert.equal(typeof video.frameCallback, 'function');
  video.frameCallback();
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.firstFrameReady, true);
  assert.equal(status.loaded, false);
  assert.equal(posted.filter((m) => m.type === 'stage' &&
    m.name === 'first-frame').at(-1).detail, 'rvfc');
  video.readyState = 3;
  video.dispatch('canplay');
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.loaded, true);
  assert.equal(status.durationMs, 200000);
  assert.equal(status.width, 1920);

  // Commands: seek/volume/muted/rate/pause/play, stale dropped.
  messageHandler({data: {type: 'seek', generation: 7, positionMs: 60000}});
  assert.equal(video.currentTime, 60);
  messageHandler({data: {type: 'volume', generation: 7, volume: 2}});
  assert.equal(video.volume, 1);
  messageHandler({data: {type: 'muted', generation: 7, muted: true}});
  assert.equal(video.muted, true);
  messageHandler({data: {type: 'rate', generation: 7, rate: 1.5}});
  assert.equal(video.playbackRate, 1.5);
  messageHandler({data: {type: 'pause', generation: 6}});
  assert.equal(video.paused, false);
  messageHandler({data: {type: 'pause', generation: 7}});
  assert.equal(video.paused, true);
  messageHandler({data: {type: 'play', generation: 7}});
  assert.equal(video.paused, false);
  video.ended = true;
  video.dispatch('ended');
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.ended, true);
  video.ended = false;

  // Decode error is specific and clears the source exactly once.
  video.error = {code: 4};
  video.dispatch('error');
  const error = posted.filter((m) => m.type === 'error').at(-1);
  assert.equal(error.code, 'WEBVIDEO_DECODE_ERROR');
  assert.equal(error.generation, 7);
  assert.equal(video.src, '');
  const errorCount = posted.filter((m) => m.type === 'error').length;
  video.dispatch('error');
  assert.equal(posted.filter((m) => m.type === 'error').length, errorCount);

  // Network error on the next generation; unload suppresses errors.
  messageHandler({data: {type: 'load', generation: 8,
    uri: 'https://lomatunes-media.local/clip.mp4',
    positionMs: 0, shouldPlay: false,
    volume: 1, muted: false, rate: 1, resizeMode: 'contain'}});
  assert.equal(video.src, 'https://lomatunes-media.local/clip.mp4');
  video.error = {code: 2};
  video.dispatch('error');
  assert.equal(posted.filter((m) => m.type === 'error').at(-1).code,
    'WEBVIDEO_NETWORK_ERROR');
  messageHandler({data: {type: 'load', generation: 9,
    uri: 'https://rr1.googlevideo.com/videoplayback',
    positionMs: 0, shouldPlay: true,
    volume: 1, muted: false, rate: 1, resizeMode: 'contain'}});
  messageHandler({data: {type: 'unload', generation: 10}});
  assert.equal(video.src, '');
  const errorsBefore = posted.filter((m) => m.type === 'error').length;
  video.error = {code: 2};
  video.dispatch('error');
  assert.equal(posted.filter((m) => m.type === 'error').length,
    errorsBefore);

  // Loadeddata fallback: without rVFC, data at the flip
  // position after the seek settles is the first-frame signal.
  delete video.requestVideoFrameCallback;
  video.error = null;
  messageHandler({data: {type: 'load', generation: 11,
    uri: 'https://rr1.googlevideo.com/videoplayback',
    positionMs: 0, shouldPlay: false,
    volume: 1, muted: false, rate: 1, resizeMode: 'contain'}});
  video.readyState = 1;
  video.dispatch('loadedmetadata');
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.firstFrameReady, false);
  video.readyState = 2;
  video.dispatch('loadeddata');
  status = posted.filter((m) => m.type === 'status').at(-1);
  assert.equal(status.firstFrameReady, true);
  assert.equal(posted.filter((m) => m.type === 'stage' &&
    m.name === 'first-frame').at(-1).detail, 'loadeddata');
});

test('loading clip shows cover/lyrics/loading, never grey surface', () => {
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
  assert.match(winView, /onReadyForDisplay/);
  assert.match(winView, /status\?\.firstFrameReady/);
  assert.match(winView, /hud: \{zIndex: 3\}/);
  // Reveal only on firstFrame/onReadyForDisplay, never on
  // loaded+playing; buffering brings the overlay back; the
  // per-generation reset is synchronous during render (no
  // useEffect commit with the previous clip's reveal state).
  assert.doesNotMatch(winView, /isLoaded && status\?\.isPlaying/);
  assert.match(winView, /createBufferingOverlayTracker/);
  assert.match(winView, /\(!firstFrameReady \|\| !surfaceVisible \|\| buffering\)/);
  assert.match(winView,
    /if \(seenGeneration !== videoSource\.loadGeneration\) \{\s*setSeenGeneration\(videoSource\.loadGeneration\);\s*setFirstFrameReady\(false\);\s*setSurfaceVisible\(false\);\s*setBuffering\(false\);/);
  assert.doesNotMatch(winView, /useEffect\(\(\) => \{ setFirstFrameReady\(false\); \}/);

  const androidView = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/player/PlayerVideoView.js'), 'utf8');
  assert.match(androidView, /PlayerVideoLoadingOverlay/);
  assert.match(androidView, /onReadyForDisplay/);
  assert.match(androidView, /status\?\.firstFrameReady/);
  assert.doesNotMatch(androidView, /if \(status\?\.isLoaded\) setFirstFrameReady/);
  assert.match(androidView, /createBufferingOverlayTracker/);
  assert.match(androidView, /\(!firstFrameReady \|\| buffering\)/);
  assert.match(androidView,
    /if \(seenGeneration !== videoSource\.loadGeneration\) \{\s*setSeenGeneration\(videoSource\.loadGeneration\);\s*setFirstFrameReady\(false\);\s*setBuffering\(false\);/);
  assert.doesNotMatch(androidView, /useEffect\(\(\) => \{ setFirstFrameReady\(false\); \}/);

  const player = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/Player.js'), 'utf8');
  assert.match(player, /autoLyrics=\{autoLyrics\}/);

  // First-frame signal end to end: page rVFC after seeked
  // (loadeddata fallback) -> native state -> status JSON ->
  // normalize -> adapter callback.
  const src = web();
  assert.match(src, /firstFrameReady:firstFrame/);
  assert.match(src, /stage\('first-frame'/);
  // Latched per generation, never overwritten by a seek dip.
  assert.match(src, /web_video::LatchLoaded\(/);
  assert.match(src, /Bool\(message, L"firstFrameReady", false\) &&\s+web_video::FirstFrameValid\(reportedWidth/);
  assert.match(engine(), /firstFrameReady/);
  const logic = read('src/adapters/playerLogic.cjs');
  assert.match(logic, /firstFrameReady: status\.firstFrameReady === true/);
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /onReadyForDisplay/);
  assert.match(adapter, /firstFrameNotifiedRef/);
  assert.match(adapter, /if \(!surfaceActive\) return null;/);
  // Synchronous per-source reset in the adapter too: no
  // commit with the previous clip's surfaceActive/notified.
  assert.match(adapter,
    /if \(seenSourceKey !== sourceKey\) \{\s*setSeenSourceKey\(sourceKey\);\s*setSurfaceActive\(true\);\s*firstFrameNotifiedRef\.current = false;/);
  assert.doesNotMatch(adapter,
    /useEffect\(\(\) => \{\s*setSurfaceActive\(true\);/);
});

test('audit fixes: bound proxy, ordering, honest state, F11/DPI', () => {
  const src = web();
  const eng = engine();
  const win = read('windows/LomaTunesWindows/LomaTunesWindows.cpp');
  const mod = read('native/LomaTunesPlayer/LomaTunesPlayerModule.h');
  // Proxy bound to the load's exact URI/generation, bounded I/O.
  assert.match(src, /m_proxyUri/);
  assert.match(src, /webvideo proxy unbound request rejected/);
  assert.match(src, /AwaitBound\(/);
  assert.match(src, /Validate206Slice\(/);
  assert.match(src, /HeadContentLength\(/);
  assert.match(src, /ClassifyRemoteSource\(/);
  assert.match(src, /SanitizeWebHeaders\(headers\)/);
  // Bound-URI compare is canonical (Chromium normalizes), and a
  // superseded engine/clip load unloads its ghost instead of
  // playing behind the newer operation.
  assert.match(src, /AbsoluteUri\(\)/);
  assert.match(eng, /supersededEngine[\s\S]{0,600}AudioEngineFacade::Instance\(\)\.Unload\(\)/);
  assert.match(eng, /supersededWeb[\s\S]{0,600}WebVideoEngine::Instance\(\)\.Unload\(\)/);
  // Terminal paths clear headers/local/proxy binding.
  assert.ok((src.match(/m_headers\.clear\(\)/g) || []).length >= 6);
  // Attach requeues, Detach notifies, stale core identity,
  // ProcessFailed recovery, clearSource error guard.
  assert.match(src, /m_pendingLoadJson = requeueJson/);
  // Settled clip re-Attach rebuilds from state (position/
  // playing), never replays the original flip JSON.
  assert.match(src, /if \(!m_loadSettled\)/);
  assert.match(src, /CreateBooleanValue\(m_state\.playing\)/);
  assert.match(src, /CreateNumberValue\(rebuiltPositionMs\)/);
  assert.match(src, /if \(wasActive\) Notify\(false\)/);
  assert.match(src, /isCurrentCore/);
  assert.match(src, /webvideo process recovery navigate/);
  assert.match(src, /clearing=true/);
  assert.match(src, /fullscreenkey/);
  // Superseding load cancels the parked clip; generation and
  // op sequence claimed at entry, shared load/unload.
  assert.match(src, /CancelPendingLoad\(\)/);
  assert.match(eng, /entryGeneration = \+\+m_generation/);
  assert.match(eng, /stale-op-sequence/);
  // Op counter lives on the PlayerEngine singleton (monotonic
  // across module re-Initialize), not per-module.
  assert.match(mod, /PlayerEngine::Instance\(\)\.NextOpSequence\(\)/);
  assert.doesNotMatch(mod, /m_opSequence/);
  assert.match(read('native/LomaTunesPlayer/PlayerEngine.h'),
    /std::atomic<uint64_t> m_opSequence/);
  // Unload: one claimed generation, teardown conditioned on
  // it, no unconditional second bump killing a newer load.
  assert.match(eng, /claimedGeneration = \+\+m_generation/);
  assert.match(eng, /unload_superseded/);
  assert.equal((eng.match(/\+\+m_generation/g) || []).length, 2,
    'only LoadAsync entry and Unload claim bump the generation');
  // LoadAsync branches revalidate entryGeneration before
  // mutation/native load, not only after the busy queue.
  assert.match(eng, /superseded-before-engine-load/);
  assert.match(eng, /superseded-before-web-load/);
  assert.match(eng, /superseded-before-attempt/);
  assert.match(eng, /superseded-audio-state/);
  // Page keydown forwards F11/Esc (WinUI WebView2 exposes no
  // controller AcceleratorKeyPressed), auto-repeat filtered
  // page-side; Esc typed exit-only, revalidated at drain.
  assert.match(src, /if\(e\.repeat\) return;/);
  assert.doesNotMatch(src, /AcceleratorKeyPressed/);
  assert.match(win, /std::deque<bool> g_pendingToggles/);
  assert.match(win, /HandleFullscreenKey\(wParam == VK_ESCAPE, 1\)/);
  assert.match(win, /HandleFullscreenKey\(escape, 2\)/);
  assert.match(win, /return HandleFullscreenKey\(escape, 3\);/);
  assert.match(win, /Exit-only, revalidated now/);
  // F11: counted toggles, separate restore queues, focus, DPI.
  assert.match(win, /DrainPendingToggles/);
  assert.match(win, /g_bounceRestoreQueued/);
  assert.match(win, /WM_DPICHANGED/);
  assert.match(win, /SetForegroundWindow/);
  assert.match(win, /SetFullscreenKeyCallback/);
});

test('re-review: double-unload teardown transfer, busy-held final, clip tail clamp', () => {
  const eng = engine();
  const unload = eng.slice(eng.indexOf('PlayerEngine::Unload'),
    eng.indexOf('PlayerEngine::SeekTo'));
  // Flags are not cleared at claim (that stranded the facade
  // as a ghost when a second unload superseded the first):
  // capture+clear happens atomically under the generation
  // check, and both engine unloads then run unconditionally.
  const claim = unload.slice(0, unload.indexOf('BusyGuard busyGuard'));
  assert.doesNotMatch(claim, /m_audioEngineActive = false/);
  assert.doesNotMatch(claim, /m_webVideoActive = false/);
  assert.match(unload,
    /wasAudioEngine = m_audioEngineActive;\s+wasWeb = m_webVideoActive;\s+m_audioEngineActive = false;\s+m_webVideoActive = false;/);
  assert.match(unload, /if \(wasAudioEngine\) AudioEngineFacade::Instance\(\)\.Unload\(\);/);
  assert.match(unload, /if \(wasWeb\) WebVideoEngine::Instance\(\)\.Unload\(\);/);
  assert.doesNotMatch(unload, /wasAudioEngine && !supersededUnload/);
  // Superseded return must not call StatusJson() under
  // m_mutex: StatusJson re-takes the non-recursive mutex
  // (WebActive/AudioEngineActive), so that deadlocked. The
  // bool is computed in the lock, the return is after it.
  assert.match(unload, /superseded = claimedGeneration != m_generation;/);
  assert.ok(unload.indexOf('superseded = claimedGeneration') <
            unload.indexOf('if (superseded) {') &&
            unload.indexOf('if (superseded) {') <
            unload.indexOf('unload_superseded reason=newer-operation'),
    'superseded bool computed in lock, logged/returned after scope');
  assert.doesNotMatch(unload,
    /lock_guard lock\(m_mutex\);\s+if \(claimedGeneration != m_generation\) \{[^}]*return StatusJson\(\)/);
  // Final player teardown holds the load-busy guard (newer
  // load only queues) and re-checks ownership after taking
  // it on the in-flight-load path: no check-then-act window.
  assert.match(unload, /compare_exchange_strong\(expectedBusy, true\)/);
  assert.ok(unload.indexOf('unload_superseded reason=newer-operation-player') <
            unload.indexOf('m_player.Pause()'),
    'ownership re-check under busy guard precedes destructive steps');
  assert.match(unload, /Holding the busy guard/);
  // Flip to clip unloads the audio facade BEFORE the state
  // block clears its flag (the old order was dead code).
  const video = eng.slice(eng.indexOf('if (mediaType == "video")'),
    eng.indexOf('WebVideoEngine::Instance().Load('));
  assert.ok(video.indexOf('AudioEngineFacade::Instance().Unload()') <
            video.indexOf('m_webVideoActive = true'),
    'audio facade unloaded before flag clear on clip flip');
  // Settled clip re-Attach clamps the rebuilt position out of
  // the ended zone so the fresh page cannot restart from 0.
  const src = web();
  assert.match(src, /rebuiltPositionMs = std::min\(\s+rebuiltPositionMs, m_state\.durationMs - 400\)/);
  assert.match(src, /m_state\.durationMs > 400/);
});

test('loaded latch: canplay -> application seek dip -> play stays loaded', async () => {
  // Davi 0.4.29 verdict: videoclip NO. Proven sequence: page
  // loaded = readyState>=3 instantaneously, native overwrote
  // state per status, the application seek after the load gate
  // dropped readyState to 2, loaded:false reached JS, which
  // threw PLAYER_LOAD_ERROR, ran the 720p ladder and returned
  // to audio. Run the real page script in a vm and feed every
  // status through the real adapter latch (playerLogic) and
  // the real load gate.
  const {createLoadedLatch} = require('../src/adapters/playerLogic.cjs');
  const gateSrc = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/utils/videoLoadGate.js'), 'utf8')
    .replace(/^export\s+/gm, '');
  const gateSandbox = {setTimeout, clearTimeout};
  vm.runInNewContext(
    `${gateSrc}\nthis.createVideoLoadGate = createVideoLoadGate;`,
    gateSandbox);
  const gate = gateSandbox.createVideoLoadGate(5000);
  let gateResolves = 0;
  gate.promise.then(() => { gateResolves += 1; });

  const script = web().match(
    /<script>\r?\n(\(function\(\)[\s\S]*?)<\/script>/)[1];
  const posted = [];
  let messageHandler = null;
  const listeners = {};
  const video = {
    style: {}, readyState: 0, paused: true, ended: false,
    currentTime: 0, duration: NaN, volume: 1, muted: false,
    playbackRate: 1, videoWidth: 1920, videoHeight: 1080,
    error: null, src: '', playCalls: 0,
    get currentSrc() { return this.src; },
    addEventListener(name, fn) {
      (listeners[name] = listeners[name] || []).push(fn);
    },
    dispatch(name) {
      (listeners[name] || []).forEach((fn) => fn());
    },
    pause() { this.paused = true; },
    play() {
      this.playCalls += 1; this.paused = false;
      return Promise.resolve();
    },
    load() {},
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    requestVideoFrameCallback(fn) { this.frameCallback = fn; },
  };
  vm.runInNewContext(script, {
    document: {getElementById: () => video},
    chrome: {webview: {
      postMessage: (json) => posted.push(JSON.parse(json)),
      addEventListener: (name, fn) => { messageHandler = fn; },
    }},
    console, setTimeout, clearTimeout,
  });

  const latch = createLoadedLatch();
  const nativeUnloadCalls = [];
  // Page status -> native WebStatusJson shape -> adapter latch,
  // exactly the fields the flip consumes.
  const feed = (pageStatus) => {
    const status = latch.apply({
      isLoaded: pageStatus.loaded,
      firstFrameReady: pageStatus.firstFrameReady,
      isPlaying: pageStatus.playing,
      isBuffering: pageStatus.buffering,
      isLoading: pageStatus.buffering && !pageStatus.loaded,
      positionMillis: pageStatus.positionMs,
      durationMillis: pageStatus.durationMs,
      generation: pageStatus.generation,
      mediaType: 'video',
      error: null, errorCode: null,
    });
    if (status.isLoaded) gate.noteLoaded(status, status.generation);
    if (status.firstFrameReady) {
      gate.noteFirstFrame(status, status.generation);
    }
    return status;
  };
  const lastPageStatus = () =>
    posted.filter((m) => m.type === 'status').at(-1);

  messageHandler({data: {type: 'load', generation: 7,
    uri: 'https://lomatunes-media.local/clip.mp4',
    positionMs: 42000, shouldPlay: false,
    volume: 1, muted: false, rate: 1, resizeMode: 'contain'}});
  video.duration = 200;
  video.readyState = 1;
  video.dispatch('loadedmetadata');
  assert.equal(video.currentTime, 42, 'initial seek to flip position');
  // Seek settles with current data while paused: the load
  // settles here (readyState 2), it does not park to timeout
  // waiting for a canplay a paused element may never fire.
  video.readyState = 2;
  video.dispatch('seeked');
  let page = lastPageStatus();
  assert.equal(page.loaded, true, 'paused seek-settled settle');
  assert.ok(posted.some((m) => m.type === 'stage'
    && m.name === 'seeked' && m.readyState === 2), 'seeked stage');
  let status = feed(page);
  assert.equal(status.isLoaded, true);
  // First frame at the flip position.
  video.frameCallback();
  page = lastPageStatus();
  assert.equal(page.firstFrameReady, true);
  status = feed(page);
  assert.equal(status.firstFrameReady, true);
  // canplay.
  video.readyState = 3;
  video.dispatch('canplay');
  page = lastPageStatus();
  assert.equal(page.loaded, true, 'canplay loaded');
  status = feed(page);
  assert.equal(status.isLoaded, true);

  // The application seek (setStatusAsync positionMillis) drops
  // readyState to 2; play then reports the dip honestly:
  // loaded:false, buffering:true from the page.
  messageHandler({data: {type: 'seek', generation: 7,
    positionMs: 60000}});
  video.readyState = 2;
  video.dispatch('seeked');
  messageHandler({data: {type: 'play', generation: 7}});
  video.dispatch('playing');
  page = lastPageStatus();
  assert.equal(page.loaded, false, 'page dip is honest');
  assert.equal(page.buffering, true);
  assert.ok(posted.some((m) => m.type === 'stage'
    && m.name === 'playing' && m.readyState === 2), 'playing stage');
  const applied = feed(page);
  assert.equal(applied.isLoaded, true, 'latch holds loaded');
  assert.equal(applied.isBuffering, true, 'dip is buffering');
  assert.equal(applied.firstFrameReady, true, 'frame latch holds');
  assert.equal(applied.isPlaying, true);
  // The shared-JS defense: isLoaded:false alone never throws;
  // only an error does. And a loadAsync snapshot in the dip
  // must not failCurrentLoad/unload the clip just started.
  assert.equal(applied.isLoaded === false
    && !!(applied.error || applied.errorCode), false, 'no throw');
  if (!applied.isLoaded) nativeUnloadCalls.push('unload');
  assert.deepEqual(nativeUnloadCalls, [], 'no native unload');
  await gate.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gateResolves, 1, 'gate resolves exactly once');

  // An error is terminal: unlatched, and the next generation
  // inherits nothing.
  const failed = latch.apply({isLoaded: false, generation: 7,
    mediaType: 'video', error: 'decode', errorCode: 'X'});
  assert.equal(failed.isLoaded, false);
  assert.equal(failed.errorCode, 'X');
  const nextGen = latch.apply({isLoaded: false, generation: 8,
    mediaType: 'video', error: null});
  assert.equal(nextGen.isLoaded, false, 'no latch across generations');
  assert.equal(nextGen.firstFrameReady, false);
  // Idle residue (generation 0) never latches or inherits.
  const idle = latch.apply({isLoaded: false, generation: 0,
    mediaType: 'audio', audioEngine: true, error: null});
  assert.equal(idle.isLoaded, false);
  assert.equal(idle.generation, 0);
});

test('loaded latch is monotonic: stale generation cannot reset it', () => {
  const {createLoadedLatch, normalizeStatus, statusError} =
    require('../src/adapters/playerLogic.cjs');
  const latch = createLoadedLatch();
  // Gen 8 proves loaded + first frame.
  let status = latch.apply({isLoaded: true, firstFrameReady: true,
    generation: 8, mediaType: 'video', error: null, errorCode: null});
  assert.equal(status.isLoaded, true);
  // A late gen-7 status (superseded load's command return or
  // event landing after the dispatch guard) must not rewind
  // the latch: not a plain dip, not a loaded one, not an error.
  for (const stale of [
    {isLoaded: false, generation: 7, mediaType: 'video', error: null},
    {isLoaded: true, firstFrameReady: false, generation: 7,
      mediaType: 'video', error: null},
    {isLoaded: false, generation: 7, mediaType: 'video',
      error: 'stale decode', errorCode: 'X'},
  ]) {
    latch.apply(stale);
  }
  // The gen-8 application-seek dip still reads loaded.
  status = latch.apply({isLoaded: false, isBuffering: true,
    generation: 8, mediaType: 'video', error: null, errorCode: null});
  assert.equal(status.isLoaded, true, 'gen8 dip stays loaded');
  assert.equal(status.firstFrameReady, true);
  assert.equal(status.isBuffering, true);

  // Idle AUDIO_ENGINE_NOT_LOADED (flipping to the clip unloads
  // the audio engine on purpose) never clears the latch,
  // whatever generation it is stamped with, and surfaces as a
  // clean not-loaded status with no error/code/diagnostic.
  for (const idleGen of [8, 9, 0]) {
    const idle = latch.apply({isLoaded: false, generation: idleGen,
      mediaType: 'audio', audioEngine: true,
      error: 'engine not loaded',
      errorCode: 'AUDIO_ENGINE_NOT_LOADED',
      diagnostic: {code: 'AUDIO_ENGINE_NOT_LOADED'}});
    assert.equal(idle.error, null, `idle gen ${idleGen} error stripped`);
    assert.equal(idle.errorCode, null);
    assert.equal(idle.diagnostic, null);
  }
  status = latch.apply({isLoaded: false, isBuffering: true,
    generation: 8, mediaType: 'video', error: null, errorCode: null});
  assert.equal(status.isLoaded, true, 'idle residue kept the latch');

  // errorCode without an error string is the same failure:
  // terminal for the latch, and normalize/statusError agree.
  const codeOnly = latch.apply({isLoaded: false, generation: 8,
    mediaType: 'video', error: null, errorCode: 'WEBVIDEO_ERROR'});
  assert.equal(codeOnly.isLoaded, false, 'code-only error unlatched');
  assert.equal(codeOnly.errorCode, 'WEBVIDEO_ERROR');
  assert.ok(codeOnly.error, 'message synthesized for code-only error');
  assert.equal(statusError(codeOnly).code, 'WEBVIDEO_ERROR');
  assert.equal(statusError({error: null,
    errorCode: 'WEBVIDEO_ERROR'}).code, 'WEBVIDEO_ERROR');
  assert.equal(normalizeStatus({isLoaded: false, generation: 8,
    errorCode: 'AUDIO_ENGINE_NOT_LOADED'}).error, null,
    'idle code-only stays clean');
  status = latch.apply({isLoaded: false, generation: 8,
    mediaType: 'video', error: null, errorCode: null});
  assert.equal(status.isLoaded, false, 'terminal error cleared latch');
});

test('native latch header compiles and holds per generation', (t) => {
  const compiler = ['g++', 'clang++', 'c++'].find((cmd) =>
    spawnSync(cmd, ['--version']).status === 0);
  if (!compiler) { t.skip('no host C++ compiler'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-latch-'));
  const harness = path.join(dir, 'latch_test.cpp');
  fs.writeFileSync(harness, `
#include "WebVideoStatusLatch.h"
#include <cassert>
#include <iostream>
using namespace lomatunes::web_video;
int main() {
  LoadedLatch state{};
  state = LatchLoaded(state, false, false);
  assert(!state.loaded && !state.firstFrameReady);
  state = LatchLoaded(state, true, false);   // canplay
  assert(state.loaded && !state.firstFrameReady);
  state = LatchLoaded(state, false, true);   // seek dip + frame
  assert(state.loaded && state.firstFrameReady);
  state = LatchLoaded(state, false, false);  // later dip
  assert(state.loaded && state.firstFrameReady);
  // Local serve log policy: first slice + failures only.
  assert(ShouldLogLocalSlice(true, 206));
  assert(!ShouldLogLocalSlice(false, 206));
  assert(!ShouldLogLocalSlice(false, 200));
  assert(ShouldLogLocalSlice(false, 404));
  assert(ShouldLogLocalSlice(false, 416));
  assert(ShouldLogLocalSlice(false, 502));
  assert(!ShouldLogLocalSlice(false, 405));
  // Remote proxy policy: first slice + failures; a successful
  // HEAD neither logs nor consumes (caller marks firstSlice
  // only on non-HEAD 200/206), a failed HEAD logs.
  assert(ShouldLogProxySlice(true, 206, false));
  assert(ShouldLogProxySlice(true, 200, false));
  assert(!ShouldLogProxySlice(false, 206, false));
  assert(!ShouldLogProxySlice(false, 200, false));
  assert(!ShouldLogProxySlice(true, 206, true));
  assert(!ShouldLogProxySlice(false, 200, true));
  assert(ShouldLogProxySlice(false, 403, false));
  assert(ShouldLogProxySlice(false, 410, true));
  assert(ShouldLogProxySlice(false, 416, false));
  assert(ShouldLogProxySlice(false, 502, false));
  assert(ShouldLogProxySlice(false, 405, false));
  std::cout << "latch-ok\\n";
}`);
  const exe = path.join(dir, 'latch_test');
  execFileSync(compiler, ['-std=c++17', '-I',
    path.join(root, 'native/LomaTunesPlayer'), harness, '-o', exe]);
  assert.match(execFileSync(exe, {encoding: 'utf8'}), /latch-ok/);
});

test('latch wiring: native, adapter, shared defense, idle residue', () => {
  const src = web();
  // Native status path latches instead of overwriting; the
  // wholesale resets still clear (Load state reset, Attach
  // requeue, error, unload).
  assert.match(src, /web_video::LatchLoaded\(/);
  assert.doesNotMatch(src,
    /m_state\.loaded = Bool\(message, L"loaded"/);
  const attach = src.slice(src.indexOf('void WebVideoEngine::Attach'),
    src.indexOf('bool WebVideoEngine::Detach'));
  assert.match(attach, /m_state\.loaded = false;\s+m_state\.firstFrameReady = false;/);
  // Detach stays terminal: it clears the current load instead
  // of preserving it for a re-Attach resurrection after JS was
  // already told to restore audio.
  const detach = src.slice(src.indexOf('bool WebVideoEngine::Detach'),
    src.indexOf('void WebVideoEngine::SetResizeMode'));
  assert.match(detach, /m_currentLoadJson\.clear\(\);/);
  assert.match(detach, /WEBVIDEO_SURFACE_TORN_DOWN/);
  // Evidence stages + slice log policy on both serve paths:
  // first slice per generation + failures; HEAD never consumes
  // the first-slice line on either path.
  assert.match(src, /stage\('seeked'/);
  assert.match(src, /stage\('playing'/);
  assert.match(src, /ShouldLogLocalSlice\(firstSlice, status\)/);
  assert.match(src, /lastLoggedLocalGeneration\.exchange\(generation\)/);
  assert.match(src, /ShouldLogProxySlice\(firstSlice, status, headRequest\)/);
  assert.match(src, /lastLoggedProxyGeneration\.exchange\(generation\)/);
  assert.match(src, /if \(!headRequest && \(status == 200 \|\| status == 206\)\)/);
  assert.match(src, /if \(method != L"HEAD" && \(status == 200 \|\| status == 206\)\)/);
  // seeked/playing stage lines capped to the first per load.
  assert.match(src, /m_loggedSeekedGeneration/);
  assert.match(src, /m_loggedPlayingGeneration/);
  assert.match(src, /if \(logStage\) player_log::Write\(line\);/);
  // Adapter: one latch shared by bridge and command returns,
  // and the session generation is checked before the latch
  // sees a status, so stale residue cannot pollute it on its
  // way to the dispatch guard.
  const adapter = read('src/adapters/expo-av.windows.js');
  assert.match(adapter, /const loadedLatch = createLoadedLatch\(\);/);
  assert.match(adapter, /function applyLatchedStatus\(raw\)/);
  assert.match(adapter,
    /if \(!generation \|\| generation !== session\.generation\) \{\s+return normalizeStatus\(raw\);/);
  assert.match(adapter, /return applyLatchedStatus\(await native\(\)\[method\]/);
  assert.match(adapter, /const status = applyLatchedStatus\(raw\);/);
  assert.doesNotMatch(adapter, /loadedLatch\.apply\(await/);
  assert.match(adapter, /if \(!generation \|\| !status\?\.generation\) return false;/);
  // Dead-handle signal for shared JS.
  assert.match(adapter, /stale: true,/);
  // Shared JS: applied isLoaded:false is the seek dip only
  // when it still belongs to this clip (handle identity,
  // stale flag, generation vs gate/handle, mediaType -- each
  // checked only when present, so Android is unaffected);
  // firstFrameReady is logged on gate-loaded and applied.
  const playback = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/player/usePlayerPlayback.js'),
    'utf8');
  assert.match(playback, /const deadOrStaleHandle = !applied/);
  assert.match(playback, /applied\?\.stale === true/);
  assert.match(playback, /appliedGeneration !== gateGeneration/);
  assert.match(playback, /appliedGeneration !== handleGeneration/);
  assert.match(playback, /applied\.mediaType !== 'video'/);
  assert.match(playback,
    /\(applied\?\.error \|\| applied\?\.errorCode\s+\|\| deadOrStaleHandle\)/);
  assert.match(playback, /Videoclipe carregado \(gate\)/);
  assert.match(playback,
    /firstFrameReady: loadedStatus\?\.firstFrameReady === true/);
  assert.match(playback,
    /firstFrameReady: applied\?\.firstFrameReady === true/);
  // Idle residue: generation 0, and volume/mute do not emit it.
  const eng = engine();
  const idle = eng.slice(
    eng.indexOf('std::string PlayerEngine::EngineNotLoadedJson()'),
    eng.indexOf('std::string PlayerEngine::EngineStatusJson'));
  assert.match(idle, /\\"generation\\":0/);
  assert.doesNotMatch(idle, /m_clientGeneration/);
  for (const fn of ['SetVolume', 'SetMuted']) {
    const body = eng.slice(
      eng.indexOf(`std::string PlayerEngine::${fn}`),
      eng.indexOf('std::string PlayerEngine::', eng.indexOf(
        `std::string PlayerEngine::${fn}`) + 10));
    assert.match(body, /if \(AudioEngineActive\(\)\) EmitStatus\(\);/, fn);
  }
});

test('PO token mint: 9s budget, named stages, live offscreen page', () => {
  // 0.4.82Testing: mint paid the full 35 s timer twice for one
  // clip with no stage in the log. Pin the mechanisms: short
  // budget, per-stage diagnosis, verified script injection,
  // navigation failure resolving immediately, fetch/VM timeouts
  // in the page, and a visible controller on an offscreen
  // NOACTIVATE window (hidden page = throttled timers/rAF).
  const src = read('native/LomaTunesPlayer/PoTokenEngine.cpp');
  assert.match(src, /kMintBudgetMs = 9000/);
  assert.doesNotMatch(src, /SetTimer\(hwnd, kTimeoutTimer, 35000/);
  for (const stage of ['surface-create', 'navigate', 'navigation',
    'inject-bundle', 'inject-mint', 'mint-send', 'challenge',
    'interpreter', 'botguard-create', 'snapshot', 'generateit',
    'minter-create', 'mint']) {
    assert.ok(src.includes(`"${stage}"`) || src.includes(`'${stage}'`),
      stage);
  }
  assert.match(src, /bg-ok/);
  assert.match(src, /mint-ok/);
  assert.match(src, /WebErrorStatus\(\)/);
  assert.match(src, /controller\.IsVisible\(true\)/);
  assert.doesNotMatch(src, /controller\.IsVisible\(false\)/);
  assert.match(src, /WS_EX_NOACTIVATE/);
  assert.match(src, /SW_SHOWNOACTIVATE/);
  // 0.4.85Testing: NavigationCompleted never fired within 9 s
  // on the full homepage (stage=navigate). Scripts register for
  // document-created before Navigate; late navigation failure
  // after mint-ready is ignored, not a teardown.
  assert.match(src, /AddScriptToExecuteOnDocumentCreatedAsync/);
  assert.ok(src.indexOf('AddScriptToExecuteOnDocumentCreatedAsync') <
    src.indexOf('core.Navigate'));
  assert.match(src, /navigation late-failure ignored/);
  assert.match(src, /if \(!pageReady\) InjectScripts/);
  assert.match(src, /fetchWithTimeout/);
  assert.match(src, /AbortController/);
  assert.match(src, /elapsedMs/);
  assert.match(src, /errorCode/);
  // Logged-in refusal and per-profile folder isolation stand.
  assert.match(src, /PO_TOKEN_ACCOUNT_ROUTE/);
  assert.match(src, /po-token/);
  // JS side: failed mint cached per profile, stage logged.
  const media = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/services/mediaService.js'),
    'utf8');
  assert.match(media, /PO_TOKEN_MINT_FAILURE_COOLDOWN_MS/);
  assert.match(media, /poTokenMintFailures\.get\(profileId\)/);
  assert.match(media, /cachedFailure: true/);
  assert.match(media, /stage: minted\?\.stage/);
});

test('grey screen after first frame: layer order and reveal repaint', () => {
  // Davi 2026-12-29 23:27: clip loaded 1080p, firstFrameReady,
  // no 502 -- grey screen, no image. Surface above backdrop,
  // below loading overlay, HUD on top; reveal forces repaint.
  const view = fs.readFileSync(path.join(root,
    'src/adapters/PlayerVideoView.windows.js'), 'utf8');
  const overlay = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/screens/player/' +
    'PlayerVideoLoadingOverlay.js'), 'utf8');
  const surfaceZ = Number(view.match(/surface: \{[^}]*zIndex: (\d+)/)[1]);
  const overlayZ = Number(overlay.match(/root: \{[^}]*zIndex: (\d+)/)[1]);
  const hudZ = Number(view.match(/hud: \{zIndex: (\d+)/)[1]);
  assert.ok(surfaceZ < overlayZ && overlayZ < hudZ,
    `surface ${surfaceZ} < overlay ${overlayZ} < hud ${hudZ}`);
  const native = fs.readFileSync(path.join(root,
    'native/LomaTunesPlayer/LomaTunesVideoView.cpp'), 'utf8');
  assert.match(native, /video-surface revealed size=/);
  // Ack only with real size; every reveal apply logs ack=.
  assert.match(native, /elementWidth > 0 && elementHeight > 0/);
  assert.match(native, /ack=" \+ \(sized \? "1" : "0"\)/);
  assert.doesNotMatch(native, /Opacity\(opacity\)/);
  assert.match(native, /order=surface<overlay<hud repaint=1/);
  assert.match(native, /InvalidateArrange/);
  const engine = fs.readFileSync(path.join(root,
    'native/LomaTunesPlayer/WebVideoEngine.cpp'), 'utf8');
  assert.match(engine, /translateZ\(0\)/);
});

test('diagnostics header names version, variant and platform', () => {
  // Davi 2026-12-30: a log pasted into an issue (like #6) must
  // say which app version produced it, in the first lines.
  const svc = fs.readFileSync(path.join(root,
    '../LomaTunes-app-for-Android/src/services/diagnosticsService.js'),
  'utf8');
  assert.match(svc, /export function setDiagnosticsAppInfo/);
  assert.match(svc, /`Versão: \$\{info\.version/);
  const headerAt = svc.indexOf("'LomaTunes — Diagnóstico e Logs'");
  const versionAt = svc.indexOf('Versão:', headerAt);
  const generatedAt = svc.indexOf('Gerado em', headerAt);
  assert.ok(headerAt < versionAt && versionAt < generatedAt,
    'version line sits in the initial header lines');
  const app = fs.readFileSync(path.join(root, 'src/App.js'), 'utf8');
  assert.match(app, /setDiagnosticsAppInfo\(\{/);
  assert.match(app, /appIdentity\?\.versionDisplay/);
  assert.match(app, /variant: appIdentity\?\.testing \? 'Testing' : 'principal'/);
  assert.match(app, /platform: 'Windows'/);
});

test('surface ack needs island paint evidence, overlay waits for it', () => {
  const native = view();
  assert.match(native, /islandWidth > 0 && islandHeight > 0/);
  assert.match(native, /hasXamlRoot/);
  assert.match(native, /video-surface revealed size=/);
  const winView = read('src/adapters/PlayerVideoView.windows.js');
  assert.match(winView, /!surfaceVisible/);
  assert.match(winView, /status\?\.surfaceVisible/);
});
