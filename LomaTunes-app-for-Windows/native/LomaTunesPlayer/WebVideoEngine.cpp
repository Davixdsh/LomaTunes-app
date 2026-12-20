#include "pch.h"
#include "WebVideoEngine.h"
#include "PlayerLog.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.System.Threading.h>
#include <winrt/Windows.Web.Http.h>
#include <winrt/Windows.Web.Http.Headers.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cwctype>
#include <thread>

using namespace winrt::Windows::Data::Json;
namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

namespace lomatunes {
namespace {

// Vendored hls.js 1.5.20 (Apache-2.0, HLS_JS_LICENSE), embedded so
// the clip page works offline and never loads remote script.
const unsigned char kHlsJs[] = {
#include "HlsJs.inc"
};

// Local clip page: one <video>, our commands in, status out via
// chrome.webview messages. No controls of its own (the approved RN
// HUD stays on top), no navigation, object-fit mirrors ResizeMode.
const char* kPageTail = R"PAGE(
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
  var hls=null, generation=0, lastPost=0, waitingLogged=0, firstFrame=false;
  function post(obj){ obj.generation=generation;
    try{ chrome.webview.postMessage(JSON.stringify(obj)); }catch(e){} }
  function state(extra){
    var o={type:'status',loaded:v.readyState>=3,firstFrameReady:firstFrame,playing:!v.paused&&!v.ended,
      buffering:v.readyState<3&&!v.paused,ended:v.ended,
      positionMs:Math.round((v.currentTime||0)*1000),
      durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0,
      volume:v.volume,muted:v.muted,rate:v.playbackRate,
      width:v.videoWidth||0,height:v.videoHeight||0};
    if(extra) for(var k in extra) o[k]=extra[k];
    post(o);
  }
  function stage(name,extra){ var o={type:'stage',name:name};
    if(extra) for(var k in extra) o[k]=extra[k]; post(o); }
  function fail(code,http){ destroyHls(); v.pause(); v.removeAttribute('src'); v.load(); post({type:'error',code:code,httpStatus:http||0}); }
  function destroyHls(){ if(hls){ try{hls.destroy();}catch(e){} hls=null; } }
  // Davi 0.6.1: media-attached, master manifest proxied 200 in
  // ~1.9s, then no manifest-parsed and no segment; hls.js timed
  // the loader out at 15s, refetched the same master, and the
  // native timeout killed the flip. The synthesized
  // WebResourceRequested response never completed in the page
  // (same delivery since the proxy landed in 0.6.0, never once
  // parsed), so XHR/fetch + CORS + stream delivery is the broken
  // layer, not the CDN, codec or start position. Adaptive loads
  // therefore bypass that layer entirely: a custom hls.js loader
  // asks the native side over the webview message bridge, native
  // fetches with the allowlisted headers (manifest, variant,
  // init and media segments, ranges included) and returns the
  // bytes base64 in bounded chunks. No cross-origin request is
  // made by the page at all, so CORS/preflight/synthesized-stream
  // siblings cannot recur on this path. The proxy stays only for
  // the progressive <video src> fallback.
  var pendingFetches={}, fetchSeq=0, bridgeLoads=0;
  function b64ToBytes(b64){
    var bin=atob(b64||''), out=new Uint8Array(bin.length);
    for(var i=0;i<bin.length;i++) out[i]=bin.charCodeAt(i);
    return out;
  }
  function BridgeLoader(config){
    this.config=config||{};
    this.context=null; this.callbacks=null; this.id=0;
    this.timer=0; this.settled=false;
    // LoadStats shape hls.js 1.5 reads (plus legacy aliases).
    this.stats={aborted:false,loaded:0,total:0,retry:0,chunkCount:0,
      bwEstimate:0,trequest:0,tfirst:0,tload:0,
      loading:{start:0,first:0,end:0},parsing:{start:0,end:0},
      buffering:{start:0,first:0,end:0}};
  }
  BridgeLoader.prototype.load=function(context,config,callbacks){
    this.context=context; this.callbacks=callbacks;
    var now=performance.now();
    this.stats.loading.start=now; this.stats.trequest=now;
    var id=++fetchSeq; this.id=id;
    pendingFetches[id]={loader:this,context:context,
      callbacks:callbacks,chunks:[],received:0,total:-1,status:0};
    bridgeLoads++;
    if(bridgeLoads<=3) stage('bridge-load',{count:bridgeLoads});
    var timeout=(config&&config.timeout)||30000;
    var self=this;
    this.timer=setTimeout(function(){
      if(self.settled) return;
      self.settled=true; delete pendingFetches[id];
      stage('bridge-timeout',{httpStatus:0});
      callbacks.onTimeout(self.stats,context,null);
    },timeout);
    post({type:'fetch',id:id,url:context.url,
      rangeStart:(typeof context.rangeStart==='number'?
        context.rangeStart:-1),
      rangeEnd:(typeof context.rangeEnd==='number'?
        context.rangeEnd:-1)});
  };
  BridgeLoader.prototype.abort=function(){
    if(this.timer) clearTimeout(this.timer);
    if(this.id) delete pendingFetches[this.id];
    if(!this.settled){
      this.settled=true; this.stats.aborted=true;
      if(this.callbacks&&this.callbacks.onAbort)
        this.callbacks.onAbort(this.stats,this.context,null);
    }
  };
  BridgeLoader.prototype.destroy=function(){
    if(this.timer) clearTimeout(this.timer);
    if(this.id) delete pendingFetches[this.id];
    this.settled=true; this.callbacks=null;
  };
  function handleFetchChunk(msg){
    var p=pendingFetches[msg.id];
    if(!p||p.loader.settled) return;
    var loader=p.loader;
    if(msg.error||(msg.status&&msg.status>=400)){
      loader.settled=true;
      if(loader.timer) clearTimeout(loader.timer);
      delete pendingFetches[msg.id];
      stage('bridge-error',{httpStatus:msg.status||0});
      p.callbacks.onError({code:msg.status||0,text:'bridge'},
        p.context,null);
      return;
    }
    if(p.total<0){
      p.total=msg.total||1; p.status=msg.status||200;
      loader.stats.loading.first=Math.max(performance.now(),
        loader.stats.loading.start);
      loader.stats.tfirst=loader.stats.loading.first;
    }
    if(!p.chunks[msg.seq]){
      p.chunks[msg.seq]=b64ToBytes(msg.data);
      p.received++;
    }
    if(p.received<p.total) return;
    loader.settled=true;
    if(loader.timer) clearTimeout(loader.timer);
    delete pendingFetches[msg.id];
    var len=0,i;
    for(i=0;i<p.total;i++) len+=p.chunks[i].length;
    var bytes=new Uint8Array(len), off=0;
    for(i=0;i<p.total;i++){ bytes.set(p.chunks[i],off);
      off+=p.chunks[i].length; }
    var now=performance.now();
    loader.stats.loading.end=Math.max(now,loader.stats.loading.first);
    loader.stats.tload=loader.stats.loading.end;
    loader.stats.loaded=len; loader.stats.total=len;
    loader.stats.chunkCount=p.total;
    var data=p.context.responseType==='arraybuffer'?bytes.buffer:
      new TextDecoder('utf-8').decode(bytes);
    p.callbacks.onSuccess({url:p.context.url,data:data},
      loader.stats,p.context,null);
  }
  function markFirstFrame(){
    if(firstFrame) return;
    firstFrame=true;
    stage('first-frame',{readyState:v.readyState});
    state();
  }
  function load(msg){
    pendingFetches={}; bridgeLoads=0; firstFrame=false;
    generation=msg.generation||0; waitingLogged=0;
    destroyHls();
    v.pause(); v.removeAttribute('src'); v.load();
    v.volume=msg.volume; v.muted=!!msg.muted; v.playbackRate=msg.rate||1;
    v.style.objectFit=msg.resizeMode==='cover'?'cover':
      msg.resizeMode==='stretch'?'fill':'contain';
    var startAt=Math.max(0,(msg.positionMs||0)/1000);
    function tryPlay(){
      if(!msg.shouldPlay||v.ended) return;
      var p=v.play();
      if(p) p.catch(function(e){
        stage('play-rejected',{detail:(e&&e.name)||'Error'});
      });
    }
    // Davi 0.6.0: master manifest proxied 200, then silence until
    // the load timeout. The old path seeked+played on
    // MANIFEST_PARSED, before any buffer existed, and never
    // retried play (seeked latch), so a stalled start had no
    // second chance and no log. Position now goes through
    // hls.js startPosition (fragments load at the flip point,
    // not from zero), play is attempted on loadedmetadata and
    // again on canplay, and every stage posts a safe log line.
    v.onloadedmetadata=function(){
      stage('loadedmetadata',{positionMs:Math.round((v.currentTime||0)*1000),
        durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0});
      if(!msg.adaptive&&startAt>0&&isFinite(v.duration)&&
         startAt<v.duration-0.35&&Math.abs(v.currentTime-startAt)>0.35){
        try{v.currentTime=startAt;}catch(e){}
      }
      tryPlay(); state();
    };
    v.oncanplay=function(){
      stage('canplay',{readyState:v.readyState});
      if(msg.shouldPlay&&v.paused&&!v.ended) tryPlay();
      state();
    };
    if(msg.adaptive){
      if(window.Hls&&Hls.isSupported()){
        var recovered={network:false,media:false};
        var frags=0;
        // Worker off: the transmux worker is a blob script, one
        // more silent-stall surface inside WebView2, and YouTube
        // HLS is already fragmented MP4 (near-passthrough), so
        // main-thread transmux costs little.
        hls=new Hls({capLevelToPlayerSize:false,maxBufferLength:30,
          backBufferLength:30,enableWorker:false,loader:BridgeLoader,
          startPosition:startAt>0.35?startAt:-1,
          manifestLoadingTimeOut:15000,levelLoadingTimeOut:15000,
          fragLoadingTimeOut:20000,fragLoadingMaxRetry:2,
          levelLoadingMaxRetry:2,manifestLoadingMaxRetry:1});
        hls.on(Hls.Events.MEDIA_ATTACHED,function(){
          stage('media-attached');
          hls.loadSource(msg.uri);
        });
        hls.on(Hls.Events.MANIFEST_PARSED,function(ev,data){
          // Containment cap kept: highest variant at or below
          // 720p. Cap only: forcing currentLevel here flushed
          // the start before any fragment existed.
          var best=-1;
          (data.levels||[]).forEach(function(level,i){
            if(level.height&&level.height<=720&&
               (best<0||level.height>data.levels[best].height)) best=i;
          });
          if(best>=0) hls.autoLevelCapping=best;
          stage('manifest-parsed',{levels:(data.levels||[]).length,
            capHeight:best>=0?data.levels[best].height:0});
        });
        hls.on(Hls.Events.LEVEL_LOADED,function(ev,data){
          stage('level-loaded',{live:!!(data&&data.details&&data.details.live),
            fragments:(data&&data.details&&data.details.fragments||[]).length});
        });
        hls.on(Hls.Events.FRAG_LOADED,function(){
          frags++;
          if(frags<=3) stage('frag-loaded',{count:frags});
        });
        hls.on(Hls.Events.BUFFER_APPENDED,function(){
          if(frags<=3) stage('buffer-appended',{count:frags});
        });
        hls.on(Hls.Events.ERROR,function(ev,data){
          if(!data) return;
          var http=(data.response&&data.response.code)||0;
          // details/type are hls.js enums, never URLs.
          stage('hls-error',{detail:String(data.details||''),
            fatal:!!data.fatal,httpStatus:http});
          if(!data.fatal) return;
          if(http===403||http===410){ fail('STREAM_URL_EXPIRED',http); return; }
          // One bounded recovery per class inside the same
          // attempt; the native timeout still bounds the flip.
          if(data.type===Hls.ErrorTypes.NETWORK_ERROR&&!recovered.network){
            recovered.network=true;
            setTimeout(function(){ if(hls) hls.startLoad(); },500);
            return;
          }
          if(data.type===Hls.ErrorTypes.MEDIA_ERROR&&!recovered.media){
            recovered.media=true;
            try{ hls.recoverMediaError(); return; }catch(e){}
          }
          fail(data.type===Hls.ErrorTypes.NETWORK_ERROR?
            'WEBVIDEO_NETWORK_ERROR':'WEBVIDEO_DECODE_ERROR',http);
        });
        hls.attachMedia(v);
      }else if(v.canPlayType('application/vnd.apple.mpegurl')){
        v.src=msg.uri;
      }else{
        fail('WEBVIDEO_MSE_UNSUPPORTED',0);
      }
    }else{
      v.src=msg.uri;
    }
  }
  v.addEventListener('waiting',function(){ if(waitingLogged<3){ waitingLogged++; stage('waiting',{readyState:v.readyState}); } });
  v.addEventListener('loadeddata',function(){ markFirstFrame(); });
  v.addEventListener('playing',function(){ markFirstFrame(); state(); });
  if(v.requestVideoFrameCallback){
    var watchFrame=function(){ if(firstFrame) return;
      v.requestVideoFrameCallback(function(){ markFirstFrame(); }); };
    v.addEventListener('loadedmetadata',watchFrame);
  }
  v.addEventListener('pause',function(){ state(); });
  v.addEventListener('seeked',function(){ state(); });
  v.addEventListener('durationchange',function(){ state(); });
  v.addEventListener('volumechange',function(){ state(); });
  v.addEventListener('ratechange',function(){ state(); });
  v.addEventListener('ended',function(){ state({ended:true}); });
  v.addEventListener('timeupdate',function(){
    var now=Date.now();
    if(now-lastPost>=250){ lastPost=now; state(); }
  });
  v.addEventListener('error',function(){
    var code=v.error?v.error.code:0;
    stage('element-error',{detail:'code'+code});
    // With hls.js driving MSE, the element error is a symptom;
    // the hls ERROR handler decides (and can recover). Only a
    // progressive source fails straight from the element.
    if(hls) return;
    fail(code===4?'WEBVIDEO_DECODE_ERROR':'WEBVIDEO_NETWORK_ERROR',0);
  },true);
  chrome.webview.addEventListener('message',function(ev){
    var msg=ev.data;
    if(typeof msg==='string'){ try{msg=JSON.parse(msg);}catch(e){return;} }
    if(!msg||!msg.type) return;
    if(msg.type==='fetch-chunk'){ handleFetchChunk(msg); return; }
    if(msg.type==='load'){ load(msg); return; }
    if(msg.generation&&msg.generation!==generation) return;
    switch(msg.type){
      case 'play': var p=v.play(); if(p) p.catch(function(){}); break;
      case 'pause': v.pause(); break;
      case 'stop': v.pause(); try{v.currentTime=0;}catch(e){} state(); break;
      case 'unload': pendingFetches={}; destroyHls(); v.pause();
        v.removeAttribute('src'); v.load(); break;
      case 'seek': try{v.currentTime=Math.max(0,msg.positionMs/1000);}catch(e){}
        state(); break;
      case 'volume': v.volume=msg.volume; break;
      case 'muted': v.muted=!!msg.muted; break;
      case 'rate': v.playbackRate=msg.rate; break;
      case 'resizeMode':
        v.style.objectFit=msg.resizeMode==='cover'?'cover':
          msg.resizeMode==='stretch'?'fill':'contain'; break;
    }
  });
  post({type:'ready'});
})();
</script>
</body>
</html>
)PAGE";

// Davi 0.5.8: core ready, page ready never came, load timed out.
// The page was one ~415 KB inline-string document with hls.js
// inline. Serve it instead from a virtual host mapped to a local
// folder (index.html + hls.min.js written from the embedded bytes):
// a real https origin for MSE/CORS, no giant inline document, and
// navigation/DOM/error stages each loggable. The error hook is
// installed before hls.js so a script failure reports itself
// (name only, never message/URL) instead of a silent timeout.
std::string PageHtml() {
  std::string html =
      "<!DOCTYPE html><html><head><meta charset=\"utf-8\">"
      "<meta name=\"viewport\" content=\"width=device-width,"
      "initial-scale=1\"><script>"
      "window.__lomaPost=function(o){try{chrome.webview.postMessage("
      "JSON.stringify(o));}catch(e){}};"
      "window.addEventListener('error',function(e){"
      "window.__lomaPost({type:'pageerror',code:'WEBVIDEO_PAGE_ERROR',"
      "name:(e&&e.error&&e.error.name)||'Error'});});"
      "window.addEventListener('unhandledrejection',function(e){"
      "window.__lomaPost({type:'pageerror',code:'WEBVIDEO_PAGE_ERROR',"
      "name:(e&&e.reason&&e.reason.name)||'Rejection'});});"
      "</script><script src=\"hls.min.js\"></script>";
  html += kPageTail;
  return html;
}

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

// Returns the page folder, or empty on failure.
std::wstring WritePageFiles() {
  wchar_t localAppData[MAX_PATH]{};
  if (!GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH)) {
    return {};
  }
  std::wstring base = std::wstring(localAppData) + L"\\LomaTunes";
  std::wstring folder = base + L"\\webview2-video-page";
  CreateDirectoryW(base.c_str(), nullptr);
  CreateDirectoryW(folder.c_str(), nullptr);
  auto html = PageHtml();
  if (!WriteFileBytes(folder + L"\\index.html", html.data(), html.size())) {
    return {};
  }
  if (!WriteFileBytes(folder + L"\\hls.min.js", kHlsJs, sizeof(kHlsJs))) {
    return {};
  }
  return folder;
}

// Davi 0.5.9: page ready, navigation completed, then the HLS
// fetch died in ~1.5s as WEBVIDEO_NETWORK_ERROR httpStatus=0.
// Appending Access-Control-Allow-Origin in
// WebResourceResponseReceived is too late: that event only
// observes the response, Chromium's CORS check on the
// cross-origin fetch from https://lomatunes-video.local has
// already failed (and a Range preflight to googlevideo fails
// the same way). So media requests are proxied here instead:
// intercepted in WebResourceRequested, fetched natively with
// the extraction client's allowlisted headers (signed URLs can
// be bound to them) plus the page's Range, and answered with a
// synthesized response that carries CORS from the start. Only
// *.googlevideo.com is intercepted (the filter below); the URL
// and header values are never logged, only kind/status/bytes.
namespace http = winrt::Windows::Web::Http;
namespace streams = winrt::Windows::Storage::Streams;

// One shared client for proxy + bridge fetches: a fresh HttpClient
// per segment paid a new TLS handshake to the CDN every fragment.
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

std::string Base64Encode(const uint8_t* data, size_t size) {
  static const char* table =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((size + 2) / 3) * 4);
  for (size_t i = 0; i < size; i += 3) {
    uint32_t value = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < size) value |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < size) value |= data[i + 2];
    out += table[(value >> 18) & 63];
    out += table[(value >> 12) & 63];
    out += i + 1 < size ? table[(value >> 6) & 63] : '=';
    out += i + 2 < size ? table[value & 63] : '=';
  }
  return out;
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
    std::vector<std::pair<std::wstring, std::wstring>> headers) {
  // Everything read from the event args happens here, on the UI
  // STA that raised the event. The fetch and the response stream
  // are then built on a background thread (Microsoft: the content
  // stream "should be agile or be created from a background
  // thread"; WebView2 reads it from a background thread, and a
  // UI-STA stream can stall that read -- Davi 0.6.1's manifest
  // response never completed in the page). Setting the response
  // and completing the deferral resume on the UI thread.
  std::wstring uri(args.Request().Uri());
  std::wstring method(args.Request().Method());
  std::wstring range;
  try {
    range = std::wstring(args.Request().Headers().GetHeader(L"Range"));
  } catch (...) {
  }
  bool const manifest = uri.find(L".m3u8") != std::wstring::npos ||
                        uri.find(L"/api/manifest/") != std::wstring::npos;
  const char* kind = manifest ? "manifest" : "media";
  auto respond = [&](streams::IRandomAccessStream const& stream, int status,
                     winrt::hstring const& reason,
                     std::wstring const& responseHeaders) {
    args.Response(environment.CreateWebResourceResponse(
        stream, status, reason, winrt::hstring(responseHeaders)));
  };
  try {
    if (method == L"OPTIONS") {
      // CORS preflight (Range requests): answer locally. Header
      // lines are newline-delimited, as documented/sampled; the
      // old CRLF form left a stray \r in every value.
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 204, L"No Content",
              L"Access-Control-Allow-Origin: *\n"
              L"Access-Control-Allow-Methods: GET, HEAD, OPTIONS\n"
              L"Access-Control-Allow-Headers: Range\n"
              L"Access-Control-Max-Age: 86400\n");
      deferral.Complete();
      co_return;
    }
    co_await winrt::resume_background();
    http::HttpRequestMessage request(
        method == L"HEAD" ? http::HttpMethod::Head() : http::HttpMethod::Get(),
        winrt::Windows::Foundation::Uri(winrt::hstring(uri)));
    for (auto const& header : headers) {
      request.Headers().TryAppendWithoutValidation(
          winrt::hstring(header.first), winrt::hstring(header.second));
    }
    if (!range.empty()) {
      request.Headers().TryAppendWithoutValidation(
          L"Range", winrt::hstring(range));
    }
    auto const started = std::chrono::steady_clock::now();
    auto response = co_await SharedHttpClient().SendRequestAsync(
        request, http::HttpCompletionOption::ResponseHeadersRead);
    int const status = static_cast<int>(response.StatusCode());
    streams::IBuffer buffer{nullptr};
    if (method != L"HEAD") {
      buffer = co_await response.Content().ReadAsBufferAsync();
    }
    auto const elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                               std::chrono::steady_clock::now() - started)
                               .count();
    std::wstring responseHeaders =
        L"Access-Control-Allow-Origin: *\n"
        L"Access-Control-Expose-Headers: Content-Length, "
        L"Content-Range, Accept-Ranges\n"
        L"Accept-Ranges: bytes\n";
    // Content-Length always: the synthesized response otherwise
    // leaves Chromium guessing the fragment size. Manifest and
    // segment types are pinned when the CDN omits or genericizes
    // them, so hls.js/MSE never sniff a wrong type.
    responseHeaders += L"Content-Length: " +
                       std::to_wstring(buffer ? buffer.Length() : 0) +
                       L"\n";
    std::wstring contentType;
    try {
      auto parsed = response.Content().Headers().ContentType();
      if (parsed) contentType = std::wstring(parsed.ToString());
    } catch (...) {
    }
    bool const genericType =
        contentType.empty() ||
        contentType.find(L"octet-stream") != std::wstring::npos ||
        contentType.find(L"text/plain") != std::wstring::npos;
    if (manifest && genericType) {
      contentType = L"application/vnd.apple.mpegurl";
    } else if (!manifest && genericType) {
      contentType = L"video/mp4";
    }
    if (!contentType.empty()) {
      responseHeaders += L"Content-Type: " + contentType + L"\n";
    }
    try {
      auto contentRange = response.Content().Headers().ContentRange();
      if (contentRange) {
        responseHeaders += L"Content-Range: " +
                           std::wstring(contentRange.ToString()) + L"\n";
      }
    } catch (...) {
    }
    streams::InMemoryRandomAccessStream stream;
    if (buffer && buffer.Length() > 0) {
      streams::DataWriter writer(stream);
      writer.WriteBuffer(buffer);
      co_await writer.StoreAsync();
      co_await writer.FlushAsync();
      writer.DetachStream();
      stream.Seek(0);
    }
    uint64_t const streamBytes = stream.Size();
    if (dispatcher) co_await winrt::resume_foreground(dispatcher);
    respond(stream, status, response.ReasonPhrase(), responseHeaders);
    // Davi 0.6.0: media success was silent, so the log could not
    // tell "no segment requested" from "segments fine, MSE
    // stalled". Log every manifest, the first media responses of
    // the process, and any failure/empty body, with elapsed time.
    static std::atomic<int> mediaLogged{0};
    bool const logMedia =
        !manifest && (status >= 400 || !buffer || buffer.Length() == 0 ||
                      mediaLogged.fetch_add(1) < 6);
    if (manifest || logMedia) {
      player_log::Write(std::string("webvideo proxy kind=") + kind +
                        " status=" + std::to_string(status) + " bytes=" +
                        std::to_string(buffer ? buffer.Length() : 0) +
                        " streamBytes=" + std::to_string(streamBytes) +
                        " elapsedMs=" + std::to_string(elapsedMs));
    }
  } catch (...) {
    player_log::Write(std::string("webvideo proxy error kind=") + kind);
    try {
      if (dispatcher) co_await winrt::resume_foreground(dispatcher);
      streams::InMemoryRandomAccessStream empty;
      respond(empty, 502, L"Bad Gateway",
              L"Access-Control-Allow-Origin: *\n");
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

bool SameControl(
    winrt::Microsoft::UI::Xaml::Controls::WebView2 const& a,
    winrt::Microsoft::UI::Xaml::Controls::WebView2 const& b) {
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

void WebVideoEngine::Attach(
    winrt::Microsoft::UI::Xaml::Controls::WebView2 const& control,
    winrt::Microsoft::UI::Dispatching::DispatcherQueue const& dispatcher) {
  {
    std::lock_guard lock(m_mutex);
    if (SameControl(m_control, control) && m_coreReady) return;
    m_control = control;
    m_dispatcher = dispatcher;
    m_coreReady = false;
    m_pageReady = false;
    m_coreFailed = false;
  }
  player_log::Write("webvideo attach");
  EnsureCore(control);
}

void WebVideoEngine::Detach(
    winrt::Microsoft::UI::Xaml::Controls::WebView2 const& control) {
  {
    std::lock_guard lock(m_mutex);
    if (!SameControl(m_control, control)) return;
    m_control = nullptr;
    m_coreReady = false;
    m_pageReady = false;
    m_pendingLoadJson.clear();
    m_state = WebVideoState{};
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
}

void WebVideoEngine::SetResizeMode(std::string mode) {
  {
    std::lock_guard lock(m_mutex);
    m_resizeMode = mode;
  }
  PostCommand("{\"type\":\"resizeMode\",\"resizeMode\":\"" +
              JsonEscape(mode) + "\"}");
}

winrt::fire_and_forget WebVideoEngine::EnsureCore(
    winrt::Microsoft::UI::Xaml::Controls::WebView2 control) {
  try {
    co_await control.EnsureCoreWebView2Async();
    auto core = control.CoreWebView2();
    if (!core) throw winrt::hresult_error(E_FAIL, L"no core");
    {
      std::lock_guard lock(m_mutex);
      if (!SameControl(m_control, control)) co_return;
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
      co_return;
    }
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

  m_message = core.WebMessageReceived(
      winrt::auto_revoke,
      [this](webview2::CoreWebView2 const&,
             webview2::CoreWebView2WebMessageReceivedEventArgs const& args) {
        try {
          OnPageMessage(winrt::to_string(args.TryGetWebMessageAsString()));
        } catch (...) {
        }
      });
  // Renderer/GPU death is contained by Chromium process isolation:
  // report an error, JS restores audio, nothing else is touched.
  m_processFailed = core.ProcessFailed(
      winrt::auto_revoke,
      [this](webview2::CoreWebView2 const&,
             webview2::CoreWebView2ProcessFailedEventArgs const& args) {
        player_log::Write("webvideo process failed kind=" +
                          std::to_string(static_cast<int>(
                              args.ProcessFailedKind())));
        {
          std::lock_guard lock(m_mutex);
          m_coreReady = false;
          m_pageReady = false;
          m_coreFailed = true;
        }
        Fail("WEBVIEW2_PROCESS_FAILED",
             "O processo do videoclipe falhou; voltando ao audio.");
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
      [this](webview2::CoreWebView2 const&,
             webview2::CoreWebView2NavigationCompletedEventArgs const& args) {
        player_log::Write(
            std::string("webvideo navigation completed success=") +
            (args.IsSuccess() ? "1" : "0") + " webErrorStatus=" +
            std::to_string(static_cast<int>(args.WebErrorStatus())));
        if (!args.IsSuccess()) {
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
  // proxy media requests natively (see ProxyMediaRequest) so the
  // allowlisted User-Agent/Referer/Origin reach the CDN exactly as
  // extracted and the synthesized response carries CORS from the
  // start. Header values are never logged.
  core.AddWebResourceRequestedFilter(
      L"https://*.googlevideo.com/*",
      webview2::CoreWebView2WebResourceContext::All);
  core.AddWebResourceRequestedFilter(
      L"https://googlevideo.com/*",
      webview2::CoreWebView2WebResourceContext::All);
  m_resourceRequested = core.WebResourceRequested(
      winrt::auto_revoke,
      [this](webview2::CoreWebView2 const& sender,
             webview2::CoreWebView2WebResourceRequestedEventArgs const& args) {
        try {
          std::vector<std::pair<std::wstring, std::wstring>> headers;
          winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{
              nullptr};
          {
            std::lock_guard lock(m_mutex);
            headers = m_headers;
            dispatcher = m_dispatcher;
          }
          ProxyMediaRequest(sender.Environment(), args, args.GetDeferral(),
                            dispatcher, std::move(headers));
        } catch (...) {
        }
      });
}

winrt::fire_and_forget WebVideoEngine::FetchForPage(
    int64_t id, std::string uri, int64_t rangeStart, int64_t rangeEnd,
    std::vector<std::pair<std::wstring, std::wstring>> headers) {
  bool const manifest = uri.find(".m3u8") != std::string::npos ||
                        uri.find("/api/manifest/") != std::string::npos;
  const char* kind = manifest ? "manifest" : "media";
  auto fail = [this, id](int status) {
    PostCommand("{\"type\":\"fetch-chunk\",\"id\":" + std::to_string(id) +
                ",\"seq\":0,\"total\":1,\"status\":" +
                std::to_string(status) + ",\"error\":true,\"data\":\"\"}");
  };
  try {
    winrt::Windows::Foundation::Uri parsed(winrt::to_hstring(uri));
    if (!IsGoogleVideoUri(parsed)) {
      player_log::Write(std::string("webvideo bridge rejected kind=") +
                        kind);
      fail(0);
      co_return;
    }
    co_await winrt::resume_background();
    http::HttpRequestMessage request(http::HttpMethod::Get(), parsed);
    for (auto const& header : headers) {
      request.Headers().TryAppendWithoutValidation(
          winrt::hstring(header.first), winrt::hstring(header.second));
    }
    if (rangeStart >= 0 && rangeEnd > rangeStart) {
      request.Headers().TryAppendWithoutValidation(
          L"Range",
          winrt::hstring(L"bytes=" + std::to_wstring(rangeStart) + L"-" +
                         std::to_wstring(rangeEnd - 1)));
    }
    auto const started = std::chrono::steady_clock::now();
    auto response = co_await SharedHttpClient().SendRequestAsync(
        request, http::HttpCompletionOption::ResponseHeadersRead);
    int const status = static_cast<int>(response.StatusCode());
    if (status >= 400) {
      player_log::Write(std::string("webvideo bridge kind=") + kind +
                        " status=" + std::to_string(status) +
                        " bytes=0 chunks=0");
      fail(status);
      co_return;
    }
    auto buffer = co_await response.Content().ReadAsBufferAsync();
    uint32_t const length = buffer ? buffer.Length() : 0;
    // 720p fragments are a few MB; anything near this cap is not
    // a clip segment and must not balloon memory/base64 messages.
    if (length > 64u * 1024u * 1024u) {
      player_log::Write(std::string("webvideo bridge oversize kind=") +
                        kind + " bytes=" + std::to_string(length));
      fail(0);
      co_return;
    }
    std::vector<uint8_t> bytes(length);
    if (length > 0) {
      auto reader = streams::DataReader::FromBuffer(buffer);
      reader.ReadBytes(winrt::array_view<uint8_t>(
          bytes.data(), bytes.data() + bytes.size()));
    }
    auto const elapsedMs =
        std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - started)
            .count();
    // 192 KiB raw per chunk (divisible by 3, so each chunk is
    // independently base64-decodable in the page).
    constexpr size_t kChunk = 192 * 1024;
    size_t const total = length == 0 ? 1 : (length + kChunk - 1) / kChunk;
    for (size_t seq = 0; seq < total; ++seq) {
      size_t const offset = seq * kChunk;
      size_t const count =
          length == 0 ? 0 : std::min(kChunk, bytes.size() - offset);
      PostCommand("{\"type\":\"fetch-chunk\",\"id\":" +
                  std::to_string(id) + ",\"seq\":" + std::to_string(seq) +
                  ",\"total\":" + std::to_string(total) +
                  ",\"status\":" + std::to_string(status) +
                  ",\"data\":\"" +
                  Base64Encode(bytes.data() + offset, count) + "\"}");
    }
    static std::atomic<int> mediaLogged{0};
    if (manifest || length == 0 || mediaLogged.fetch_add(1) < 6) {
      player_log::Write(std::string("webvideo bridge kind=") + kind +
                        " status=" + std::to_string(status) +
                        " bytes=" + std::to_string(length) +
                        " chunks=" + std::to_string(total) +
                        " elapsedMs=" + std::to_string(elapsedMs));
    }
  } catch (...) {
    player_log::Write(std::string("webvideo bridge error kind=") + kind);
    fail(0);
  }
}

void WebVideoEngine::OnPageMessage(std::string json) {
  JsonObject message;
  try {
    message = JsonObject::Parse(winrt::to_hstring(json));
  } catch (...) {
    return;
  }
  auto type = Str(message, L"type");
  if (type == "fetch") {
    // Bridge loader request from the clip page. The URL is
    // validated to googlevideo inside FetchForPage and never
    // logged; headers are the extraction allowlist snapshot.
    std::vector<std::pair<std::wstring, std::wstring>> headers;
    {
      std::lock_guard lock(m_mutex);
      headers = m_headers;
    }
    FetchForPage(static_cast<int64_t>(Num(message, L"id", 0)),
                 Str(message, L"url"),
                 static_cast<int64_t>(Num(message, L"rangeStart", -1)),
                 static_cast<int64_t>(Num(message, L"rangeEnd", -1)),
                 std::move(headers));
    return;
  }
  bool ended = false;
  bool settled = false;
  {
    std::lock_guard lock(m_mutex);
    if (type == "ready") {
      m_pageReady = true;
      player_log::Write("webvideo page ready");
      if (!m_pendingLoadJson.empty()) {
        auto pending = m_pendingLoadJson;
        m_pendingLoadJson.clear();
        // Post outside the lock below via PostCommand.
        std::thread([this, pending] { PostCommand(pending); }).detach();
      }
      return;
    }
    if (type == "pageerror") {
      // Script/hls.js failure before or during load: name only,
      // never the message (it can carry the stream URL).
      auto name = Str(message, L"name");
      if (name.size() > 40) name = name.substr(0, 40);
      player_log::Write("webvideo page error name=" + name);
      m_state.loaded = false;
      m_state.firstFrameReady = false;
      m_state.playing = false;
      m_state.buffering = false;
      m_state.errorCode = "WEBVIDEO_PAGE_ERROR";
      m_state.error = "A pagina local do videoclipe falhou.";
      m_loadSettled = true;
      m_cv.notify_all();
      return;
    }
    auto generation = static_cast<uint64_t>(Num(message, L"generation", 0));
    if (generation != 0 && generation != m_loadGeneration) return;
    if (type == "stage") {
      // Page stage evidence (manifest/variant/fragment/MSE/
      // autoplay), sanitized to enum-like tokens: no URL, no
      // message text can reach the log through here.
      auto clean = [](std::string value) {
        if (value.size() > 48) value = value.substr(0, 48);
        for (auto& c : value) {
          bool const ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                          (c >= '0' && c <= '9') || c == '-' || c == '_' ||
                          c == '.';
          if (!ok) c = '_';
        }
        return value;
      };
      std::string line = "webvideo stage=" + clean(Str(message, L"name"));
      auto detail = clean(Str(message, L"detail"));
      if (!detail.empty()) line += " detail=" + detail;
      for (auto key : {L"levels", L"capHeight", L"fragments", L"count",
                       L"readyState", L"httpStatus", L"positionMs",
                       L"durationMs"}) {
        if (message.HasKey(key)) {
          line += " " + winrt::to_string(key) + "=" +
                  std::to_string(static_cast<int64_t>(
                      Num(message, key, 0)));
        }
      }
      if (message.HasKey(L"fatal")) {
        line += std::string(" fatal=") +
                (Bool(message, L"fatal", false) ? "1" : "0");
      }
      if (message.HasKey(L"live")) {
        line += std::string(" live=") +
                (Bool(message, L"live", false) ? "1" : "0");
      }
      player_log::Write(line);
      return;
    }
    if (type == "error") {
      m_state.loaded = false;
      m_state.firstFrameReady = false;
      m_state.playing = false;
      m_state.buffering = false;
      m_state.errorCode = Str(message, L"code");
      if (m_state.errorCode.empty()) m_state.errorCode = "WEBVIDEO_ERROR";
      m_state.error = "O videoclipe nao carregou no WebView2.";
      m_state.httpStatus = static_cast<int>(Num(message, L"httpStatus", 0));
      settled = true;
      player_log::Write("webvideo load error code=" + m_state.errorCode +
                        " httpStatus=" +
                        std::to_string(m_state.httpStatus));
    } else if (type == "status") {
      bool wasLoaded = m_state.loaded;
      m_state.loaded = Bool(message, L"loaded", false);
      m_state.firstFrameReady = Bool(message, L"firstFrameReady", false);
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
    } else {
      return;
    }
    if (settled) m_loadSettled = true;
  }
  if (settled) m_cv.notify_all();
  if (type == "error") {
    PostCommand("{\"type\":\"unload\"}");
    SetSurfaceVisible(false);
  }
  Notify(ended);
}

void WebVideoEngine::Fail(std::string code, std::string message,
                          int httpStatus) {
  {
    std::lock_guard lock(m_mutex);
    m_state.loaded = false;
    m_state.firstFrameReady = false;
    m_state.playing = false;
    m_state.buffering = false;
    m_state.errorCode = std::move(code);
    m_state.error = std::move(message);
    m_state.httpStatus = httpStatus;
    m_loadSettled = true;
  }
  m_cv.notify_all();
  SetSurfaceVisible(false);
  Notify(false);
}

void WebVideoEngine::SetSurfaceVisible(bool visible) {
  // Davi 0.5.8: audio came back but the grey surface stayed. Hiding
  // is owned here, not only by React unmount: failure/unload
  // collapse the control so cover/lyrics show again with no grey
  // residue, even if the island outlives the component.
  winrt::Microsoft::UI::Xaml::Controls::WebView2 control{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  {
    std::lock_guard lock(m_mutex);
    control = m_control;
    dispatcher = m_dispatcher;
  }
  if (!control) return;
  auto apply = [control, visible] {
    try {
      control.Visibility(visible
                             ? winrt::Microsoft::UI::Xaml::Visibility::Visible
                             : winrt::Microsoft::UI::Xaml::Visibility::Collapsed);
    } catch (...) {
    }
  };
  if (dispatcher && !dispatcher.HasThreadAccess()) {
    dispatcher.TryEnqueue(apply);
  } else {
    apply();
  }
  player_log::Write(std::string("webvideo surface visible=") +
                    (visible ? "1" : "0"));
}

void WebVideoEngine::PostCommand(std::string json) {
  winrt::Microsoft::UI::Xaml::Controls::WebView2 control{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  {
    std::lock_guard lock(m_mutex);
    if (!m_coreReady || !m_pageReady || !m_control) return;
    control = m_control;
    dispatcher = m_dispatcher;
  }
  auto post = [control, json] {
    try {
      auto core = control.CoreWebView2();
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
    std::string uri, bool adaptive,
    std::vector<std::pair<std::wstring, std::wstring>> headers,
    double positionMs, bool shouldPlay, double volume, bool muted,
    double rate) {
  uint64_t generation;
  std::string resizeMode;
  {
    std::lock_guard lock(m_mutex);
    generation = ++m_loadGeneration;
    m_loadSettled = false;
    m_headers = std::move(headers);
    resizeMode = m_resizeMode;
    m_state = WebVideoState{};
    m_state.active = true;
    m_state.buffering = true;
    m_state.positionMs = std::max(0.0, positionMs);
    m_state.volume = std::clamp(volume, 0.0, 1.0);
    m_state.muted = muted;
    m_state.rate = std::clamp(rate, 0.25, 4.0);
    if (m_coreFailed) {
      m_state.errorCode = "WEBVIEW2_RUNTIME_MISSING";
      m_state.error = "O componente WebView2 nao abriu o videoclipe.";
      m_loadSettled = true;
      return m_state;
    }
  }
  std::string json = "{\"type\":\"load\",\"generation\":" +
                     std::to_string(generation) + ",\"uri\":\"" +
                     JsonEscape(uri) + "\",\"adaptive\":" +
                     (adaptive ? "true" : "false") + ",\"positionMs\":" +
                     std::to_string(static_cast<int64_t>(positionMs)) +
                     ",\"shouldPlay\":" + (shouldPlay ? "true" : "false") +
                     ",\"volume\":" + std::to_string(volume) +
                     ",\"muted\":" + (muted ? "true" : "false") +
                     ",\"rate\":" + std::to_string(rate) +
                     ",\"resizeMode\":\"" + JsonEscape(resizeMode) + "\"}";
  SetSurfaceVisible(true);
  player_log::Write("webvideo load begin adaptive=" +
                    std::string(adaptive ? "1" : "0") + " generation=" +
                    std::to_string(generation));
  {
    std::lock_guard lock(m_mutex);
    if (!m_pageReady) m_pendingLoadJson = json;
  }
  PostCommand(json);
  // Bounded wait for canplay/error. Two phases: first-flip core
  // + page creation (Davi 0.6.0 spent ~4s of a single 15s budget
  // before the manifest even arrived, leaving ~10s for variant,
  // init and first fragment at the flip position), then the
  // media itself. Total stays under the JS 35s bridge guard.
  // Timeout is an error, never a retry loop: JS restores audio,
  // same containment as 0.5.7.
  std::unique_lock lock(m_mutex);
  m_cv.wait_for(lock, std::chrono::seconds(10), [this, generation] {
    return m_pageReady || m_loadSettled || generation != m_loadGeneration;
  });
  bool settled = m_cv.wait_for(lock, std::chrono::seconds(20), [this, generation] {
    return m_loadSettled || generation != m_loadGeneration;
  });
  if (!settled && generation == m_loadGeneration) {
    m_state.loaded = false;
    m_state.firstFrameReady = false;
    m_state.buffering = false;
    m_state.errorCode = "WEBVIDEO_LOAD_TIMEOUT";
    m_state.error = "O videoclipe demorou demais para abrir.";
    m_loadSettled = true;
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
  return m_state;
}

void WebVideoEngine::Play() {
  {
    std::lock_guard lock(m_mutex);
    if (m_state.ended) return;  // never restart a finished clip
  }
  PostCommand("{\"type\":\"play\"}");
}
void WebVideoEngine::Pause() { PostCommand("{\"type\":\"pause\"}"); }
void WebVideoEngine::Stop() {
  {
    std::lock_guard lock(m_mutex);
    m_state.ended = false;
    m_state.positionMs = 0;
  }
  PostCommand("{\"type\":\"stop\"}");
}
void WebVideoEngine::Unload() {
  {
    std::lock_guard lock(m_mutex);
    ++m_loadGeneration;
    m_loadSettled = true;
    m_pendingLoadJson.clear();
    m_state = WebVideoState{};
  }
  m_cv.notify_all();
  PostCommand("{\"type\":\"unload\"}");
  SetSurfaceVisible(false);
}
void WebVideoEngine::SeekTo(double positionMs) {
  {
    std::lock_guard lock(m_mutex);
    m_state.positionMs = std::max(0.0, positionMs);
    if (m_state.durationMs <= 0 ||
        positionMs < m_state.durationMs - 350) {
      m_state.ended = false;
    }
  }
  PostCommand("{\"type\":\"seek\",\"positionMs\":" +
              std::to_string(static_cast<int64_t>(positionMs)) + "}");
}
void WebVideoEngine::SetVolume(double volume) {
  volume = std::clamp(volume, 0.0, 1.0);
  {
    std::lock_guard lock(m_mutex);
    m_state.volume = volume;
  }
  PostCommand("{\"type\":\"volume\",\"volume\":" + std::to_string(volume) +
              "}");
}
void WebVideoEngine::SetMuted(bool muted) {
  {
    std::lock_guard lock(m_mutex);
    m_state.muted = muted;
  }
  PostCommand(std::string("{\"type\":\"muted\",\"muted\":") +
              (muted ? "true" : "false") + "}");
}
void WebVideoEngine::SetRate(double rate) {
  rate = std::clamp(rate, 0.25, 4.0);
  {
    std::lock_guard lock(m_mutex);
    m_state.rate = rate;
  }
  PostCommand("{\"type\":\"rate\",\"rate\":" + std::to_string(rate) + "}");
}
void WebVideoEngine::ReportError(std::string code, std::string message) {
  Fail(std::move(code), std::move(message));
}
WebVideoState WebVideoEngine::State() {
  std::lock_guard lock(m_mutex);
  return m_state;
}

}  // namespace lomatunes
