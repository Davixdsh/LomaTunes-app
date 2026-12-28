#include "pch.h"
#include "AppIdentity.h"
#include "WebVideoEngine.h"
#include "HttpRangeProbe.h"
#include "PlayerLog.h"
#include "WebVideoStatusLatch.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.System.Threading.h>
#include <winrt/Windows.Web.Http.h>
#include <winrt/Windows.Web.Http.Headers.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <coroutine>
#include <cstdio>
#include <cwctype>
#include <memory>
#include <atomic>
#include <optional>
#include <thread>

using namespace winrt::Windows::Data::Json;
namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

namespace lomatunes {
namespace {

// winrt::resume_foreground only accepts Windows.System's
// DispatcherQueue; the UI queue here is WinUI's
// Microsoft.UI.Dispatching one, so hop back through TryEnqueue.
struct ResumeOnDispatcher {
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher;
  bool await_ready() const noexcept { return !dispatcher; }
  void await_suspend(std::coroutine_handle<> handle) const {
    if (!dispatcher.TryEnqueue([handle] { handle.resume(); })) {
      handle.resume();
    }
  }
  void await_resume() const noexcept {}
};

// Local clip page: one <video> with a single MP4 source, our
// commands in, status out via chrome.webview messages. No
// controls of its own (the approved RN HUD stays on top), no
// navigation, object-fit mirrors ResizeMode. MP4 only: the
// extraction returns a progressive H.264/AAC MP4 for Windows
// (muxed, or remuxed locally), so there is no manifest, no MSE
// and no player library in the page at all.
//
// Contracts the native side relies on:
// - every message carries the load generation; commands for a
//   stale generation are dropped here and again natively;
// - loaded means canplay (readyState >= 3), or current data
//   (readyState >= 2) at the settled flip position while paused
//   (a paused clip may never reach canplay, and parking the load
//   to timeout over a frame it already holds helps no one);
//   never page-ready or loadedmetadata. It is latched per load
//   generation natively and in the JS adapter: the application
//   seek after the load gate drops readyState to 2, and that
//   buffering dip must never read as un-loaded (Davi 0.4.29: it
//   did, JS rejected the clip it had just loaded, every flip).
//   firstFrameReady means a frame presented at
//   the flip position: requestVideoFrameCallback armed only
//   after the initial seek settles (seeked, or the no-seek
//   decision at loadedmetadata), with loadeddata as the
//   fallback when rVFC is unavailable or never fires because
//   the surface is still invisible. Never metadata, loadeddata
//   at the pre-seek position, or playing alone: audio can play
//   over a grey, frameless surface;
// - error codes distinguish decode (element codes 3/4) from
//   network (code 2 / aborted source); an expired signed URL is
//   refined natively from the proxy's recorded HTTP status.
const char* kPageHtml = R"PAGE(<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<script>
window.__lomaPost=function(o){try{chrome.webview.postMessage(JSON.stringify(o));}catch(e){}};
window.addEventListener('error',function(e){
  window.__lomaPost({type:'pageerror',generation:0,code:'WEBVIDEO_PAGE_ERROR',
    name:(e&&e.error&&e.error.name)||'Error'});});
window.addEventListener('keydown',function(e){
  if(e.repeat) return;
  if(e.key==='F11'||e.key==='Escape'){ e.preventDefault();
    window.__lomaPost({type:'fullscreenkey',generation:0,
      escape:e.key==='Escape'}); }});
window.addEventListener('unhandledrejection',function(e){
  window.__lomaPost({type:'pageerror',generation:0,code:'WEBVIDEO_PAGE_ERROR',
    name:(e&&e.reason&&e.reason.name)||'Rejection'});});
</script>
<style>
  html,body{margin:0;padding:0;background:#000;width:100%;height:100%;overflow:hidden}
  video{width:100%;height:100%;display:block;background:#000}
</style>
</head>
<body>
<video id="v" playsinline preload="auto"></video>
<script>
(function(){
  var v=document.getElementById('v');
  var generation=0,lastPost=0,waitingLogged=0,firstFrame=false;
  var failed=false,unloading=false,shouldPlay=false,pendingSeek=-1;
  var clearing=false;
  var seekSettled=false;
  function post(obj){ obj.generation=generation;
    try{ chrome.webview.postMessage(JSON.stringify(obj)); }catch(e){} }
  function clampVolume(x){ x=Number(x); if(!isFinite(x)) return 1;
    return Math.min(1,Math.max(0,x)); }
  function clampRate(x){ x=Number(x); if(!isFinite(x)||x<=0) return 1;
    return Math.min(4,Math.max(0.25,x)); }
  function state(extra){
    var o={type:'status',
      loaded:v.readyState>=3||(seekSettled&&v.readyState>=2&&v.paused),
      firstFrameReady:firstFrame,
      playing:!v.paused&&!v.ended,
      buffering:v.readyState<3&&!v.paused&&!v.ended,ended:v.ended,
      positionMs:Math.round((v.currentTime||0)*1000),
      durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0,
      volume:v.volume,muted:v.muted,rate:v.playbackRate,
      width:v.videoWidth||0,height:v.videoHeight||0};
    if(extra) for(var k in extra) o[k]=extra[k];
    post(o);
  }
  function stage(name,extra){ var o={type:'stage',name:name};
    if(extra) for(var k in extra) o[k]=extra[k]; post(o); }
  function clearSource(){
    // v.load() with no src fires an element error (code 4):
    // without the guard that error landed in fail() and killed
    // the load that had just cleared the previous source.
    clearing=true;
    try{ v.pause(); v.removeAttribute('src'); v.load(); }
    finally{ clearing=false; }
  }
  function fail(code,http){
    if(failed||unloading) return;
    failed=true; shouldPlay=false; pendingSeek=-1;
    clearMediaSession();
    clearSource();
    post({type:'error',code:code,httpStatus:http||0});
  }
  function markFirstFrame(source){
    // Only a frame at the flip position counts: before the
    // initial seek settles, loadeddata/rVFC describe the
    // pre-seek position and revealing then paints the wrong
    // (or an empty grey) frame.
    if(firstFrame||failed||unloading||!seekSettled) return;
    firstFrame=true;
    stage('first-frame',{detail:source||'rvfc',readyState:v.readyState});
    state();
  }
  function watchFrame(gen){
    if(firstFrame||failed||unloading||gen!==generation) return;
    if(v.requestVideoFrameCallback){
      v.requestVideoFrameCallback(function(){
        if(gen===generation) markFirstFrame('rvfc');
      });
    }else if(v.readyState>=2){
      // No rVFC: loadeddata-level data at the seek position is
      // the fallback signal.
      markFirstFrame('loadeddata');
      return;
    }
    // The native surface stays invisible until firstFrameReady,
    // and a hidden WebView2 may never present a frame to rVFC.
    // Bounded loadeddata fallback: data for the seek position
    // (readyState>=2) after a grace period for rVFC still
    // reveals a real frame, never the empty surface.
    setTimeout(function(){
      if(gen===generation&&seekSettled&&v.readyState>=2)
        markFirstFrame('loadeddata');
    },750);
  }
  function settleSeek(){
    pendingSeek=-1;
    seekSettled=true;
    watchFrame(generation);
    tryPlay();
  }
  function tryPlay(){
    if(!shouldPlay||v.ended||failed||unloading) return;
    var p=v.play();
    if(p) p.catch(function(e){
      stage('play-rejected',{detail:(e&&e.name)||'Error'});
      // Paused again with current data: post the settle status
      // instead of leaving the load parked for a canplay that
      // a paused element may never fire.
      state();
    });
  }
  function applyResizeMode(mode){
    v.style.objectFit=mode==='cover'?'cover':
      mode==='stretch'?'fill':'contain';
  }
  // The clip page owns a Chromium media session; without
  // metadata the Windows flyout shows that session with no
  // artist credit instead of the app's SMTC line. The lines
  // arrive already normalized by the native SMTC boundary
  // (exact '\u00b7 on LomaTunes' artist marking, album credit,
  // title fallback), so the page sets them verbatim -- no
  // second, divergent formatting rule in JS. Every terminal
  // path (fail/ended/stop/unload) clears the session so a
  // stale clip line never outlives the clip in the flyout.
  function setMediaSession(msg){
    try{
      if(navigator.mediaSession&&window.MediaMetadata){
        navigator.mediaSession.metadata=new MediaMetadata({
          title:msg.title||'LomaTunes',
          artist:msg.artist||'on LomaTunes',
          album:msg.album||'LomaTunes',
          artwork:msg.artworkUrl?[{src:msg.artworkUrl}]:[]});
        navigator.mediaSession.playbackState='paused';
      }
    }catch(e){}
  }
  function clearMediaSession(){
    try{
      if(navigator.mediaSession){
        navigator.mediaSession.metadata=null;
        navigator.mediaSession.playbackState='none';
      }
    }catch(e){}
  }
  function load(msg){
    generation=msg.generation||0;
    firstFrame=false; failed=false; unloading=false; waitingLogged=0;
    seekSettled=false;
    setMediaSession(msg);
    shouldPlay=msg.shouldPlay===true;
    pendingSeek=Math.max(0,(msg.positionMs||0)/1000);
    clearSource();
    v.volume=clampVolume(msg.volume);
    v.muted=!!msg.muted;
    v.playbackRate=clampRate(msg.rate);
    applyResizeMode(msg.resizeMode);
    stage('load',{positionMs:Math.round(pendingSeek*1000)});
    v.src=msg.uri;
  }
  v.addEventListener('loadedmetadata',function(){
    stage('loadedmetadata',{positionMs:Math.round((v.currentTime||0)*1000),
      durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0,
      width:v.videoWidth||0,height:v.videoHeight||0});
    if(pendingSeek>0.35&&isFinite(v.duration)&&
       pendingSeek<v.duration-0.35&&
       Math.abs(v.currentTime-pendingSeek)>0.35){
      // Seek first; first-frame watching arms on seeked, so a
      // frame at position 0 can never reveal the surface.
      try{ v.currentTime=pendingSeek; }catch(e){ settleSeek(); }
    }else{
      settleSeek();
    }
    state();
  });
  v.addEventListener('seeked',function(){
    // Evidence: the application seek after the load gate is the
    // moment readyState dips; the log must show it settled.
    stage('seeked',{readyState:v.readyState,
      positionMs:Math.round((v.currentTime||0)*1000)});
    if(pendingSeek>=0) settleSeek();
    state();
  });
  v.addEventListener('canplay',function(){
    stage('canplay',{readyState:v.readyState});
    if(pendingSeek<0) tryPlay();
    // Data arrived after the seek settled (rVFC/fallback may
    // have been armed with readyState<2): re-arm watching.
    if(seekSettled) watchFrame(generation);
    state();
  });
  v.addEventListener('loadeddata',function(){
    // Fallback only, and only at the flip position: with rVFC
    // present the presented frame decides; without it,
    // loadeddata after the seek settles is the signal.
    // Pre-seek loadeddata (position 0) never reveals.
    if(!seekSettled) return;
    if(!v.requestVideoFrameCallback) markFirstFrame('loadeddata');
    else watchFrame(generation);
    // Current data at the settled position while paused settles
    // the load (see state()); without this post it would wait
    // for a canplay a paused element may never fire.
    state();
  });
  v.addEventListener('playing',function(){
    stage('playing',{readyState:v.readyState,
      positionMs:Math.round((v.currentTime||0)*1000)});
    try{ if(navigator.mediaSession)
      navigator.mediaSession.playbackState='playing'; }catch(e){}
    // Playing alone is not a frame: clip audio over a grey
    // surface is exactly the failure being fixed.
    state(); });
  v.addEventListener('waiting',function(){
    if(waitingLogged<3){ waitingLogged++;
      stage('waiting',{readyState:v.readyState}); }
    state();
  });
  v.addEventListener('stalled',function(){
    stage('stalled',{readyState:v.readyState,networkState:v.networkState}); });
  v.addEventListener('pause',function(){
    try{ if(navigator.mediaSession&&navigator.mediaSession.metadata)
      navigator.mediaSession.playbackState='paused'; }catch(e){}
    state(); });
  v.addEventListener('durationchange',function(){ state(); });
  v.addEventListener('volumechange',function(){ state(); });
  v.addEventListener('ratechange',function(){ state(); });
  v.addEventListener('ended',function(){ clearMediaSession(); state({ended:true}); });
  v.addEventListener('timeupdate',function(){
    var now=Date.now();
    if(now-lastPost>=250){ lastPost=now; state(); }
  });
  v.addEventListener('error',function(){
    if(failed||unloading||clearing||!v.currentSrc) return;
    var code=v.error?v.error.code:0;
    stage('element-error',{detail:'code'+code,readyState:v.readyState,
      networkState:v.networkState});
    // 1 aborted / 2 network: transport failed (the native proxy
    // refines 403/410 to STREAM_URL_EXPIRED). 3 decode / 4 source
    // not supported: the bytes are not playable H.264/AAC MP4.
    fail(code===3||code===4?'WEBVIDEO_DECODE_ERROR':
      'WEBVIDEO_NETWORK_ERROR',0);
  },true);
  chrome.webview.addEventListener('message',function(ev){
    var msg=ev.data;
    if(typeof msg==='string'){ try{msg=JSON.parse(msg);}catch(e){return;} }
    if(!msg||!msg.type) return;
    if(msg.type==='load'){ load(msg); return; }
    if(msg.type==='unload'){
      unloading=true; shouldPlay=false; pendingSeek=-1;
      if(msg.generation) generation=msg.generation;
      clearMediaSession();
      clearSource();
      return;
    }
    if(msg.type==='resizeMode'){ applyResizeMode(msg.resizeMode); return; }
    if(msg.generation&&msg.generation!==generation) return;
    switch(msg.type){
      case 'play': shouldPlay=true; tryPlay(); break;
      case 'pause': shouldPlay=false; v.pause(); break;
      case 'stop': shouldPlay=false; v.pause();
        clearMediaSession();
        try{v.currentTime=0;}catch(e){} state(); break;
      case 'seek': try{v.currentTime=Math.max(0,msg.positionMs/1000);}catch(e){}
        state(); break;
      case 'volume': v.volume=clampVolume(msg.volume); break;
      case 'muted': v.muted=!!msg.muted; break;
      case 'rate': v.playbackRate=clampRate(msg.rate); break;
    }
  });
  post({type:'ready'});
})();
</script>
</body>
</html>
)PAGE";

bool WriteFileBytes(std::wstring const& path, const void* data,
                    size_t size) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr,
                            CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  DWORD written = 0;
  bool ok = WriteFile(file, data, static_cast<DWORD>(size), &written,
                      nullptr) &&
            written == size;
  CloseHandle(file);
  return ok;
}

// Returns the page folder, or empty on failure. The page is served
// from a virtual host (a real https origin, no giant inline-string
// document: Davi's 0.5.8 page-ready never arrived that way).
std::wstring WritePageFiles() {
  wchar_t localAppData[MAX_PATH]{};
  if (!GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH)) {
    return {};
  }
  std::wstring base = std::wstring(localAppData) + L"\\" + lomatunes_identity::DataFolderName();
  std::wstring folder = base + L"\\webview2-video-page";
  CreateDirectoryW(base.c_str(), nullptr);
  CreateDirectoryW(folder.c_str(), nullptr);
  std::string html(kPageHtml);
  if (!WriteFileBytes(folder + L"\\index.html", html.data(), html.size())) {
    return {};
  }
  return folder;
}

std::string LowerAscii(std::string value) {
  std::transform(value.begin(), value.end(), value.begin(),
                 [](unsigned char c) {
                   return static_cast<char>(std::tolower(c));
                 });
  return value;
}

bool StartsWith(std::string const& value, const char* prefix) {
  return value.rfind(prefix, 0) == 0;
}

// URL path portion only (query/fragment dropped), lowercased, so
// format checks never see signed-URL query parameters.
std::string LowerPathPart(std::string const& uri) {
  auto end = uri.find_first_of("?#");
  return LowerAscii(uri.substr(0, end));
}

bool EndsWith(std::string const& value, const char* suffix) {
  std::string tail(suffix);
  return value.size() >= tail.size() &&
         value.compare(value.size() - tail.size(), tail.size(), tail) == 0;
}

int HexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// Percent-decodes a file URI path to a wide Windows path. Invalid
// escapes stay literal; the result is validated by the caller.
std::wstring PercentDecodePath(std::string const& value) {
  std::string bytes;
  bytes.reserve(value.size());
  for (size_t i = 0; i < value.size(); ++i) {
    if (value[i] == '%' && i + 2 < value.size() &&
        HexValue(value[i + 1]) >= 0 && HexValue(value[i + 2]) >= 0) {
      bytes += static_cast<char>(HexValue(value[i + 1]) * 16 +
                                 HexValue(value[i + 2]));
      i += 2;
    } else {
      bytes += value[i];
    }
  }
  return winrt::to_hstring(bytes).c_str();
}

// Minimal percent-encoding for the virtual-host file name: the
// remux cache names are generated safe, but spaces/unicode in a
// folder-derived name must still form a valid URL path segment.
std::string PercentEncodeSegment(std::wstring const& value) {
  std::string utf8 = winrt::to_string(winrt::hstring(value));
  std::string out;
  static const char* hex = "0123456789ABCDEF";
  for (unsigned char c : utf8) {
    bool const unreserved = (c >= 'A' && c <= 'Z') ||
                            (c >= 'a' && c <= 'z') ||
                            (c >= '0' && c <= '9') || c == '-' ||
                            c == '.' || c == '_' || c == '~';
    if (unreserved) {
      out += static_cast<char>(c);
    } else {
      out += '%';
      out += hex[c >> 4];
      out += hex[c & 15];
    }
  }
  return out;
}

struct ResolvedSource {
  std::string pageUri;       // what the page loads
  std::wstring mediaPath;    // non-empty for a local remux MP4
  std::string mediaSegment;  // percent-encoded file name in pageUri
  std::string errorCode;     // non-empty on rejection
  std::string error;
};

// Classifies a clip source before the page ever sees it: remote
// MP4 over https (proxied), or a local remuxed .mp4 file (served
// natively on lomatunes-media.local). Everything else is
// rejected here so no adaptive/non-MP4 source can reach Chromium
// through this engine, whatever the caller believed it extracted.
ResolvedSource ResolveSource(std::string const& uri) {
  ResolvedSource resolved;
  std::string lower = LowerAscii(uri);
  if (uri.empty()) {
    resolved.errorCode = "STREAM_INVALID_MEDIA_URL";
    resolved.error = "A extracao nao retornou URL de midia.";
    return resolved;
  }
  bool const remote = StartsWith(lower, "https://") ||
                      StartsWith(lower, "http://");
  if (remote) {
    // https + googlevideo only (see ClassifyRemoteSource): the
    // proxy intercepts nothing else, so any other origin would
    // load unproxied/headerless in the page.
    if (http_range::ClassifyRemoteSource(uri) !=
        http_range::RemoteSourceKind::kGoogleVideoHttps) {
      resolved.errorCode = "STREAM_INCOMPATIBLE_FORMAT";
      resolved.error =
          "O videoclipe precisa ser MP4 progressivo no Windows.";
      return resolved;
    }
    std::string path = LowerPathPart(uri);
    if (EndsWith(path, ".m3u8") || EndsWith(path, ".mpd") ||
        EndsWith(path, ".webm") || EndsWith(path, ".mkv") ||
        EndsWith(path, ".mov") || EndsWith(path, ".avi")) {
      resolved.errorCode = "STREAM_INCOMPATIBLE_FORMAT";
      resolved.error =
          "O videoclipe precisa ser MP4 progressivo no Windows.";
      return resolved;
    }
    resolved.pageUri = uri;
    return resolved;
  }
  // Local forms: file:///C:/..., file:/C:/..., file://host/share,
  // a plain C:\... / C:/... path, or a UNC path.
  std::wstring path;
  if (StartsWith(lower, "file://")) {
    std::string rest = uri.substr(7);
    if (!rest.empty() && rest[0] == '/') {
      path = PercentDecodePath(rest);
      // /C:/... -> C:\...
      if (path.size() >= 3 && path[0] == L'/' && path[2] == L':') {
        path.erase(path.begin());
      }
    } else {
      path = L"\\\\" + PercentDecodePath(rest);
    }
  } else if (StartsWith(lower, "file:")) {
    path = PercentDecodePath(uri.substr(5));
    if (path.size() >= 3 && path[0] == L'/' && path[2] == L':') {
      path.erase(path.begin());
    }
  } else if ((uri.size() >= 3 &&
              std::isalpha(static_cast<unsigned char>(uri[0])) &&
              uri[1] == ':' && (uri[2] == '\\' || uri[2] == '/')) ||
             StartsWith(uri, "\\\\")) {
    path = winrt::to_hstring(uri).c_str();
  } else {
    resolved.errorCode = "STREAM_INCOMPATIBLE_FORMAT";
    resolved.error = "O videoclipe precisa ser MP4 progressivo no Windows.";
    return resolved;
  }
  std::replace(path.begin(), path.end(), L'/', L'\\');
  auto slash = path.find_last_of(L'\\');
  std::wstring folder =
      slash == std::wstring::npos ? std::wstring{} : path.substr(0, slash);
  std::wstring fileName =
      slash == std::wstring::npos ? path : path.substr(slash + 1);
  std::wstring lowerName = fileName;
  std::transform(lowerName.begin(), lowerName.end(), lowerName.begin(),
                 [](wchar_t c) { return std::towlower(c); });
  bool const mp4Name = lowerName.size() > 4 &&
                       lowerName.compare(lowerName.size() - 4, 4,
                                         L".mp4") == 0;
  if (folder.empty() || fileName.empty() || !mp4Name) {
    resolved.errorCode = "LOCAL_MP4_INVALID";
    resolved.error = "O arquivo local do videoclipe nao e um MP4 valido.";
    return resolved;
  }
  WIN32_FILE_ATTRIBUTE_DATA fileData{};
  if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard,
                            &fileData) ||
      (fileData.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
    resolved.errorCode = "LOCAL_MP4_MISSING";
    resolved.error = "O arquivo local do videoclipe nao foi encontrado.";
    return resolved;
  }
  if (fileData.nFileSizeHigh == 0 && fileData.nFileSizeLow == 0) {
    // A zero-byte remux is a failed remux, not a clip: reject
    // here instead of serving 416s to the element.
    resolved.errorCode = "LOCAL_MP4_INVALID";
    resolved.error = "O arquivo local do videoclipe nao e um MP4 valido.";
    return resolved;
  }
  resolved.mediaPath = path;
  resolved.mediaSegment = PercentEncodeSegment(fileName);
  resolved.pageUri =
      "https://lomatunes-media.local/" + resolved.mediaSegment;
  return resolved;
}

// Signed googlevideo URLs can be bound to the extraction client,
// and the clip page is cross-origin to the CDN, so media requests
// are proxied here: intercepted in WebResourceRequested, fetched
// natively with the allowlisted headers plus a bounded slice of
// the page's Range, and answered with a synthesized response that
// carries CORS from the start. Only *.googlevideo.com is
// intercepted (the filter in ConfigureCore); the URL and header
// values are never logged, only kind/status/bytes/rangeStart.
//
// Bounded by construction: every upstream GET asks for at most
// kProxyChunkBytes and the body read stops at that cap, so a
// 1080p MP4 is streamed to Chromium in 4 MiB slices (Chromium
// re-ranges for the next slice and for seeks) instead of being
// buffered whole. 200/206 semantics are preserved exactly: an
// upstream that ignores Range for a nonzero start is a 502, never
// wrong bytes at a wrong offset.
namespace http = winrt::Windows::Web::Http;
namespace streams = winrt::Windows::Storage::Streams;

constexpr uint64_t kProxyChunkBytes = 4ull * 1024ull * 1024ull;

// One shared client for proxy fetches: a fresh HttpClient per
// slice would pay a new TLS handshake to the CDN every 4 MiB.
// Redirects are followed by default; only the final status is
// handled below.
http::HttpClient SharedHttpClient() {
  static http::HttpClient client;
  return client;
}

bool IsGoogleVideoUri(winrt::Windows::Foundation::Uri const& uri) {
  if (uri.SchemeName() != L"https") return false;
  std::wstring host(uri.Host());
  std::transform(host.begin(), host.end(), host.begin(),
                 [](wchar_t c) { return std::towlower(c); });
  return host == L"googlevideo.com" ||
         (host.size() > 16 &&
          host.compare(host.size() - 16, 16, L".googlevideo.com") == 0);
}

// Header values forwarded into the synthesized response must not
// break its newline-delimited header block.
std::wstring CleanHeaderValue(std::wstring value) {
  value.erase(std::remove_if(value.begin(), value.end(),
                             [](wchar_t c) {
                               return c == L'\r' || c == L'\n';
                             }),
              value.end());
  return value;
}

std::optional<std::wstring> LookupHeader(
    http::HttpResponseMessage const& response, const wchar_t* name) {
  try {
    return CleanHeaderValue(std::wstring(response.Headers().Lookup(name)));
  } catch (...) {
    return std::nullopt;
  }
}

// Bounded await for proxy I/O: WinRT HttpClient has no timeout,
// and an unbounded SendRequest/Read held the WebResourceRequested
// deferral (and Chromium's media fetch) forever on a stalled CDN.
// A watchdog cancels the operation at the deadline, or as soon
// as the load generation is superseded/unloaded, so a ghost
// fetch never outlives its clip. Cancellation surfaces as an
// exception in the caller, answered as a 502.
template <typename Operation>
auto AwaitBound(Operation operation, int timeoutMs,
                std::function<bool()> const& isCurrent)
    -> decltype(operation.get()) {
  auto done = std::make_shared<std::atomic<bool>>(false);
  std::thread([operation, done, timeoutMs, isCurrent] {
    int waited = 0;
    while (!done->load() && waited < timeoutMs) {
      std::this_thread::sleep_for(std::chrono::milliseconds(100));
      waited += 100;
      if (isCurrent && !isCurrent()) break;
    }
    if (!done->load()) {
      try { operation.Cancel(); } catch (...) {}
    }
  }).detach();
  try {
    auto result = operation.get();
    done->store(true);
    return result;
  } catch (...) {
    done->store(true);
    throw;
  }
}

// The bundled WebView2 projection has no named deferral type
// (C2039 in the 0.6.0 build), so take whatever GetDeferral
// returns by deduction instead of naming it.
template <typename Deferral>
winrt::fire_and_forget ProxyMediaRequest(
    webview2::CoreWebView2Environment environment,
    webview2::CoreWebView2WebResourceRequestedEventArgs args,
    Deferral deferral,
    winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher,
    std::vector<std::pair<std::wstring, std::wstring>> headers,
    uint64_t generation,
    std::function<void(int, uint64_t)> onHttpStatus,
    std::function<bool()> isCurrent) {
  // Everything read from the event args happens here, on the UI
  // STA that raised the event. The fetch and the response stream
  // are then built on a background thread (Microsoft: the content
  // stream "should be agile or be created from a background
  // thread"; WebView2 reads it from a background thread, and a
  // UI-STA stream can stall that read). Setting the response and
  // completing the deferral resume on the UI thread.
  std::wstring uri(args.Request().Uri());
  std::wstring method(args.Request().Method());
  std::wstring range;
  try {
    range = std::wstring(args.Request().Headers().GetHeader(L"Range"));
  } catch (...) {
  }
  auto respond = [&](streams::IRandomAccessStream const& stream, int status,
                     winrt::hstring const& reason,
                     std::wstring const& responseHeaders) {
    args.Response(environment.CreateWebResourceResponse(
        stream, status, reason, winrt::hstring(responseHeaders)));
  };
  auto corsHeaders = []() {
    return std::wstring(
        L"Access-Control-Allow-Origin: *\n"
        L"Access-Control-Expose-Headers: Content-Length, "
        L"Content-Range, Accept-Ranges, ETag, Last-Modified\n"
        L"Accept-Ranges: bytes\n");
  };
  // First slice per generation + failures only, the same
  // policy as the local serve below: a line per 4 MiB remote
  // slice flooded the bounded log ring and evicted the stage
  // evidence before Davi's log could be read. A HEAD serves no
  // bytes, so it never consumes the first-slice line (only a
  // non-HEAD 200/206 marks it); failures always log.
  bool const headRequest = method == L"HEAD";
  static std::atomic<uint64_t> lastLoggedProxyGeneration{0};
  auto logProxy = [generation, headRequest](int status, uint64_t bytes,
                                            int64_t rangeStart) {
    bool firstSlice = false;
    if (!headRequest && (status == 200 || status == 206)) {
      firstSlice =
          lastLoggedProxyGeneration.exchange(generation) != generation;
    }
    if (!web_video::ShouldLogProxySlice(firstSlice, status, headRequest)) {
      return;
    }
    player_log::Write(std::string("webvideo proxy kind=mp4 status=") +
                      std::to_string(status) + " bytes=" +
                      std::to_string(bytes) + " rangeStart=" +
                      std::to_string(rangeStart) +
                      " generation=" + std::to_string(generation));
  };
  bool proxyFailed = false;
  try {
    if (method == L"OPTIONS") {
      // CORS preflight (Range requests): answer locally. Header
      // lines are newline-delimited, as documented/sampled; a
      // CRLF form would leave a stray \r in every value.
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 204, L"No Content",
              L"Access-Control-Allow-Origin: *\n"
              L"Access-Control-Allow-Methods: GET, HEAD, OPTIONS\n"
              L"Access-Control-Allow-Headers: Range\n"
              L"Access-Control-Max-Age: 86400\n");
      deferral.Complete();
      co_return;
    }
    bool const head = method == L"HEAD";
    if (method != L"GET" && !head) {
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 405, L"Method Not Allowed",
              corsHeaders() + L"Content-Length: 0\n");
      logProxy(405, 0, -1);
      deferral.Complete();
      co_return;
    }
    auto const parsed = http_range::ParseRangeHeader(range);
    if (!parsed.valid) {
      // Syntactically invalid range: 416 without an upstream
      // round-trip. The total size is unknown here, so the
      // unsatisfiable form carries * (RFC 9110 allows it).
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 416, L"Range Not Satisfiable",
              corsHeaders() + L"Content-Length: 0\nContent-Range: " +
                  http_range::FormatUnsatisfiableRange(0, false) + L"\n");
      logProxy(416, 0, -1);
      deferral.Complete();
      co_return;
    }
    auto const capped =
        http_range::CapRangeRequest(parsed, kProxyChunkBytes);
    int64_t const logRangeStart =
        capped.suffix ? -1 : static_cast<int64_t>(capped.start);
    co_await winrt::resume_background();
    http::HttpRequestMessage request(
        head ? http::HttpMethod::Head() : http::HttpMethod::Get(),
        winrt::Windows::Foundation::Uri(winrt::hstring(uri)));
    for (auto const& header : headers) {
      request.Headers().TryAppendWithoutValidation(
          winrt::hstring(header.first), winrt::hstring(header.second));
    }
    if (!head || parsed.present) {
      std::wstring upstreamRange =
          capped.suffix
              ? L"bytes=-" + std::to_wstring(capped.suffixLength)
              : L"bytes=" + std::to_wstring(capped.start) + L"-" +
                    std::to_wstring(capped.end);
      request.Headers().TryAppendWithoutValidation(
          L"Range", winrt::hstring(upstreamRange));
    }
    auto response = AwaitBound(
        SharedHttpClient().SendRequestAsync(
            request, http::HttpCompletionOption::ResponseHeadersRead),
        15000, isCurrent);
    int const status = static_cast<int>(response.StatusCode());
    if (status >= 400 && onHttpStatus) onHttpStatus(status, generation);
    std::optional<uint64_t> contentLength;
    if (auto length = response.Content().Headers().ContentLength()) {
      contentLength = length.Value();
    }
    std::wstring contentType;
    try {
      auto parsedType = response.Content().Headers().ContentType();
      if (parsedType) contentType = CleanHeaderValue(
          std::wstring(parsedType.ToString()));
    } catch (...) {
    }
    bool const genericType =
        contentType.empty() ||
        contentType.find(L"octet-stream") != std::wstring::npos ||
        contentType.find(L"text/plain") != std::wstring::npos;
    if (genericType) contentType = L"video/mp4";
    auto etag = LookupHeader(response, L"ETag");
    auto lastModified = LookupHeader(response, L"Last-Modified");
    auto upstreamContentRange = LookupHeader(response, L"Content-Range");

    int outStatus = status;
    winrt::hstring reason = response.ReasonPhrase();
    std::wstring outContentRange;
    std::vector<uint8_t> bytes;
    size_t bytesOffset = 0;
    uint64_t outContentLength = 0;
    bool failed = false;

    if (head) {
      // Headers only, honest length: error statuses carry 0
      // (forwarding the upstream length on a 403 made Chromium
      // wait for a body HEAD never sends), and a 206 must carry
      // a parseable Content-Range to be a slice at all.
      uint64_t hs = 0, he = 0, ht = 0;
      bool hUnknown = false;
      bool const rangeOk =
          upstreamContentRange &&
          http_range::ParseContentRangeFull(*upstreamContentRange, hs, he,
                                            ht, hUnknown);
      if (status == 206 && !rangeOk) {
        failed = true;
      } else {
        outContentLength = http_range::HeadContentLength(
            status, contentLength, rangeOk);
        if (status == 206 && upstreamContentRange)
          outContentRange = *upstreamContentRange;
      }
    } else if (status == 206) {
      uint64_t rangeStart = 0, rangeEnd = 0, total = 0;
      bool unknown = false;
      bool const parsedRange =
          upstreamContentRange &&
          http_range::ParseContentRangeFull(*upstreamContentRange,
                                            rangeStart, rangeEnd, total,
                                            unknown);
      // Validate, and truncate an over-long slice to the cap /
      // requested end (rewriting Content-Range below) instead
      // of failing a recoverable upstream quirk or serving past
      // the bounded-chunk contract.
      uint64_t const want =
          parsedRange
              ? http_range::Validate206Slice(
                    rangeStart, rangeEnd, total, unknown, capped.suffix,
                    capped.start, !capped.suffix, capped.end,
                    kProxyChunkBytes, contentLength)
              : 0;
      if (want == 0) {
        failed = true;  // wrong slice: never serve it
      } else {
        auto input = AwaitBound(
            response.Content().ReadAsInputStreamAsync(), 10000, isCurrent);
        bytes.reserve(static_cast<size_t>(want));
        while (bytes.size() < want) {
          uint32_t const chunkWanted = static_cast<uint32_t>(std::min<uint64_t>(
              want - bytes.size(), 256ull * 1024ull));
          streams::Buffer chunk(chunkWanted);
          auto read = AwaitBound(
              input.ReadAsync(chunk, chunkWanted,
                              streams::InputStreamOptions::Partial),
              10000, isCurrent);
          if (!read || read.Length() == 0) break;
          size_t const offset = bytes.size();
          bytes.resize(offset + read.Length());
          auto reader = streams::DataReader::FromBuffer(read);
          reader.ReadBytes(winrt::array_view<uint8_t>(
              bytes.data() + offset, bytes.data() + bytes.size()));
        }
        input.Close();
        if (bytes.empty()) {
          failed = true;
        } else {
          // A short read still serves a consistent shorter slice;
          // Chromium ranges again for the remainder.
          outStatus = 206;
          reason = L"Partial Content";
          outContentRange = http_range::FormatContentRange(
              rangeStart, rangeStart + bytes.size() - 1, total, unknown);
          outContentLength = bytes.size();
        }
      }
    } else if (status == 200) {
      bool const suffixTooBig =
          capped.suffix &&
          (!contentLength || *contentLength > kProxyChunkBytes);
      if (capped.start > 0 || suffixTooBig) {
        // Upstream ignored Range: bytes from offset 0 at a nonzero
        // start would corrupt the timeline. Fail specifically.
        failed = true;
      } else {
        uint64_t const want = contentLength
                                  ? std::min(*contentLength,
                                             kProxyChunkBytes)
                                  : kProxyChunkBytes;
        auto input = AwaitBound(
            response.Content().ReadAsInputStreamAsync(), 10000, isCurrent);
        bytes.reserve(static_cast<size_t>(want));
        while (bytes.size() < want) {
          uint32_t const chunkWanted = static_cast<uint32_t>(std::min<uint64_t>(
              want - bytes.size(), 256ull * 1024ull));
          streams::Buffer chunk(chunkWanted);
          auto read = AwaitBound(
              input.ReadAsync(chunk, chunkWanted,
                              streams::InputStreamOptions::Partial),
              10000, isCurrent);
          if (!read || read.Length() == 0) break;
          size_t const offset = bytes.size();
          bytes.resize(offset + read.Length());
          auto reader = streams::DataReader::FromBuffer(read);
          reader.ReadBytes(winrt::array_view<uint8_t>(
              bytes.data() + offset, bytes.data() + bytes.size()));
        }
        input.Close();
        if (bytes.empty()) {
          // Empty body (incl. Content-Length 0) is a failed
          // fetch, never a synthesized 206 of size-1 bytes.
          failed = true;
        } else if (capped.suffix &&
                   bytes.size() != contentLength.value_or(0)) {
          failed = true;  // truncated body: tail bytes are unknown
        } else if (capped.suffix) {
          // Whole file fit the cap: slice the requested tail.
          uint64_t const total = contentLength.value_or(bytes.size());
          uint64_t const take =
              std::min<uint64_t>(capped.suffixLength, bytes.size());
          bytesOffset = bytes.size() - static_cast<size_t>(take);
          outStatus = 206;
          reason = L"Partial Content";
          outContentRange = http_range::FormatContentRange(
              total - take, total - 1, total, false);
          outContentLength = take;
        } else if (contentLength && *contentLength <= kProxyChunkBytes &&
                   bytes.size() == *contentLength) {
          outStatus = 200;
          reason = L"OK";
          outContentLength = bytes.size();
        } else {
          // First chunk of a larger (or unknown-length) file, or a
          // truncated full read: synthesize the 206 Chromium can
          // continue from.
          bool const unknownTotal = !contentLength;
          outStatus = 206;
          reason = L"Partial Content";
          outContentRange = http_range::FormatContentRange(
              0, bytes.size() - 1, contentLength.value_or(0), unknownTotal);
          outContentLength = bytes.size();
        }
      }
    } else if (status == 416) {
      // Start beyond EOF: forward the upstream total when given.
      outContentLength = 0;
      outContentRange = upstreamContentRange.value_or(
          http_range::FormatUnsatisfiableRange(0, false));
    } else {
      // 403/410 (expired, recorded above) and every other upstream
      // failure: status only, never the upstream body.
      outContentLength = 0;
    }
    if (failed) {
      outStatus = 502;
      reason = L"Bad Gateway";
      bytes.clear();
      bytesOffset = 0;
      outContentLength = 0;
      outContentRange.clear();
      if (onHttpStatus) onHttpStatus(502, generation);
    }
    std::wstring responseHeaders = corsHeaders();
    responseHeaders += L"Content-Type: " + contentType + L"\n";
    responseHeaders += L"Content-Length: " +
                       std::to_wstring(outContentLength) + L"\n";
    if (!outContentRange.empty()) {
      responseHeaders += L"Content-Range: " + outContentRange + L"\n";
    }
    if (etag && !etag->empty()) {
      responseHeaders += L"ETag: " + *etag + L"\n";
    }
    if (lastModified && !lastModified->empty()) {
      responseHeaders += L"Last-Modified: " + *lastModified + L"\n";
    }
    streams::InMemoryRandomAccessStream stream;
    if (!head && bytes.size() > bytesOffset) {
      streams::DataWriter writer(stream);
      writer.WriteBytes(winrt::array_view<uint8_t const>(
          bytes.data() + bytesOffset, bytes.data() + bytes.size()));
      co_await writer.StoreAsync();
      co_await writer.FlushAsync();
      writer.DetachStream();
      stream.Seek(0);
    }
    uint64_t const served =
        head ? 0 : static_cast<uint64_t>(bytes.size() - bytesOffset);
    if (dispatcher) co_await ResumeOnDispatcher{dispatcher};
    respond(stream, outStatus, reason, responseHeaders);
    logProxy(outStatus, served, logRangeStart);
  } catch (...) {
    // co_await is illegal inside a catch block; record and respond
    // after the try/catch instead.
    player_log::Write("webvideo proxy kind=mp4 error");
    proxyFailed = true;
  }
  if (proxyFailed) {
    try {
      if (dispatcher) co_await ResumeOnDispatcher{dispatcher};
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 502, L"Bad Gateway",
              corsHeaders() + L"Content-Length: 0\n");
    } catch (...) {
    }
  }
  deferral.Complete();
}

// Local remux delivery. This used to be a virtual-host folder
// mapping (SetVirtualHostNameToFolderMapping Allow) applied while
// the clip page was still navigating. Davi's 0.6.3 log shows that
// mapping landing mid-navigation, then stalled + element code4
// with no loadedmetadata and no evidence any byte was served:
// Microsoft documents that mapping changes may not apply to the
// current page (resource loaders already exist; a reload may be
// needed) and that media through a virtual host can be very slow.
// So the local MP4 is now answered here, in WebResourceRequested,
// exactly like the remote proxy: only the one file resolved for
// the current load generation is readable (the request segment
// must match it; no folder, no traversal, no other cache file),
// bounded 4 MiB slices, exact 200/206/416, video/mp4 + CORS from
// the start. Logs carry kind/status/bytes/rangeStart/total only,
// never the path or file name.
template <typename Deferral>
winrt::fire_and_forget ServeLocalMediaRequest(
    webview2::CoreWebView2Environment environment,
    webview2::CoreWebView2WebResourceRequestedEventArgs args,
    Deferral deferral,
    winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher,
    std::wstring mediaPath, bool segmentMatches, uint64_t generation) {
  std::wstring method(args.Request().Method());
  std::wstring range;
  try {
    range = std::wstring(args.Request().Headers().GetHeader(L"Range"));
  } catch (...) {
  }
  auto respond = [&](streams::IRandomAccessStream const& stream, int status,
                     winrt::hstring const& reason,
                     std::wstring const& responseHeaders) {
    args.Response(environment.CreateWebResourceResponse(
        stream, status, reason, winrt::hstring(responseHeaders)));
  };
  auto corsHeaders = []() {
    return std::wstring(
        L"Access-Control-Allow-Origin: *\n"
        L"Access-Control-Expose-Headers: Content-Length, "
        L"Content-Range, Accept-Ranges\n"
        L"Accept-Ranges: bytes\n"
        L"Content-Type: video/mp4\n");
  };
  // First slice per generation + failures only: a line per
  // 4 MiB slice flooded the bounded log ring and evicted the
  // stage evidence (seeked/playing/first-frame) before Davi's
  // log could be read.
  static std::atomic<uint64_t> lastLoggedLocalGeneration{0};
  auto logLocal = [generation, method](int status, uint64_t bytes,
                                       int64_t rangeStart, uint64_t total) {
    bool firstSlice = false;
    // A HEAD serves no bytes: it must not consume the
    // first-slice line that proves bytes actually flowed.
    if (method != L"HEAD" && (status == 200 || status == 206)) {
      firstSlice =
          lastLoggedLocalGeneration.exchange(generation) != generation;
    }
    if (!web_video::ShouldLogLocalSlice(firstSlice, status)) return;
    player_log::Write(
        std::string("webvideo local kind=local-mp4 status=") +
        std::to_string(status) + " bytes=" + std::to_string(bytes) +
        " rangeStart=" + std::to_string(rangeStart) +
        " total=" + std::to_string(total) +
        " generation=" + std::to_string(generation));
  };
  bool failed = false;
  try {
    if (method == L"OPTIONS") {
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 204, L"No Content",
              L"Access-Control-Allow-Origin: *\n"
              L"Access-Control-Allow-Methods: GET, HEAD, OPTIONS\n"
              L"Access-Control-Allow-Headers: Range\n"
              L"Access-Control-Max-Age: 86400\n");
      deferral.Complete();
      co_return;
    }
    bool const head = method == L"HEAD";
    if (method != L"GET" && !head) {
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 405, L"Method Not Allowed",
              corsHeaders() + L"Content-Length: 0\n");
      logLocal(405, 0, -1, 0);
      deferral.Complete();
      co_return;
    }
    if (!segmentMatches || mediaPath.empty()) {
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 404, L"Not Found",
              corsHeaders() + L"Content-Length: 0\n");
      logLocal(404, 0, -1, 0);
      deferral.Complete();
      co_return;
    }
    auto const parsed = http_range::ParseRangeHeader(range);
    co_await winrt::resume_background();
    HANDLE file = CreateFileW(
        mediaPath.c_str(), GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
      if (dispatcher) co_await ResumeOnDispatcher{dispatcher};
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 404, L"Not Found",
              corsHeaders() + L"Content-Length: 0\n");
      logLocal(404, 0, -1, 0);
      deferral.Complete();
      co_return;
    }
    LARGE_INTEGER size{};
    bool const sized = GetFileSizeEx(file, &size) && size.QuadPart > 0;
    uint64_t const total =
        sized ? static_cast<uint64_t>(size.QuadPart) : 0;
    auto const slice =
        http_range::ResolveLocalRange(parsed, total, kProxyChunkBytes);
    std::vector<uint8_t> bytes;
    bool readOk = true;
    if (slice.status == 200 || slice.status == 206) {
      uint64_t const length = slice.end - slice.start + 1;
      if (!head) {
        LARGE_INTEGER offset{};
        offset.QuadPart = static_cast<LONGLONG>(slice.start);
        if (!SetFilePointerEx(file, offset, nullptr, FILE_BEGIN)) {
          readOk = false;
        } else {
          bytes.resize(static_cast<size_t>(length));
          uint64_t done = 0;
          while (done < length) {
            DWORD chunk = static_cast<DWORD>(std::min<uint64_t>(
                length - done, 1024ull * 1024ull));
            DWORD read = 0;
            if (!ReadFile(file, bytes.data() + done, chunk, &read,
                          nullptr) ||
                read == 0) {
              readOk = false;
              break;
            }
            done += read;
          }
          if (done != length) readOk = false;
        }
      }
    }
    CloseHandle(file);
    int outStatus = slice.status;
    winrt::hstring reason = outStatus == 200   ? L"OK"
                            : outStatus == 206 ? L"Partial Content"
                                               : L"Range Not Satisfiable";
    uint64_t contentLength = 0;
    std::wstring contentRange;
    if (!readOk) {
      outStatus = 502;
      reason = L"Bad Gateway";
      bytes.clear();
    } else if (outStatus == 200 || outStatus == 206) {
      contentLength = slice.end - slice.start + 1;
      if (outStatus == 206) {
        contentRange = http_range::FormatContentRange(
            slice.start, slice.end, total, false);
      }
    } else {
      contentRange =
          http_range::FormatUnsatisfiableRange(total, total > 0);
    }
    std::wstring responseHeaders = corsHeaders();
    responseHeaders += L"Content-Length: " +
                       std::to_wstring(contentLength) + L"\n";
    if (!contentRange.empty()) {
      responseHeaders += L"Content-Range: " + contentRange + L"\n";
    }
    streams::InMemoryRandomAccessStream stream;
    if (!head && !bytes.empty()) {
      streams::DataWriter writer(stream);
      writer.WriteBytes(winrt::array_view<uint8_t const>(
          bytes.data(), bytes.data() + bytes.size()));
      co_await writer.StoreAsync();
      co_await writer.FlushAsync();
      writer.DetachStream();
      stream.Seek(0);
    }
    uint64_t const served = head ? 0 : bytes.size();
    int64_t const rangeStart =
        (outStatus == 200 || outStatus == 206)
            ? static_cast<int64_t>(slice.start)
            : -1;
    if (dispatcher) co_await ResumeOnDispatcher{dispatcher};
    respond(stream, outStatus, reason, responseHeaders);
    logLocal(outStatus, served, rangeStart, total);
  } catch (...) {
    player_log::Write("webvideo local kind=local-mp4 error generation=" +
                      std::to_string(generation));
    failed = true;
  }
  if (failed) {
    try {
      if (dispatcher) co_await ResumeOnDispatcher{dispatcher};
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 502, L"Bad Gateway",
              corsHeaders() + L"Content-Length: 0\n");
    } catch (...) {
    }
  }
  deferral.Complete();
}

std::string JsonEscape(std::string const& value) {
  std::string out;
  for (char c : value) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}

double Num(JsonObject const& object, const wchar_t* key, double fallback) {
  return object.HasKey(key) &&
                 object.GetNamedValue(key).ValueType() == JsonValueType::Number
             ? object.GetNamedNumber(key)
             : fallback;
}
bool Bool(JsonObject const& object, const wchar_t* key, bool fallback) {
  return object.HasKey(key) &&
                 object.GetNamedValue(key).ValueType() == JsonValueType::Boolean
             ? object.GetNamedBoolean(key)
             : fallback;
}
std::string Str(JsonObject const& object, const wchar_t* key) {
  return object.HasKey(key) &&
                 object.GetNamedValue(key).ValueType() == JsonValueType::String
             ? winrt::to_string(object.GetNamedString(key))
             : std::string{};
}

bool SameCore(
    webview2::CoreWebView2 const& a,
    webview2::CoreWebView2 const& b) {
  if (!a || !b) return false;
  return winrt::get_abi(a.as<winrt::Windows::Foundation::IUnknown>()) ==
         winrt::get_abi(b.as<winrt::Windows::Foundation::IUnknown>());
}

}  // namespace

WebVideoEngine& WebVideoEngine::Instance() {
  static WebVideoEngine engine;
  return engine;
}

void WebVideoEngine::SetStatusCallback(
    std::function<void(bool)> callback) {
  std::lock_guard lock(m_mutex);
  m_onStatus = std::move(callback);
}

void WebVideoEngine::Notify(bool ended) {
  std::function<void(bool)> callback;
  {
    std::lock_guard lock(m_mutex);
    callback = m_onStatus;
  }
  if (callback) callback(ended);
}

uint64_t WebVideoEngine::BeginSurfaceCreation() {
  std::lock_guard lock(m_mutex);
  m_pendingSurfaceGeneration = ++m_surfaceGeneration;
  // A new surface is on its way: a Load that starts now queues
  // for its Attach/page-ready instead of rejecting on the
  // previous surface's failure. If this creation fails or
  // tears down, MarkCoreFailed/SurfaceTornDown settle it.
  m_coreFailed = false;
  return m_pendingSurfaceGeneration;
}

void WebVideoEngine::Attach(
    webview2::CoreWebView2 const& core,
    winrt::Microsoft::UI::Dispatching::DispatcherQueue const& dispatcher,
    uint64_t surfaceGeneration,
    std::function<void(bool)> setSurfaceVisible) {
  bool stale = false;
  bool hideStale = false;
  {
    std::lock_guard lock(m_mutex);
    if (SameCore(m_core, core) && m_coreReady) return;
    // A surface whose async creation finished after a newer
    // surface began (still pending) or already attached must
    // not replace it: the queued Load is waiting for the newer
    // surface, and overwriting a valid attached core
    // would reset core/page readiness under its clip. The one
    // older generation still accepted is when the newer
    // attempt already failed/tore down (nothing pending or
    // attached from it): this live surface can then serve.
    stale = surfaceGeneration == 0 ||
            surfaceGeneration < m_pendingSurfaceGeneration ||
            (m_core &&
             surfaceGeneration < m_attachedSurfaceGeneration);
    if (stale) {
      // Never hide the core the engine is actually
      // using (a re-Attach of the attached core itself).
      hideStale = !SameCore(m_core, core);
    } else {
      m_core = core;
      m_dispatcher = dispatcher;
      m_setSurfaceVisible = setSurfaceVisible;
      m_coreReady = false;
      m_pageReady = false;
      m_coreFailed = false;
      m_attachedSurfaceGeneration = surfaceGeneration;
      m_processRecoveryAttempted = false;
      if (m_pendingSurfaceGeneration == surfaceGeneration) {
        m_pendingSurfaceGeneration = 0;
      }
      // Requeue the load for this fresh page: it was posted to
      // (or queued for) the previous core, whose page is gone,
      // so without this the Load parks to timeout (in flight)
      // or the settled clip silently vanishes from the new
      // surface. An in-flight load requeues as-is. A SETTLED
      // clip must not replay the original JSON: that carried
      // the flip position and shouldPlay=true, so a clip paused
      // mid-way restarted from the flip point and started
      // playing on re-Attach. Rebuild it from current state
      // (position, playing, volume, muted, rate) instead; if
      // the rebuild fails, do not requeue a settled clip at
      // all rather than restart it. State goes back to
      // buffering/not-loaded honestly; the new page's status
      // settles it again.
      if (m_state.active && !m_currentLoadJson.empty()) {
        std::string requeueJson;
        if (!m_loadSettled) {
          requeueJson = m_currentLoadJson;
        } else {
          try {
            auto loadJson =
                JsonObject::Parse(winrt::to_hstring(m_currentLoadJson));
            // A settled clip inside its last 350ms is in the
            // ended zone: rebuilding at that position made the
            // fresh page seek to/past the end, reset to 0 and
            // restart the whole clip. Clamp the rebuilt
            // position to duration-400 so it replays at most
            // the tail (then ends naturally) or, when already
            // ended/paused, shows the near-end frame instead.
            double rebuiltPositionMs = m_state.positionMs;
            if (m_state.durationMs > 400) {
              rebuiltPositionMs = std::min(
                  rebuiltPositionMs, m_state.durationMs - 400);
            }
            loadJson.SetNamedValue(
                L"positionMs",
                JsonValue::CreateNumberValue(rebuiltPositionMs));
            loadJson.SetNamedValue(
                L"shouldPlay",
                JsonValue::CreateBooleanValue(m_state.playing));
            loadJson.SetNamedValue(
                L"volume", JsonValue::CreateNumberValue(m_state.volume));
            loadJson.SetNamedValue(
                L"muted", JsonValue::CreateBooleanValue(m_state.muted));
            loadJson.SetNamedValue(
                L"rate", JsonValue::CreateNumberValue(m_state.rate));
            requeueJson = winrt::to_string(loadJson.Stringify());
            // The rebuilt command is the current load now: a
            // further re-Attach rebuilds from state again, and
            // nothing may fall back to the original flip JSON.
            m_currentLoadJson = requeueJson;
          } catch (...) {
            requeueJson.clear();
          }
        }
        if (!requeueJson.empty()) {
          m_pendingLoadJson = requeueJson;
          m_loadSettled = false;
          m_state.loaded = false;
          m_state.firstFrameReady = false;
          m_state.playing = false;
          m_state.buffering = true;
          m_state.error.clear();
          m_state.errorCode.clear();
          m_state.httpStatus = 0;
        }
      }
      // Attach always starts invisible: the page has no frame
      // yet, and applying a recorded visible=true here is what
      // painted the empty grey surface. The first-frame status
      // reveals it (OnPageMessage).
      m_surfaceVisible = false;
    }
  }
  if (stale) {
    player_log::Write("webvideo attach stale surface ignored");
    if (hideStale && setSurfaceVisible) setSurfaceVisible(false);
    return;
  }
  player_log::Write("webvideo attach");
  // Invisible before the core/page starts, unconditionally:
  // cover/lyrics/loading is what Davi sees until the page
  // reports its first frame at the flip position.
  if (setSurfaceVisible) setSurfaceVisible(false);
  StartCore(core);
}

void WebVideoEngine::Detach(
    webview2::CoreWebView2 const& core) {
  bool wasActive = false;
  {
    std::lock_guard lock(m_mutex);
    if (!SameCore(m_core, core)) return;
    wasActive = m_state.active;
    m_core = nullptr;
    m_dispatcher = nullptr;
    m_setSurfaceVisible = nullptr;
    m_attachedSurfaceGeneration = 0;
    m_surfaceVisible = false;
    m_coreReady = false;
    m_pageReady = false;
    m_pendingLoadJson.clear();
    m_currentLoadJson.clear();
    m_proxyUri.clear();
    m_headers.clear();
    m_localMediaPath.clear();
    m_localMediaSegment.clear();
    m_state = WebVideoState{};
    if (wasActive) {
      // Honest terminal state for the Load waiter and JS: an
      // empty state read as "not loaded, no error" and left
      // the queue waiting instead of restoring audio.
      m_state.errorCode = "WEBVIDEO_SURFACE_TORN_DOWN";
      m_state.error = "A superficie do videoclipe fechou; voltando ao audio.";
    }
    ++m_loadGeneration;
    m_loadSettled = true;
  }
  m_cv.notify_all();
  m_message.revoke();
  m_processFailed.revoke();
  m_navigation.revoke();
  m_navigationCompleted.revoke();
  m_domContentLoaded.revoke();
  m_newWindow.revoke();
  m_download.revoke();
  m_permission.revoke();
  m_resourceRequested.revoke();
  player_log::Write("webvideo detach");
  // JS must learn the surface is gone (restore audio / clear
  // the clip UI), not only the parked Load waiter.
  if (wasActive) Notify(false);
}

void WebVideoEngine::MarkCoreFailed(uint64_t surfaceGeneration) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    if (m_pendingSurfaceGeneration == surfaceGeneration) {
      m_pendingSurfaceGeneration = 0;
    } else if (m_pendingSurfaceGeneration != 0) {
      // A newer surface is already creating its core;
      // this stale failure must not settle its queued Load.
      player_log::Write("webvideo core failed stale surface ignored");
      return;
    }
    if (m_core &&
        m_attachedSurfaceGeneration != surfaceGeneration) {
      // A valid core from another surface is already
      // attached: this failure belongs to a different attempt
      // and must not poison the attached one (no coreFailed,
      // no Fail over its Load).
      player_log::Write("webvideo core failed attached surface kept");
      return;
    }
    m_coreFailed = true;
    // Settle under the same lock as the guards: FailLocked
    // settles/notifies a waiting Load and hides the surface;
    // with no Load waiting, m_coreFailed makes the next Load
    // reject immediately. Either way JS restores audio.
    generation = FailLocked(
        "WEBVIEW2_RUNTIME_MISSING",
        "O componente WebView2 nao abriu o videoclipe.");
  }
  player_log::Write("webvideo core failed hosting");
  NotifyFailure(generation);
}

void WebVideoEngine::SurfaceTornDown(uint64_t surfaceGeneration) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    if (m_pendingSurfaceGeneration == surfaceGeneration) {
      m_pendingSurfaceGeneration = 0;
    } else if (m_pendingSurfaceGeneration != 0) {
      // A newer surface is already creating its core;
      // the queued Load is waiting for that one, not this one.
      player_log::Write("webvideo teardown stale surface ignored");
      return;
    }
    if (m_core &&
        m_attachedSurfaceGeneration != surfaceGeneration) {
      // Another surface's (valid) core is attached and
      // serving; this torn-down attempt never owned it.
      player_log::Write("webvideo teardown attached surface kept");
      return;
    }
    m_surfaceVisible = false;
    if (m_loadSettled) return;
    // A Load is parked waiting for a core that will
    // never attach now: settle it immediately as an error so
    // JS restores audio, instead of the 10s+20s load timeout.
    // m_coreFailed stays clear: a remounted surface may serve
    // the next Load through the normal queued-load path.
    generation = FailLocked(
        "WEBVIDEO_SURFACE_TORN_DOWN",
        "A superficie do videoclipe fechou; voltando ao audio.");
  }
  player_log::Write("webvideo teardown settles waiting load");
  NotifyFailure(generation);
}

void WebVideoEngine::SetResizeMode(std::string mode) {
  {
    std::lock_guard lock(m_mutex);
    m_resizeMode = mode;
  }
  PostCommand("{\"type\":\"resizeMode\",\"resizeMode\":\"" +
              JsonEscape(mode) + "\"}");
}

void WebVideoEngine::StartCore(
    webview2::CoreWebView2 const& core) {
  try {
    if (!core) throw winrt::hresult_error(E_FAIL, L"no core");
    {
      std::lock_guard lock(m_mutex);
      if (!SameCore(m_core, core)) return;
    }
    ConfigureCore(core);
    {
      std::lock_guard lock(m_mutex);
      m_coreReady = true;
    }
    player_log::Write("webvideo core ready");
    auto folder = WritePageFiles();
    if (folder.empty()) {
      player_log::Write("webvideo page files failed");
      {
        std::lock_guard lock(m_mutex);
        m_coreFailed = true;
      }
      Fail("WEBVIDEO_PAGE_ERROR",
           "A pagina local do videoclipe nao foi preparada.");
      return;
    }
    // Deny: only navigation to the page host itself is served;
    // no other origin can read the page folder. The local remux
    // MP4 is not folder-mapped at all: ServeLocalMediaRequest
    // answers it natively (see there for why).
    core.SetVirtualHostNameToFolderMapping(
        L"lomatunes-video.local", winrt::hstring(folder),
        webview2::CoreWebView2HostResourceAccessKind::Deny);
    player_log::Write("webvideo navigate virtual-host");
    core.Navigate(winrt::hstring(L"https://lomatunes-video.local/index.html"));
  } catch (winrt::hresult_error const& error) {
    player_log::Write("webvideo core failed hr=" +
                      std::to_string(static_cast<int64_t>(error.code())));
    {
      std::lock_guard lock(m_mutex);
      m_coreFailed = true;
    }
    Fail("WEBVIEW2_RUNTIME_MISSING",
         "O componente WebView2 nao abriu o videoclipe.");
  } catch (...) {
    player_log::Write("webvideo core failed unknown");
    {
      std::lock_guard lock(m_mutex);
      m_coreFailed = true;
    }
    Fail("WEBVIEW2_RUNTIME_MISSING",
         "O componente WebView2 nao abriu o videoclipe.");
  }
}

void WebVideoEngine::ConfigureCore(webview2::CoreWebView2 const& core) {
  auto settings = core.Settings();
  settings.IsWebMessageEnabled(true);
  settings.IsScriptEnabled(true);
  settings.AreDevToolsEnabled(false);
  settings.IsStatusBarEnabled(false);
  settings.AreDefaultContextMenusEnabled(false);
  settings.IsZoomControlEnabled(false);
  settings.IsSwipeNavigationEnabled(false);
  settings.AreBrowserAcceleratorKeysEnabled(false);
  settings.IsGeneralAutofillEnabled(false);
  settings.IsPasswordAutosaveEnabled(false);

  // Every handler checks core identity: a stale core (detached
  // or replaced) must never settle/fail/serve the current
  // surface's load.
  auto isCurrentCore = [this, core] {
    std::lock_guard lock(m_mutex);
    return SameCore(m_core, core);
  };
  m_message = core.WebMessageReceived(
      winrt::auto_revoke,
      [this, isCurrentCore](
          webview2::CoreWebView2 const&,
          webview2::CoreWebView2WebMessageReceivedEventArgs const& args) {
        try {
          if (!isCurrentCore()) return;
          OnPageMessage(winrt::to_string(args.TryGetWebMessageAsString()));
        } catch (...) {
        }
      });
  // Renderer/GPU death is contained by Chromium process isolation:
  // report an error, JS restores audio, nothing else is touched.
  m_processFailed = core.ProcessFailed(
      winrt::auto_revoke,
      [this, core, isCurrentCore](
          webview2::CoreWebView2 const&,
          webview2::CoreWebView2ProcessFailedEventArgs const& args) {
        if (!isCurrentCore()) return;
        player_log::Write("webvideo process failed kind=" +
                          std::to_string(static_cast<int>(
                              args.ProcessFailedKind())));
        bool recover = false;
        {
          std::lock_guard lock(m_mutex);
          m_pageReady = false;
          m_pendingLoadJson.clear();
          // One recovery navigation per failure: a renderer
          // crash is recreated by navigating again, so the next
          // flip is not poisoned forever by m_coreFailed. The
          // page-ready handshake clears the failure; if the
          // browser process itself died, Navigate throws and
          // the failure stands.
          recover = !m_processRecoveryAttempted;
          m_processRecoveryAttempted = true;
          m_coreFailed = true;
        }
        // Fail() settles and notifies any Load waiter.
        Fail("WEBVIEW2_PROCESS_FAILED",
             "O processo do videoclipe falhou; voltando ao audio.");
        if (recover && isCurrentCore()) {
          try {
            core.Navigate(
                winrt::hstring(L"https://lomatunes-video.local/index.html"));
            player_log::Write("webvideo process recovery navigate");
          } catch (...) {
            player_log::Write("webvideo process recovery failed");
          }
        }
      });
  // The clip page never navigates anywhere.
  m_navigation = core.NavigationStarting(
      winrt::auto_revoke,
      [](webview2::CoreWebView2 const&,
         webview2::CoreWebView2NavigationStartingEventArgs const& args) {
        std::wstring uri(args.Uri());
        bool const local =
            uri.rfind(L"https://lomatunes-video.local/", 0) == 0 ||
            uri.rfind(L"about:", 0) == 0;
        player_log::Write(std::string("webvideo navigation starting local=") +
                          (local ? "1" : "0"));
        if (!local) args.Cancel(true);
      });
  m_navigationCompleted = core.NavigationCompleted(
      winrt::auto_revoke,
      [this, isCurrentCore](
          webview2::CoreWebView2 const&,
          webview2::CoreWebView2NavigationCompletedEventArgs const& args) {
        if (!isCurrentCore()) return;
        player_log::Write(
            std::string("webvideo navigation completed success=") +
            (args.IsSuccess() ? "1" : "0") + " webErrorStatus=" +
            std::to_string(static_cast<int>(args.WebErrorStatus())));
        bool pageReady = false;
        {
          std::lock_guard lock(m_mutex);
          pageReady = m_pageReady;
          if (!args.IsSuccess() && !pageReady) m_coreFailed = true;
        }
        if (!args.IsSuccess() && !pageReady) {
          Fail("WEBVIDEO_PAGE_ERROR",
               "A pagina local do videoclipe nao carregou.");
        }
      });
  m_domContentLoaded = core.DOMContentLoaded(
      winrt::auto_revoke,
      [](webview2::CoreWebView2 const&,
         webview2::CoreWebView2DOMContentLoadedEventArgs const&) {
        player_log::Write("webvideo dom content loaded");
      });
  m_newWindow = core.NewWindowRequested(
      winrt::auto_revoke,
      [](webview2::CoreWebView2 const&,
         webview2::CoreWebView2NewWindowRequestedEventArgs const& args) {
        args.Handled(true);
      });
  m_download = core.DownloadStarting(
      winrt::auto_revoke,
      [](webview2::CoreWebView2 const&,
         webview2::CoreWebView2DownloadStartingEventArgs const& args) {
        args.Cancel(true);
        args.Handled(true);
      });
  m_permission = core.PermissionRequested(
      winrt::auto_revoke,
      [](webview2::CoreWebView2 const&,
         webview2::CoreWebView2PermissionRequestedEventArgs const& args) {
        args.State(webview2::CoreWebView2PermissionState::Deny);
      });
  // Signed googlevideo URLs can be bound to the extraction client:
  // proxy MP4 requests natively (see ProxyMediaRequest) so the
  // allowlisted User-Agent/Referer/Origin reach the CDN exactly as
  // extracted, ranges are capped to bounded chunks, and the
  // synthesized response carries CORS from the start. Header
  // values are never logged. Local remux files pass here too and
  // are answered from disk by ServeLocalMediaRequest.
  core.AddWebResourceRequestedFilter(
      L"https://*.googlevideo.com/*",
      webview2::CoreWebView2WebResourceContext::All);
  core.AddWebResourceRequestedFilter(
      L"https://googlevideo.com/*",
      webview2::CoreWebView2WebResourceContext::All);
  core.AddWebResourceRequestedFilter(
      L"https://lomatunes-media.local/*",
      webview2::CoreWebView2WebResourceContext::All);
  m_resourceRequested = core.WebResourceRequested(
      winrt::auto_revoke,
      [this, isCurrentCore](
          webview2::CoreWebView2 const& sender,
          webview2::CoreWebView2WebResourceRequestedEventArgs const& args) {
        try {
          if (!isCurrentCore()) return;
          std::wstring uri(args.Request().Uri());
          std::vector<std::pair<std::wstring, std::wstring>> headers;
          winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{
              nullptr};
          uint64_t generation = 0;
          std::wstring localPath;
          std::string localSegment;
          std::string proxyUri;
          {
            std::lock_guard lock(m_mutex);
            headers = m_headers;
            dispatcher = m_dispatcher;
            generation = m_loadGeneration;
            localPath = m_localMediaPath;
            localSegment = m_localMediaSegment;
            proxyUri = m_proxyUri;
          }
          auto isCurrent = [this, generation] {
            std::lock_guard lock(m_mutex);
            return generation == m_loadGeneration && m_state.active;
          };
          std::wstring const localPrefix =
              L"https://lomatunes-media.local/";
          if (uri.rfind(localPrefix, 0) == 0) {
            // Only the exact segment resolved for this load is
            // readable; anything else on the host is a 404, never
            // another cache file and never a DNS lookup.
            std::string segment =
                winrt::to_string(winrt::hstring(uri.substr(localPrefix.size())));
            bool const matches =
                !localSegment.empty() && segment == localSegment;
            ServeLocalMediaRequest(
                sender.Environment(), args, args.GetDeferral(),
                dispatcher, std::move(localPath), matches, generation);
            return;
          }
          // Bound URI: only the exact signed URL resolved for
          // this load generation is fetched, with this load's
          // headers. A stale clip's request (or any other
          // googlevideo URL) is answered empty, never proxied.
          // Compare canonical forms: Chromium normalizes the
          // request URI (host case, percent-encoding), so an
          // exact string match could reject the very URL this
          // load resolved. Both sides go through Windows Uri;
          // any parse failure falls back to the exact match.
          bool boundUri = false;
          if (!proxyUri.empty()) {
            std::string const requestUri =
                winrt::to_string(winrt::hstring(uri));
            boundUri = requestUri == proxyUri;
            if (!boundUri) {
              try {
                boundUri =
                    winrt::to_string(winrt::Windows::Foundation::Uri(
                                         winrt::hstring(uri))
                                         .AbsoluteUri()) ==
                    winrt::to_string(
                        winrt::Windows::Foundation::Uri(
                            winrt::to_hstring(proxyUri))
                            .AbsoluteUri());
              } catch (...) {
              }
            }
          }
          if (!boundUri) {
            player_log::Write("webvideo proxy unbound request rejected");
            auto deferral = args.GetDeferral();
            streams::InMemoryRandomAccessStream empty;
            args.Response(sender.Environment().CreateWebResourceResponse(
                empty, 404, L"Not Found",
                winrt::hstring(L"Access-Control-Allow-Origin: *\n"
                               L"Content-Length: 0\n")));
            deferral.Complete();
            return;
          }
          ProxyMediaRequest(
              sender.Environment(), args, args.GetDeferral(), dispatcher,
              std::move(headers), generation,
              [this](int status, uint64_t proxyGeneration) {
                RecordProxyHttpStatus(status, proxyGeneration);
              },
              isCurrent);
        } catch (...) {
        }
      });
}

void WebVideoEngine::RecordProxyHttpStatus(int status,
                                           uint64_t generation) {
  std::lock_guard lock(m_mutex);
  if (generation != m_loadGeneration) return;
  m_lastProxyHttpStatus = status;
  m_lastProxyGeneration = generation;
}

void WebVideoEngine::OnPageMessage(std::string json) {
  JsonObject message;
  try {
    message = JsonObject::Parse(winrt::to_hstring(json));
  } catch (...) {
    return;
  }
  auto type = Str(message, L"type");
  if (type == "fullscreenkey") {
    // F11/Esc from inside the clip surface: the WinUI WebView2
    // element exposes no CoreWebView2Controller, so the page
    // forwards the key (auto-repeat filtered page-side) and the
    // window callback decides toggle vs exit-only.
    std::function<bool(bool)> callback;
    {
      std::lock_guard lock(m_mutex);
      callback = m_onFullscreenKey;
    }
    if (callback) callback(Bool(message, L"escape", false));
    return;
  }
  auto generation =
      static_cast<uint64_t>(Num(message, L"generation", 0));
  bool ended = false;
  bool settled = false;
  bool notify = false;
  bool collapse = false;
  bool reveal = false;
  std::string pendingLoad;
  {
    std::lock_guard lock(m_mutex);
    if (type == "ready") {
      // Page-ready is not media-ready: it only releases the one
      // queued load command. A ready stamped with a stale load
      // generation is dropped; the initial ready carries 0.
      if (generation != 0 && generation != m_loadGeneration) return;
      m_pageReady = true;
      m_coreReady = true;
      m_coreFailed = false;
      m_processRecoveryAttempted = false;
      player_log::Write("webvideo page ready");
      if (!m_pendingLoadJson.empty()) {
        pendingLoad = m_pendingLoadJson;
        m_pendingLoadJson.clear();
      }
      notify = true;
    } else if (type == "pageerror") {
      if (generation != 0 && generation != m_loadGeneration) return;
      if (!m_state.active) return;
      // Script failure before or during load: name only, never
      // the message (it can carry the stream URL).
      auto name = Str(message, L"name");
      if (name.size() > 40) name = name.substr(0, 40);
      player_log::Write("webvideo page error name=" + name);
      m_headers.clear();
      m_localMediaPath.clear();
      m_localMediaSegment.clear();
      m_proxyUri.clear();
      m_currentLoadJson.clear();
      m_state.active = false;
      m_state.loaded = false;
      m_state.firstFrameReady = false;
      m_state.playing = false;
      m_state.buffering = false;
      m_state.errorCode = "WEBVIDEO_PAGE_ERROR";
      m_state.error = "A pagina local do videoclipe falhou.";
      settled = true;
      notify = true;
      collapse = true;
    } else {
      // Stage/status/error are only meaningful for the current
      // load: stale generations (and anything after unload, when
      // active is false) must not touch state or settle a waiter.
      if (generation != m_loadGeneration || !m_state.active) return;
      if (type == "stage") {
        // Page stage evidence, sanitized to enum-like tokens: no
        // URL, no message text can reach the log through here.
        auto clean = [](std::string value) {
          if (value.size() > 48) value = value.substr(0, 48);
          for (auto& c : value) {
            bool const ok = (c >= 'a' && c <= 'z') ||
                            (c >= 'A' && c <= 'Z') ||
                            (c >= '0' && c <= '9') || c == '-' ||
                            c == '_' || c == '.';
            if (!ok) c = '_';
          }
          return value;
        };
        auto const stageName = Str(message, L"name");
        // seeked/playing repeat on every seek/resume; only the
        // first of each per load generation logs, or they evict
        // the bounded ring the stage evidence lives in. The
        // state handling below (play-rejected) is unaffected.
        bool logStage = true;
        if (stageName == "seeked" || stageName == "playing") {
          auto& loggedGeneration = stageName == "seeked"
                                       ? m_loggedSeekedGeneration
                                       : m_loggedPlayingGeneration;
          logStage = loggedGeneration != generation;
          loggedGeneration = generation;
        }
        std::string line = "webvideo stage=" + clean(stageName);
        auto detail = clean(Str(message, L"detail"));
        if (!detail.empty()) line += " detail=" + detail;
        for (auto key : {L"count", L"readyState", L"networkState",
                         L"httpStatus", L"positionMs", L"durationMs",
                         L"width", L"height"}) {
          if (message.HasKey(key)) {
            line += " " + winrt::to_string(key) + "=" +
                    std::to_string(static_cast<int64_t>(
                        Num(message, key, 0)));
          }
        }
        if (logStage) player_log::Write(line);
        if (stageName == "play-rejected") {
          // Optimistic playing (Play) is revoked honestly.
          m_state.playing = false;
          m_state.buffering = false;
          notify = true;
        } else {
          return;
        }
      } else if (type == "error") {
        m_headers.clear();
        m_localMediaPath.clear();
        m_localMediaSegment.clear();
        m_proxyUri.clear();
        m_currentLoadJson.clear();
        m_state.active = false;
        m_state.loaded = false;
        m_state.firstFrameReady = false;
        m_state.playing = false;
        m_state.buffering = false;
        m_state.errorCode = Str(message, L"code");
        if (m_state.errorCode.empty()) m_state.errorCode = "WEBVIDEO_ERROR";
        m_state.error = "O videoclipe nao carregou no WebView2.";
        m_state.httpStatus =
            static_cast<int>(Num(message, L"httpStatus", 0));
        // The element cannot see the HTTP status behind a failed
        // media fetch; the proxy recorded it for this generation.
        // 403/410 is an expired signed URL, whatever the element
        // called it; other statuses refine a network error.
        if (m_lastProxyGeneration == generation &&
            m_lastProxyHttpStatus >= 400) {
          if (m_lastProxyHttpStatus == 403 ||
              m_lastProxyHttpStatus == 410) {
            m_state.errorCode = "STREAM_URL_EXPIRED";
            m_state.error = "A URL do videoclipe expirou.";
          }
          if (m_state.httpStatus == 0) {
            m_state.httpStatus = m_lastProxyHttpStatus;
          }
        }
        settled = true;
        notify = true;
        collapse = true;
        player_log::Write("webvideo load error code=" + m_state.errorCode +
                          " httpStatus=" +
                          std::to_string(m_state.httpStatus));
      } else if (type == "status") {
        bool const wasLoaded = m_state.loaded;
        // loaded is canplay/readyState>=3 in the page (or the
        // seek-settled paused current-data settle), nothing
        // weaker; firstFrameReady is rVFC after the initial
        // seek settles (loadeddata fallback), never playing.
        // Both latch per load generation (WebVideoStatusLatch.h):
        // the application seek after the load gate drops
        // readyState to 2 and the page honestly reports
        // loaded:false for that instant, but the media is open
        // and buffering -- overwriting here made JS reject the
        // clip it had just loaded and fall back to audio
        // (Davi 0.4.29). Only the wholesale resets (Load, Attach
        // requeue, error, unload) clear them.
        auto const latch = web_video::LatchLoaded(
            {m_state.loaded, m_state.firstFrameReady},
            Bool(message, L"loaded", false),
            Bool(message, L"firstFrameReady", false));
        m_state.loaded = latch.loaded;
        m_state.firstFrameReady = latch.firstFrameReady;
        // The one reveal: surface stays invisible from Attach
        // and Load until the page proves a frame at the flip
        // position. Checked against the recorded flag so a
        // re-attached surface mid-clip reveals on its next
        // status instead of staying hidden.
        reveal = m_state.firstFrameReady && !m_surfaceVisible;
        m_state.playing = Bool(message, L"playing", false);
        m_state.buffering = Bool(message, L"buffering", false);
        m_state.ended = Bool(message, L"ended", false);
        m_state.positionMs = Num(message, L"positionMs", m_state.positionMs);
        m_state.durationMs = Num(message, L"durationMs", m_state.durationMs);
        m_state.volume = Num(message, L"volume", m_state.volume);
        m_state.muted = Bool(message, L"muted", m_state.muted);
        m_state.rate = Num(message, L"rate", m_state.rate);
        m_state.width = static_cast<int64_t>(Num(message, L"width", 0));
        m_state.height = static_cast<int64_t>(Num(message, L"height", 0));
        if (m_state.loaded && !wasLoaded) {
          m_state.error.clear();
          m_state.errorCode.clear();
          m_state.httpStatus = 0;
          settled = true;
          player_log::Write("webvideo loaded natural=" +
                            std::to_string(m_state.width) + "x" +
                            std::to_string(m_state.height) +
                            " durationMs=" +
                            std::to_string(static_cast<int64_t>(
                                m_state.durationMs)));
        }
        ended = m_state.ended;
        if (ended) {
          // Terminal: signed-URL headers/local binding do not
          // outlive the clip; replay goes through Load again.
          m_headers.clear();
          m_localMediaPath.clear();
          m_localMediaSegment.clear();
          m_proxyUri.clear();
          m_currentLoadJson.clear();
          m_state.playing = false;
          m_state.buffering = false;
        }
        notify = true;
      } else {
        return;
      }
    }
    if (settled) m_loadSettled = true;
  }
  // Notify outside the lock, always: a Load waiter parked on
  // page-ready or on settle must wake even when no load command
  // was queued (the old ready path returned under the lock and
  // never notified).
  if (notify || settled) m_cv.notify_all();
  if (!pendingLoad.empty()) {
    PostCommand(pendingLoad);
  }
  if (collapse) {
    PostCommand("{\"type\":\"unload\",\"generation\":" +
                std::to_string(generation) + "}");
    SetSurfaceVisible(false);
  }
  // Reveal before notifying JS: the frame is already there
  // when the loading overlay comes off, never a grey flash
  // between overlay removal and surface show.
  if (reveal) SetSurfaceVisible(true);
  if (notify) Notify(ended);
}

uint64_t WebVideoEngine::FailLocked(std::string code,
                                    std::string message,
                                    int httpStatus) {
  m_headers.clear();
  m_localMediaPath.clear();
  m_localMediaSegment.clear();
  m_proxyUri.clear();
  m_currentLoadJson.clear();
  m_state.active = false;
  // A queued load must never be released by a page-ready that
  // arrives after this failure (core creation is async,
  // so the page can become ready after the load already
  // failed or timed out).
  m_pendingLoadJson.clear();
  m_state.loaded = false;
  m_state.firstFrameReady = false;
  m_state.playing = false;
  m_state.buffering = false;
  m_state.errorCode = std::move(code);
  m_state.error = std::move(message);
  m_state.httpStatus = httpStatus;
  m_loadSettled = true;
  return m_loadGeneration;
}

void WebVideoEngine::NotifyFailure(uint64_t generation) {
  m_cv.notify_all();
  PostCommand("{\"type\":\"unload\",\"generation\":" +
              std::to_string(generation) + "}");
  SetSurfaceVisible(false);
  Notify(false);
}

void WebVideoEngine::Fail(std::string code, std::string message,
                          int httpStatus) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    generation = FailLocked(std::move(code), std::move(message),
                            httpStatus);
  }
  NotifyFailure(generation);
}

void WebVideoEngine::SetSurfaceVisible(bool visible) {
  // Davi 0.5.8: audio came back but the grey surface stayed. Hiding
  // is owned here, not only by React unmount: failure/unload set
  // the core invisible (transparent, not rendered) so
  // cover/lyrics show again with no grey residue, even if the
  // island outlives the component. The surface is invisible from
  // Attach and from every Load start; the only show is the
  // first-frame status in OnPageMessage, so the empty WebView2
  // can never paint grey while the clip seeks/buffers, whatever
  // the RN overlay layering does. The flag is recorded even with
  // no core yet (async creation); Attach forces invisible
  // regardless and the next first-frame status reveals.
  std::function<void(bool)> setVisible;
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  {
    std::lock_guard lock(m_mutex);
    m_surfaceVisible = visible;
    setVisible = m_setSurfaceVisible;
    dispatcher = m_dispatcher;
  }
  if (!setVisible) return;
  auto apply = [setVisible, visible] { setVisible(visible); };
  if (dispatcher && !dispatcher.HasThreadAccess()) {
    dispatcher.TryEnqueue(apply);
  } else {
    apply();
  }
  player_log::Write(std::string("webvideo surface visible=") +
                    (visible ? "1" : "0"));
}

void WebVideoEngine::PostCommand(std::string json) {
  webview2::CoreWebView2 core{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  {
    std::lock_guard lock(m_mutex);
    if (!m_coreReady || !m_pageReady || !m_core) return;
    core = m_core;
    dispatcher = m_dispatcher;
  }
  auto post = [core, json] {
    try {
      if (core) core.PostWebMessageAsJson(winrt::to_hstring(json));
    } catch (...) {
    }
  };
  if (dispatcher && !dispatcher.HasThreadAccess()) {
    dispatcher.TryEnqueue(post);
  } else {
    post();
  }
}

WebVideoState WebVideoEngine::Load(
    std::string uri,
    std::vector<std::pair<std::wstring, std::wstring>> headers,
    double positionMs, bool shouldPlay, double volume, bool muted,
    double rate, std::string title, std::string artist,
    std::string album, std::string artworkUrl) {
  auto const resolved = ResolveSource(uri);
  uint64_t generation;
  std::string resizeMode;
  bool pageReady = false;
  WebVideoState rejected;
  {
    std::lock_guard lock(m_mutex);
    generation = ++m_loadGeneration;
    m_loadSettled = false;
    m_pendingLoadJson.clear();
    m_currentLoadJson.clear();
    // Sanitized once here (allowlist/dedupe/CRLF) whatever the
    // caller passed; bound proxy URI only for a remote source.
    m_headers = http_range::SanitizeWebHeaders(headers);
    m_localMediaPath = resolved.mediaPath;
    m_localMediaSegment = resolved.mediaSegment;
    m_proxyUri = resolved.mediaPath.empty() ? resolved.pageUri : "";
    m_lastProxyHttpStatus = 0;
    m_lastProxyGeneration = 0;
    resizeMode = m_resizeMode;
    pageReady = m_pageReady;
    // Every load starts invisible, recorded under the lock so
    // an Attach racing this load cannot apply the previous
    // clip's visible=true to the empty new surface.
    m_surfaceVisible = false;
    m_state = WebVideoState{};
    m_state.active = true;
    m_state.buffering = true;
    m_state.positionMs = std::max(0.0, positionMs);
    m_state.volume = std::clamp(volume, 0.0, 1.0);
    m_state.muted = muted;
    m_state.rate = std::clamp(rate, 0.25, 4.0);
    if (!resolved.errorCode.empty() || m_coreFailed) {
      // Rejected loads retain nothing: no headers, no local
      // binding, no proxy URI for a stale request to use.
      m_headers.clear();
      m_localMediaPath.clear();
      m_localMediaSegment.clear();
      m_proxyUri.clear();
      m_state.active = false;
      m_state.buffering = false;
      if (!resolved.errorCode.empty()) {
        m_state.errorCode = resolved.errorCode;
        m_state.error = resolved.error;
      } else {
        m_state.errorCode = "WEBVIEW2_RUNTIME_MISSING";
        m_state.error = "O componente WebView2 nao abriu o videoclipe.";
      }
      m_loadSettled = true;
      rejected = m_state;
    }
  }
  if (!rejected.errorCode.empty()) {
    player_log::Write("webvideo load rejected code=" +
                      rejected.errorCode);
    PostCommand("{\"type\":\"unload\",\"generation\":" +
                std::to_string(generation) + "}");
    SetSurfaceVisible(false);
    return rejected;
  }
  std::string json = "{\"type\":\"load\",\"generation\":" +
                     std::to_string(generation) + ",\"uri\":\"" +
                     JsonEscape(resolved.pageUri) +
                     "\",\"positionMs\":" +
                     std::to_string(static_cast<int64_t>(positionMs)) +
                     ",\"shouldPlay\":" + (shouldPlay ? "true" : "false") +
                     ",\"volume\":" + std::to_string(volume) +
                     ",\"muted\":" + (muted ? "true" : "false") +
                     ",\"rate\":" + std::to_string(rate) +
                     ",\"resizeMode\":\"" + JsonEscape(resizeMode) +
                     "\",\"title\":\"" + JsonEscape(title) +
                     "\",\"artist\":\"" + JsonEscape(artist) +
                     "\",\"album\":\"" + JsonEscape(album) +
                     "\",\"artworkUrl\":\"" + JsonEscape(artworkUrl) +
                     "\"}";
  // Hide before the load command is queued/posted, and stay
  // hidden until the first-frame status reveals the surface:
  // showing at load start painted the grey empty WebView2
  // over/under the loading overlay while the clip buffered.
  SetSurfaceVisible(false);
  player_log::Write(
      std::string("webvideo load begin kind=") +
      (resolved.mediaPath.empty() ? "remote-mp4" : "local-mp4") +
      " generation=" + std::to_string(generation));
  {
    std::lock_guard lock(m_mutex);
    if (generation != m_loadGeneration) {
      WebVideoState superseded;
      superseded.errorCode = "WEBVIDEO_LOAD_SUPERSEDED";
      superseded.error = "O videoclipe foi substituido por outra faixa.";
      return superseded;
    }
    pageReady = m_pageReady;
    m_currentLoadJson = json;
    // Exactly one delivery: post now when the page is ready, or
    // queue for the ready handler to post once. Never both.
    if (!pageReady) m_pendingLoadJson = json;
  }
  if (pageReady) {
    // The local file (if any) was recorded under the lock above,
    // before the page can set its src, so the intercepted media
    // request always resolves against this load's file.
    PostCommand(json);
  }
  // Bounded wait for canplay/error. Two phases: first-flip core
  // + page creation, then the media itself. Total stays under
  // the JS 35s bridge guard. Timeout is an error, never a retry
  // loop: JS restores audio, same containment as 0.5.7.
  std::unique_lock lock(m_mutex);
  m_cv.wait_for(lock, std::chrono::seconds(10), [this, generation] {
    return m_pageReady || m_loadSettled || generation != m_loadGeneration;
  });
  bool settled = m_cv.wait_for(lock, std::chrono::seconds(20),
                              [this, generation] {
                                return m_loadSettled ||
                                       generation != m_loadGeneration;
                              });
  if (!settled && generation == m_loadGeneration) {
    m_state.loaded = false;
    m_state.firstFrameReady = false;
    m_state.buffering = false;
    if (m_lastProxyGeneration == generation &&
        (m_lastProxyHttpStatus == 403 || m_lastProxyHttpStatus == 410)) {
      m_state.errorCode = "STREAM_URL_EXPIRED";
      m_state.error = "A URL do videoclipe expirou.";
      m_state.httpStatus = m_lastProxyHttpStatus;
    } else {
      m_state.errorCode = "WEBVIDEO_LOAD_TIMEOUT";
      m_state.error = "O videoclipe demorou demais para abrir.";
      if (m_lastProxyGeneration == generation &&
          m_lastProxyHttpStatus >= 400) {
        m_state.httpStatus = m_lastProxyHttpStatus;
      }
    }
    m_loadSettled = true;
    m_pendingLoadJson.clear();
    m_currentLoadJson.clear();
    m_headers.clear();
    m_localMediaPath.clear();
    m_localMediaSegment.clear();
    m_proxyUri.clear();
    m_state.active = false;
    player_log::Write("webvideo load timeout generation=" +
                      std::to_string(generation) + " coreReady=" +
                      (m_coreReady ? "1" : "0") + " pageReady=" +
                      (m_pageReady ? "1" : "0"));
    lock.unlock();
    PostCommand("{\"type\":\"unload\",\"generation\":" +
                std::to_string(generation) + "}");
    SetSurfaceVisible(false);
    lock.lock();
  }
  if (generation != m_loadGeneration) {
    // Superseded while parked: never hand the caller the new
    // clip's state as if it were this load's result.
    WebVideoState superseded;
    superseded.errorCode = "WEBVIDEO_LOAD_SUPERSEDED";
    superseded.error = "O videoclipe foi substituido por outra faixa.";
    return superseded;
  }
  return m_state;
}

void WebVideoEngine::SetFullscreenKeyCallback(
    std::function<bool(bool)> callback) {
  std::lock_guard lock(m_mutex);
  m_onFullscreenKey = std::move(callback);
}

void WebVideoEngine::CancelPendingLoad() {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    if (m_loadSettled && !m_state.active) return;
    generation = ++m_loadGeneration;
    m_loadSettled = true;
    m_pendingLoadJson.clear();
    m_currentLoadJson.clear();
    m_headers.clear();
    m_localMediaPath.clear();
    m_localMediaSegment.clear();
    m_proxyUri.clear();
    m_state = WebVideoState{};
    m_state.errorCode = "WEBVIDEO_LOAD_SUPERSEDED";
    m_state.error = "O videoclipe foi substituido por outra faixa.";
  }
  m_cv.notify_all();
  PostCommand("{\"type\":\"unload\",\"generation\":" +
              std::to_string(generation) + "}");
  SetSurfaceVisible(false);
}

void WebVideoEngine::Play() {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    if (m_state.ended || !m_state.active) return;
    // Honest immediate state: a loaded clip reports playing
    // (revoked by play-rejected/pause/error from the page); a
    // still-loading clip reports buffering, never playing.
    if (m_state.loaded) {
      m_state.playing = true;
      m_state.buffering = false;
    } else {
      m_state.playing = false;
      m_state.buffering = true;
    }
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"play\",\"generation\":" +
              std::to_string(generation) + "}");
}
void WebVideoEngine::Pause() {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.playing = false;
    m_state.buffering = false;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"pause\",\"generation\":" +
              std::to_string(generation) + "}");
}
void WebVideoEngine::Stop() {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.ended = false;
    m_state.playing = false;
    m_state.buffering = false;
    m_state.positionMs = 0;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"stop\",\"generation\":" +
              std::to_string(generation) + "}");
}
void WebVideoEngine::Unload() {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    generation = ++m_loadGeneration;
    m_loadSettled = true;
    m_pendingLoadJson.clear();
    m_currentLoadJson.clear();
    m_headers.clear();
    m_proxyUri.clear();
    m_localMediaPath.clear();
    m_localMediaSegment.clear();
    m_state = WebVideoState{};
  }
  m_cv.notify_all();
  PostCommand("{\"type\":\"unload\",\"generation\":" +
              std::to_string(generation) + "}");
  SetSurfaceVisible(false);
}
void WebVideoEngine::SeekTo(double positionMs) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.positionMs = std::max(0.0, positionMs);
    if (m_state.durationMs <= 0 ||
        positionMs < m_state.durationMs - 350) {
      m_state.ended = false;
    }
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"seek\",\"generation\":" +
              std::to_string(generation) + ",\"positionMs\":" +
              std::to_string(static_cast<int64_t>(positionMs)) + "}");
}
void WebVideoEngine::SetVolume(double volume) {
  volume = std::clamp(volume, 0.0, 1.0);
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.volume = volume;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"volume\",\"generation\":" +
              std::to_string(generation) + ",\"volume\":" +
              std::to_string(volume) + "}");
}
void WebVideoEngine::SetMuted(bool muted) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.muted = muted;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"muted\",\"generation\":" +
              std::to_string(generation) + ",\"muted\":" +
              (muted ? "true" : "false") + "}");
}
void WebVideoEngine::SetRate(double rate) {
  rate = std::clamp(rate, 0.25, 4.0);
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.rate = rate;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"rate\",\"generation\":" +
              std::to_string(generation) + ",\"rate\":" +
              std::to_string(rate) + "}");
}
void WebVideoEngine::ReportError(std::string code, std::string message) {
  Fail(std::move(code), std::move(message));
}
WebVideoState WebVideoEngine::State() {
  std::lock_guard lock(m_mutex);
  return m_state;
}

}  // namespace lomatunes
