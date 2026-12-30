// Native videoclip policy + wiring contracts (audit items
// 7-9, 15-72, 124-128 native parts, 136, 144-147 native side).
// Pure decisions compile and run here; WinRT wiring is pinned by
// contract because no MSVC/Windows exists in this environment --
// a real build + Davi's PC still owe pixel/input proof.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawnSync} = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const web = () => read('native/LomaTunesPlayer/WebVideoEngine.cpp');
const view = () => read('native/LomaTunesPlayer/LomaTunesVideoView.cpp');
const win = () => read('windows/LomaTunesWindows/LomaTunesWindows.cpp');

test('pure policy header compiles: queue, watchdog, sniff, dedupe', (t) => {
  const compiler = ['g++', 'clang++', 'c++'].find(
    (cmd) => spawnSync(cmd, ['--version']).status === 0);
  if (!compiler) { t.skip('no host C++ compiler'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loma-policy-'));
  const harness = path.join(dir, 'policy_test.cpp');
  fs.writeFileSync(harness, `
#include "WebVideoPolicy.h"
#include <cassert>
#include <cmath>
#include <iostream>
using namespace lomatunes::web_video;
int main() {
  assert(NormalizeResizeMode("cover") == "cover");
  assert(NormalizeResizeMode("bogus") == "contain");
  assert(FormatJsonNumber(0.5, 1) == "0.5");
  assert(FormatJsonNumber(std::nan(""), 1) == "1");
  assert(FormatJsonNumber(1.0/0.0, 0) == "0");
  assert(JsonEscapeUtf8("a\\"b") == "a\\\\\\"b");
  assert(JsonEscapeUtf8(std::string("x\\xffy")) == "x\\\\ufffdy");
  // Invalid sequences are rejected, never passed through:
  // overlong, UTF-8-encoded surrogate, past U+10FFFF, truncated.
  assert(JsonEscapeUtf8(std::string("\\xc0\\xaf")) ==
         "\\\\ufffd\\\\ufffd");
  assert(JsonEscapeUtf8(std::string("\\xe0\\x80\\xaf")) ==
         "\\\\ufffd\\\\ufffd\\\\ufffd");
  assert(JsonEscapeUtf8(std::string("\\xed\\xa0\\x80")) ==
         "\\\\ufffd\\\\ufffd\\\\ufffd");
  assert(JsonEscapeUtf8(std::string("\\xf4\\x90\\x80\\x80")) ==
         "\\\\ufffd\\\\ufffd\\\\ufffd\\\\ufffd");
  assert(JsonEscapeUtf8(std::string("\\xf0\\x80\\x80\\xaf")) ==
         "\\\\ufffd\\\\ufffd\\\\ufffd\\\\ufffd");
  assert(JsonEscapeUtf8(std::string("ok\\xe2\\x82")) ==
         "ok\\\\ufffd\\\\ufffd");
  // Valid 2/3/4-byte sequences pass through unchanged.
  assert(JsonEscapeUtf8(std::string("\\xc3\\xa9\\xe2\\x82\\xac"
                                    "\\xf0\\x9f\\x98\\x80")) ==
         std::string("\\xc3\\xa9\\xe2\\x82\\xac\\xf0\\x9f\\x98\\x80"));
  assert(FirstFrameValid(1280, 720, 2));
  assert(!FirstFrameValid(0, 720, 4));
  assert(!FirstFrameValid(1280, 720, 1));

  CommandQueue q;
  q.Push({CommandKind::kPause, 7, "pause"});
  q.Push({CommandKind::kSeek, 7, "seek1"});
  q.Push({CommandKind::kSeek, 7, "seek2"});
  q.Push({CommandKind::kVolume, 7, "v1"});
  q.Push({CommandKind::kVolume, 7, "v2"});
  q.Push({CommandKind::kPlay, 7, "play"});
  auto drained = q.DrainForGeneration(7);
  assert(drained.size() == 3);
  assert(drained[0].json == "seek2");
  assert(drained[1].json == "v2");
  assert(drained[2].json == "play");
  q.Push({CommandKind::kPlay, 8, "play8"});
  q.Push({CommandKind::kUnload, 9, "unload9"});
  drained = q.DrainForGeneration(9);
  assert(drained.size() == 1 && drained[0].json == "unload9");
  q.Push({CommandKind::kPause, 3, "stale"});
  assert(q.DrainForGeneration(9).empty());

  WatchdogInput in;
  in.nowMs = 20000; in.attachMs = 1000;
  assert(EvaluateWatchdog(in) == WatchdogAction::kRetryHandshake);
  in.handshakeRetryUsed = true;
  assert(EvaluateWatchdog(in) == WatchdogAction::kFailHandshake);
  in = WatchdogInput{};
  in.active = true; in.pageReady = true; in.nowMs = 20000;
  in.seekStartedMs = 1000;
  assert(EvaluateWatchdog(in) == WatchdogAction::kFailSeekTimeout);
  in.seekStartedMs = 0; in.loaded = true; in.loadedMs = 1000;
  assert(EvaluateWatchdog(in) ==
         WatchdogAction::kFailFirstFrameTimeout);
  in.firstFrameReady = true; in.playingIntent = true;
  in.buffering = true; in.lastProgressMs = 1000;
  assert(EvaluateWatchdog(in) == WatchdogAction::kFailStalled);
  in.buffering = false;
  assert(EvaluateWatchdog(in) == WatchdogAction::kNone);

  assert(RecoveryAllowed(0, false));
  assert(!RecoveryAllowed(0, true));
  assert(!RecoveryAllowed(3, false));
  assert(ProxySliceCap(0, false) == 1024ull*1024);
  assert(ProxySliceCap(100, false) == 4ull*1024*1024);
  assert(AcceptableMediaContentType("video/mp4; codecs=avc1"));
  assert(AcceptableMediaContentType("application/octet-stream"));
  assert(!AcceptableMediaContentType("text/html; charset=utf-8"));
  // DASH sides (Davi 0.4.85Testing log): googlevideo serves the
  // audio side as audio/mp4; the video-only allowlist turned
  // every audio segment into a proxy 502.
  assert(AcceptableMediaContentType("video/mp4", "dash-video"));
  assert(AcceptableMediaContentType("audio/mp4", "dash-audio"));
  assert(AcceptableMediaContentType("audio/mp4; codecs=mp4a.40.2", "dash-audio"));
  assert(AcceptableMediaContentType("audio/aac", "dash-audio"));
  assert(AcceptableMediaContentType("application/octet-stream", "dash-audio"));
  assert(!AcceptableMediaContentType("audio/mp4", "dash-video"));
  assert(!AcceptableMediaContentType("video/mp4", "dash-audio"));
  assert(!AcceptableMediaContentType("audio/webm", "dash-audio"));
  assert(!AcceptableMediaContentType("video/webm", "dash-video"));
  assert(!AcceptableMediaContentType("text/html", "dash-audio"));
  assert(!AcceptableMediaContentType("application/json", "dash-video"));
  assert(NormalizedContentType("Audio/MP4; codecs=x") == "audio/mp4");
  const uint8_t mp4[] = {0,0,0,24,'f','t','y','p','i','s','o','m'};
  const uint8_t html[] = {'<','h','t','m','l','>',' ',' ',' ',' ',' ',' '};
  assert(LooksLikeMp4Start(mp4, sizeof(mp4)));
  assert(!LooksLikeMp4Start(html, sizeof(html)));
  assert(VersionAtLeast("128.0.2739.42", 110, 0));
  assert(!VersionAtLeast("109.0.1.1", 110, 0));
  assert(!VersionAtLeast("beta", 110, 0));
  assert(ShouldRotateLog(2ull*1024*1024));
  assert(SanitizeLogLine("a\\nb") == "a b");

  FullscreenKeyDedupe dedupe;
  assert(dedupe.Accept(false, 2, 1000));   // hook reports press
  assert(!dedupe.Accept(false, 1, 1050));  // subclass duplicate
  assert(dedupe.Accept(false, 2, 1100));   // fast real 2nd press
  assert(!dedupe.Accept(false, 3, 1150));  // page duplicate of it
  assert(dedupe.Accept(true, 1, 1160));    // different key
  // Key-up turns the mark into a tombstone: a late duplicate
  // report of the first press from another source, arriving
  // after the key-up but inside the window, is still deduped
  // (clearing the mark toggled twice for one tap), while a
  // same-source fast second tap queues at once.
  FullscreenKeyDedupe tap;
  assert(tap.Accept(false, 2, 2000));   // hook: first F11
  assert(!tap.Accept(false, 1, 2020));  // subclass duplicate
  tap.Release(false);                   // key came up
  assert(!tap.Accept(false, 1, 2080));  // late subclass duplicate
  assert(tap.Accept(false, 2, 2090));   // hook: fast second tap
  tap.Release(true);                    // Esc release is inert
  assert(!tap.Accept(false, 3, 2100));  // page duplicate of 2nd
  tap.Release(false);                   // second tap came up
  assert(!tap.Accept(false, 3, 2120));  // late page duplicate
  // The tombstone expires with the window, measured from the
  // accepted press: another source queues again at 150 ms.
  FullscreenKeyDedupe late;
  assert(late.Accept(false, 2, 3000));
  late.Release(false);
  assert(!late.Accept(false, 1, 3149));
  assert(late.Accept(false, 1, 3150));
  std::cout << "policy-ok\\n";
}`);
  const exe = path.join(dir, 'policy_test');
  execFileSync(compiler, ['-std=c++17', '-I',
    path.join(root, 'native/LomaTunesPlayer'), harness, '-o', exe]);
  assert.match(execFileSync(exe, {encoding: 'utf8'}), /policy-ok/);
});

test('surface: initial metrics, gate, SizeChanged, disconnect', () => {
  const src = view();
  assert.match(src, /ApplyLayoutMetrics\(view\.LayoutMetrics\(\), "initial"\)/);
  assert.match(src, /view\.Mounted\(/);
  assert.match(src, /m_elementSizeChanged = m_element\.SizeChanged\(/);
  assert.match(src, /MaybeCreateCore\("mounted"\)/);
  assert.match(src, /core gate fallback create/);
  // Missed Mounted: loaded/sized evidence opens the fallback,
  // and the fallback re-arms bounded instead of being consumed.
  assert.match(src, /mounted missed; loaded\/sized/);
  assert.match(src, /m_coreGateFallbackAttempts < 3/);
  assert.match(src, /MaybeCreateCore\("fallback-retry"\)/);
  // User-data contention surfaces at ensure-core too: it takes
  // the per-process-folder retry, and an existing core after a
  // failed EnsureCore is attached instead of retried blind.
  assert.match(src, /std::string\(stage\) == "ensure-core"\)\) \{\s*\/\/ Per-process folder retry/);
  assert.match(src, /ensure-core failed but core exists/);
  assert.match(src, /AttachCreatedCore\(\);/);
  assert.match(src, /ChildSiteLink\(\)/);
  assert.match(src, /link\.Close\(\)/);
  assert.match(src, /TeardownOnUi/);
  assert.match(src, /GetAvailableBrowserVersionString/);
  assert.match(src, /WEBVIEW2_RUNTIME_TOO_OLD/);
  assert.match(src, /WEBVIEW2_PROFILE_FOLDER_FAILED/);
  assert.match(src, /IsTabStop\(false\)/);
  assert.doesNotMatch(src, /\[MAX_PATH\]/);
});

test('engine: queue, watchdog, ack reveal, generation guards', () => {
  const src = web();
  assert.match(src, /m_commandQueue\.Push/);
  assert.match(src, /FlushCommandQueue\(\)/);
  assert.match(src, /EvaluateWatchdog/);
  assert.match(src, /WEBVIDEO_FIRST_FRAME_TIMEOUT/);
  assert.match(src, /WEBVIDEO_STALLED/);
  assert.match(src, /WEBVIDEO_SURFACE_NOT_MOUNTED/);
  assert.match(src, /m_surfaceVisibleAcked/);
  assert.match(src, /FailForGeneration/);
  assert.match(src, /FirstFrameValid\(reportedWidth/);
  assert.match(src, /msg\.generation<generation/); // page stale unload
  assert.match(src, /gen<generation/); // page stale load
  assert.match(src, /seek-timeout/);
  assert.match(src, /AllowAutoRedirect\(false\)/);
  assert.match(src, /proxy redirect rejected/);
  assert.match(src, /content-type rejected kind=/);
  assert.match(src, /webvideo proxy failed kind=/);
  assert.match(src, /AcceptableMediaContentType\(upstreamContentType, kind\)/);
  assert.match(src, /body sniff rejected/);
  assert.match(src, /Cache-Control: no-store/);
  assert.match(src, /MoveFileExW\(temp\.c_str\(\), target\.c_str\(\)/);
  assert.match(src, /IsBuiltInErrorPageEnabled\(false\)/);
  assert.match(src, /AreDefaultScriptDialogsEnabled\(false\)/);
  assert.match(src, /BrowserProcessExited/);
  assert.match(src, /WEBVIEW2_BROWSER_PROCESS_EXITED/);
  // Detach clears configured/filter bookkeeping for its core.
  const detach = src.slice(src.indexOf('bool WebVideoEngine::Detach'),
    src.indexOf('bool WebVideoEngine::IsSurfaceCurrent'));
  assert.match(detach, /SameCore\(m_configuredCore, core\)/);
  assert.match(detach, /m_configuredCoreValid = false;/);
  assert.match(detach, /SameCore\(m_filterCore, core\)/);
  assert.match(detach, /m_resourceFilterCount = 0;/);
  // Watchdog clocks reset on suspend/resume and on requeue.
  assert.match(src, /Watchdog stage clocks freeze across suspension/);
  assert.match(src, /stale seek clock failed the/);
  // Load during ProcessFailed recovery queues; the failure
  // settles only its own generation.
  assert.match(src, /recoveryQueueing/);
  assert.match(src, /m_recoveryInProgress && m_expectingPageReady && m_core/);
  assert.match(src, /FailForGeneration\(\s*failedGeneration,/);
  // PostCommand flushes queued older commands first (never
  // ahead of a load/unload) and the watchdog drains requeues.
  assert.match(src, /Queued older commands go first/);
  assert.match(src, /CommandKind::kLoad/);
  assert.match(src, /Command-queue piggyback/);
  assert.match(src, /m_flushingCommandQueue/);
  // Page: honest first-frame fallback + own NotAllowed budget.
  assert.match(src, /loadeddata-fallback/);
  assert.match(src, /frameWatchToken\+\+/);
  assert.match(src, /notAllowedAttempts<3/);
  assert.doesNotMatch(src, /NotAllowedError'&&attempt<3/);
  assert.doesNotMatch(src, /std::to_string\(volume\)/);
  assert.doesNotMatch(src, /std::thread\(\[operation/);
});

test('window: dedupe source, erase scope, subclass id, identity', () => {
  const src = win();
  assert.match(src, /HandleFullscreenKey\(escape, 3\)/);
  assert.match(src, /HandleFullscreenKey\(wParam == VK_ESCAPE, 1\)/);
  assert.match(src, /HandleFullscreenKey\(escape, 2\)/);
  // Key-up releases the dedupe into a tombstone on every path
  // (subclass, hook, clip page): same-source fast second tap
  // queues, other-source late duplicate still deduped (above).
  assert.match(src, /WM_KEYUP/);
  assert.match(src, /WM_SYSKEYUP/);
  assert.match(src, /ReleaseFullscreenKey\(wParam == VK_ESCAPE\)/);
  assert.match(src, /ReleaseFullscreenKey\(msg->wParam == VK_ESCAPE\)/);
  assert.match(src, /SetFullscreenKeyReleaseCallback/);
  assert.match(web(), /fullscreenkeyup/);
  assert.match(src, /WM_ERASEBKGND && hwnd == g_mainHwnd/);
  assert.match(src, /kLomaSubclassId = 0x4C4F4D41/);
  assert.match(src, /g_fullscreenDesired/);
  assert.match(src, /SIZE_MINIMIZED/);
  assert.match(src, /WM_DISPLAYCHANGE/);
  assert.match(src, /ReportMouseActivity/);
  assert.doesNotMatch(src, /0\.1\.0Testing/);
  const identity = read('native/LomaTunesPlayer/AppIdentity.h');
  assert.match(identity, /LomaTunesTesting\.exe/);
  assert.doesNotMatch(identity, /find\(L"Testing"\)/);
});

test('codegen contract: spec props/events match generated headers', () => {
  const spec = read('src/specs/LomaTunesVideoViewNativeComponent.ts');
  const generated = read(
    'windows/LomaTunesWindows/codegen/react/components/' +
    'LomaTunesWindowsSpec/LomaTunesVideoView.g.h');
  for (const prop of ['resizeMode', 'active']) {
    assert.match(spec, new RegExp(prop));
    assert.match(generated, new RegExp(`REACT_FIELD\\(${prop}\\)`));
  }
  const moduleSpec = read('src/specs/NativeLomaTunesPlayer.ts');
  const moduleHeader = read(
    'windows/LomaTunesWindows/codegen/NativeLomaTunesPlayerSpec.g.h');
  for (const event of ['onPlaybackStatus', 'onMediaButton', 'onTransition']) {
    assert.match(moduleSpec, new RegExp(event));
    assert.match(moduleHeader, new RegExp(event));
  }
});

test('module callbacks capture a lifetime guard, not raw this', () => {
  const src = read('native/LomaTunesPlayer/LomaTunesPlayerModule.h');
  assert.match(src, /CallbackLifetime/);
  assert.doesNotMatch(src, /\[this, jsDispatcher/);
});
