#include "pch.h"
#include "AppIdentity.h"
#include "WebVideoEngine.h"
#include "HttpRangeProbe.h"
#include "PlayerLog.h"
#include "WebVideoPolicy.h"
#include "WebVideoStatusLatch.h"
#include "vendor/ShakaDashJs.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.System.Threading.h>
#include <winrt/Windows.Web.Http.h>
#include <winrt/Windows.Web.Http.Filters.h>
#include <winrt/Windows.Web.Http.Headers.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <coroutine>
#include <cstdio>
#include <cstring>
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
    bool enqueued = false;
    try {
      enqueued = dispatcher.TryEnqueue([handle] { handle.resume(); });
    } catch (...) {
    }
    if (!enqueued) {
      // Dispatcher gone (window closing): resume on a background
      // thread, never inline on whatever apartment happened to
      // call -- the continuation re-checks before touching UI
      // objects and its failure path answers the deferral.
      std::thread([handle] { handle.resume(); }).detach();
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
globalThis.__lomaGeneration=0;
globalThis.__lomaPost=function(o){try{chrome.webview.postMessage(JSON.stringify(o));}catch(e){}};
if(globalThis.addEventListener)globalThis.addEventListener('error',function(e){
  globalThis.__lomaPost({type:'pageerror',v:1,generation:globalThis.__lomaGeneration||0,
    code:'WEBVIDEO_PAGE_ERROR',
    name:(e&&e.error&&e.error.name)||'Error'});});
if(globalThis.addEventListener)globalThis.addEventListener('keydown',function(e){
  if(e.repeat) return;
  if(e.key==='F11'||e.key==='Escape'){ e.preventDefault();
    globalThis.__lomaPost({type:'fullscreenkey',v:1,generation:0,
      escape:e.key==='Escape'}); }},true);
if(globalThis.addEventListener)globalThis.addEventListener('keyup',function(e){
  if(e.key==='F11'||e.key==='Escape'){
    globalThis.__lomaPost({type:'fullscreenkeyup',v:1,generation:0,
      escape:e.key==='Escape'}); }},true);
if(globalThis.addEventListener)globalThis.addEventListener('unhandledrejection',function(e){
  globalThis.__lomaPost({type:'pageerror',v:1,generation:globalThis.__lomaGeneration||0,
    code:'WEBVIDEO_PAGE_ERROR',
    name:(e&&e.reason&&e.reason.name)||'Rejection'});});
</script>
<style>
  html,body{margin:0;padding:0;background:#000;width:100%;height:100%;overflow:hidden}
  video{width:100%;height:100%;display:block;background:#000}
</style>
</head>
<body>
<video id="v" playsinline preload="auto"></video>
<script src="shaka-player.dash.js"></script>
<script>
(function(){
  var v=document.getElementById('v');
  var generation=0,lastPost=0,waitingLogged=0,firstFrame=false;
  var failed=false,unloading=false,shouldPlay=false,pendingSeek=-1;
  var clearing=false;
  var seekSettled=false;
  var frameWatchArmed=false,frameWatchGen=0,frameWatchToken=0;
  var seekTimer=0,playAttempt=0,lastMousePost=0;
  var notAllowedAttempts=0;
  var shakaPlayer=null,shakaGen=0,manifestUrl='';
  function post(obj){ obj.generation=generation; obj.v=1;
    try{ chrome.webview.postMessage(JSON.stringify(obj)); }catch(e){} }
  function clampVolume(x){ x=Number(x); if(!isFinite(x)) return 1;
    return Math.min(1,Math.max(0,x)); }
  function clampRate(x){ x=Number(x); if(!isFinite(x)||x<=0) return 1;
    return Math.min(4,Math.max(0.25,x)); }
  function clampSeekSeconds(x){
    x=Number(x); if(!isFinite(x)||x<0) return 0;
    if(isFinite(v.duration)&&v.duration>0)
      x=Math.min(x,Math.max(0,v.duration-0.05));
    return x;
  }
  function state(extra){
    var o={type:'status',
      loaded:v.readyState>=3||(seekSettled&&v.readyState>=2&&v.paused),
      firstFrameReady:firstFrame,
      playing:!v.paused&&!v.ended,
      buffering:v.readyState<3&&!v.paused&&!v.ended,ended:v.ended,
      positionMs:Math.round((v.currentTime||0)*1000),
      durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0,
      volume:v.volume,muted:v.muted,rate:v.playbackRate,
      width:v.videoWidth||0,height:v.videoHeight||0,
      readyState:v.readyState};
    if(extra) for(var k in extra) o[k]=extra[k];
    post(o);
  }
  function stage(name,extra){ var o={type:'stage',name:name};
    if(extra) for(var k in extra) o[k]=extra[k]; post(o); }
  function clearSource(){
    clearing=true;
    try{
      if(shakaPlayer){ var sp=shakaPlayer; shakaPlayer=null;
        try{ sp.destroy(); }catch(e){} }
      if(manifestUrl){ try{ URL.revokeObjectURL(manifestUrl); }catch(e){}
        manifestUrl=''; }
      v.pause(); v.removeAttribute('src'); v.load();
    } finally{ clearing=false; }
  }
  // In-flow DASH (Davi 2026-12-29): Shaka joins the separate
  // AVC+AAC sides from the local SegmentBase MPD; segment Ranges
  // go through the native proxy (client UA, 403 retry there).
  // One Representation per side in the MPD, ABR disabled: the
  // extraction's 1080p/720p choice is what plays. Start time is
  // the flip position, so no post-load seek is needed; later
  // seeks are plain element seeks Shaka serves by Range.
  function loadDash(msg,gen){
    if(!globalThis.shaka||!shaka.Player||!shaka.Player.isBrowserSupported()){
      fail('WEBVIDEO_DASH_UNSUPPORTED',0); return;
    }
    shaka.polyfill.installAll();
    var player=new shaka.Player();
    shakaPlayer=player; shakaGen=gen;
    player.configure({
      abr:{enabled:false},
      streaming:{bufferingGoal:30,rebufferingGoal:2,
        retryParameters:{maxAttempts:4,baseDelay:500,
          backoffFactor:2,fuzzFactor:0.5,timeout:20000}},
      manifest:{retryParameters:{maxAttempts:2,baseDelay:500,
        backoffFactor:2,fuzzFactor:0.5,timeout:10000}}
    });
    player.addEventListener('error',function(ev){
      if(gen!==generation||failed||unloading) return;
      var detail=(ev&&ev.detail)||{};
      stage('shaka-error',{detail:'cat'+(detail.category||0)+
        '-code'+(detail.code||0)});
      // A settled clip keeps its position for the JS studio
      // fallback; an unsettled load fails so audio restores.
      fail('WEBVIDEO_DASH_ERROR',0);
    });
    player.attach(v).then(function(){
      if(gen!==generation||shakaPlayer!==player) return null;
      var blob=new Blob([msg.dashManifest],
        {type:'application/dash+xml'});
      manifestUrl=URL.createObjectURL(blob);
      var start=Math.max(0,(Number(msg.positionMs)||0)/1000);
      stage('dash-load',{positionMs:Math.round(start*1000)});
      return player.load(manifestUrl,start);
    }).then(function(){
      if(gen!==generation||shakaPlayer!==player) return;
      stage('dash-loaded',{readyState:v.readyState,
        durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0});
      // Shaka already started at the flip position: settle the
      // seek gate here instead of waiting for a seeked event
      // that no element seek will produce.
      pendingSeek=-1; seekSettled=true;
      watchFrame(gen); tryPlay(); state();
    }).catch(function(err){
      if(gen!==generation||failed||unloading) return;
      stage('dash-load-error',{detail:(err&&err.code)||'error'});
      fail('WEBVIDEO_DASH_ERROR',0);
    });
  }
  function fail(code,http){
    if(failed||unloading) return;
    failed=true; shouldPlay=false; pendingSeek=-1;
    if(seekTimer){clearTimeout(seekTimer);seekTimer=0;}
    clearMediaSession();
    clearSource();
    post({type:'error',code:code,httpStatus:http||0});
  }
  function frameValid(){
    return v.videoWidth>0&&v.videoHeight>0&&v.readyState>=2&&!v.seeking;
  }
  function markFirstFrame(source){
    if(firstFrame||failed||unloading||!seekSettled) return;
    if(!frameValid()){
      // A presented frame with no dimensions is black/grey, not
      // the clip: keep watching instead of latching success.
      stage('first-frame-invalid',{detail:source||'rvfc',
        readyState:v.readyState,width:v.videoWidth||0,
        height:v.videoHeight||0});
      frameWatchArmed=false;
      // Invalidate the pending fallback timer of the watch
      // that just proved invalid: it used to fire anyway and
      // claim loadeddata over the frame rVFC had rejected.
      frameWatchToken++;
      setTimeout(function(){watchFrame(generation);},250);
      return;
    }
    firstFrame=true;
    // Force the video plane to repaint at reveal: frames
    // presented while the island was opacity 0 left a grey
    // surface on Davi's screen (2026-12-29) even though
    // firstFrameReady latched. A transform nudge + rAF makes
    // Chromium recomposite the current frame.
    try{ v.style.transform='translateZ(0)';
      requestAnimationFrame(function(){
        try{ v.style.transform=''; }catch(e){} });
    }catch(e){}
    stage('first-frame',{detail:source||'rvfc',readyState:v.readyState,
      width:v.videoWidth,height:v.videoHeight});
    state();
  }
  function watchFrame(gen){
    if(firstFrame||failed||unloading||gen!==generation) return;
    if(frameWatchArmed&&frameWatchGen===gen) return;
    frameWatchArmed=true; frameWatchGen=gen;
    var token=++frameWatchToken;
    var startTime=v.currentTime||0;
    if(v.requestVideoFrameCallback){
      v.requestVideoFrameCallback(function(){
        if(gen!==generation||token!==frameWatchToken) return;
        frameWatchArmed=false;
        markFirstFrame('rvfc');
      });
    }else if(v.readyState>=2&&!v.seeking){
      frameWatchArmed=false;
      markFirstFrame('loadeddata');
      return;
    }
    setTimeout(function(){
      if(gen!==generation||token!==frameWatchToken||firstFrame||
         failed||unloading||!seekSettled) return;
      // Honest fallback: readyState>=2 alone is data, not a
      // presented frame. Claim it only with evidence a frame
      // is actually up -- paused holding current data at the
      // settled position, or playback time advancing since
      // this watch armed (frames are being presented even if
      // rVFC never fired on the still-hidden surface). Playing
      // but not advancing is buffering: keep watching, the
      // native first-frame watchdog bounds the wait.
      var advancing=!v.paused&&(v.currentTime||0)>startTime+0.05;
      if(frameValid()&&(v.paused||advancing||
         !v.requestVideoFrameCallback)){
        frameWatchArmed=false;
        markFirstFrame('loadeddata-fallback');
        return;
      }
      frameWatchArmed=false;
      watchFrame(gen);
    },750);
  }
  function settleSeek(){
    if(seekTimer){clearTimeout(seekTimer);seekTimer=0;}
    pendingSeek=-1;
    seekSettled=true;
    watchFrame(generation);
    tryPlay();
  }
  function armSeekWatchdog(gen){
    if(seekTimer) clearTimeout(seekTimer);
    seekTimer=setTimeout(function(){
      seekTimer=0;
      if(gen!==generation||failed||unloading||pendingSeek<0) return;
      // seeked never fired: settle at wherever the element is
      // and arm first-frame watching; the native first-frame
      // watchdog fails the load if no frame follows. Parking
      // here forever was audio-without-image.
      stage('seek-timeout',{readyState:v.readyState,
        positionMs:Math.round((v.currentTime||0)*1000)});
      settleSeek();
      state();
    },6000);
  }
  function tryPlay(){
    if(!shouldPlay||v.ended||failed||unloading) return;
    var attempt=++playAttempt;
    var gen=generation;
    var p;
    try{ p=v.play(); }catch(e){ p=null; }
    if(p) p.catch(function(e){
      if(gen!==generation||attempt!==playAttempt) return;
      var name=(e&&e.name)||'Error';
      stage('play-rejected',{detail:name});
      if(name==='AbortError'){
        // Interrupted by a pause/load that a newer intent may
        // already have replaced: re-try once if still wanted.
        if(shouldPlay&&!failed&&!unloading)
          setTimeout(function(){
            if(gen===generation&&shouldPlay) tryPlay();
          },200);
        state();
        return;
      }
      // NotAllowed has its OWN budget: playAttempt counts every
      // tryPlay (canplay, play commands, AbortError retries),
      // so attempt<3 could be exhausted before the first
      // NotAllowed ever arrived -- or, after a pause/play cycle
      // reset nothing, grant retries the budget never meant to.
      // Three NotAllowed retries per load, reset by a load or
      // by playback actually starting.
      if(name==='NotAllowedError'&&notAllowedAttempts<3){
        notAllowedAttempts++;
        setTimeout(function(){
          if(gen===generation&&shouldPlay) tryPlay();
        },300);
        state();
        return;
      }
      // A real refusal: fail an unsettled load so JS restores
      // audio instead of parking; a settled clip just reports
      // paused honestly.
      shouldPlay=false;
      if(!firstFrame) fail('WEBVIDEO_PLAY_REJECTED',0);
      else state();
    });
  }
  function applyResizeMode(mode){
    v.style.objectFit=mode==='cover'?'cover':
      mode==='stretch'?'fill':'contain';
  }
  function setMediaSession(msg){
    try{
      if(typeof navigator!=='undefined'&&navigator.mediaSession&&globalThis.MediaMetadata){
        var artwork=[];
        if(msg.artworkUrl&&/^https:\/\//.test(msg.artworkUrl))
          artwork=[{src:msg.artworkUrl}];
        navigator.mediaSession.metadata=new MediaMetadata({
          title:msg.title||'LomaTunes',
          artist:msg.artist||'on LomaTunes',
          album:msg.album||'LomaTunes',
          artwork:artwork});
        navigator.mediaSession.playbackState='paused';
        var handlers={
          play:function(){shouldPlay=true;tryPlay();},
          pause:function(){shouldPlay=false;v.pause();},
          stop:function(){shouldPlay=false;v.pause();state();},
          seekto:function(d){
            if(d&&isFinite(d.seekTime)){
              try{v.currentTime=clampSeekSeconds(d.seekTime);}catch(e){}
              state();
            }
          }
        };
        for(var action in handlers){
          try{navigator.mediaSession.setActionHandler(action,handlers[action]);}
          catch(e){}
        }
      }
    }catch(e){}
  }
  function clearMediaSession(){
    try{
      if(typeof navigator!=='undefined'&&navigator.mediaSession){
        navigator.mediaSession.metadata=null;
        navigator.mediaSession.playbackState='none';
        ['play','pause','stop','seekto'].forEach(function(action){
          try{navigator.mediaSession.setActionHandler(action,null);}
          catch(e){}
        });
      }
    }catch(e){}
  }
  function load(msg){
    var gen=msg.generation||0;
    if(gen<generation) return;  // stale load never replaces newer
    if(gen===generation&&gen!==0&&v.currentSrc&&!failed&&!unloading)
      return;  // duplicate delivery of the same load
    generation=gen;
    globalThis.__lomaGeneration=gen;
    firstFrame=false; failed=false; unloading=false; waitingLogged=0;
    seekSettled=false; frameWatchArmed=false; playAttempt=0;
    frameWatchToken++; notAllowedAttempts=0;
    if(seekTimer){clearTimeout(seekTimer);seekTimer=0;}
    setMediaSession(msg);
    shouldPlay=msg.shouldPlay===true;
    pendingSeek=Math.max(0,(Number(msg.positionMs)||0)/1000);
    if(!isFinite(pendingSeek)) pendingSeek=0;
    clearSource();
    v.volume=clampVolume(msg.volume);
    v.muted=!!msg.muted;
    v.playbackRate=clampRate(msg.rate);
    applyResizeMode(msg.resizeMode);
    stage('load',{positionMs:Math.round(pendingSeek*1000),
      detail:msg.dashManifest?'dash-stream':'mp4'});
    if(msg.dashManifest){ loadDash(msg,gen); }
    else { v.src=msg.uri; }
  }
  v.addEventListener('loadedmetadata',function(){
    if(shakaPlayer){ state(); return; }
    stage('loadedmetadata',{positionMs:Math.round((v.currentTime||0)*1000),
      durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0,
      width:v.videoWidth||0,height:v.videoHeight||0});
    var target=pendingSeek;
    if(target>0.35&&isFinite(v.duration)&&v.duration>0&&
       target>=v.duration-0.35){
      // Flip position at/past the end: show the near-end frame
      // instead of settling at position 0.
      target=Math.max(0,v.duration-0.4);
    }
    if(target>0.35&&Math.abs(v.currentTime-target)>0.35){
      pendingSeek=target;
      // The native seek watchdog clock starts here, at the real
      // seek -- not at load-post, where slow buffering before
      // metadata failed the clip inside its media budget.
      stage('seek-start',{positionMs:Math.round(target*1000)});
      armSeekWatchdog(generation);
      try{ v.currentTime=target; }catch(e){ settleSeek(); }
    }else{
      settleSeek();
    }
    state();
  });
  v.addEventListener('seeked',function(){
    stage('seeked',{readyState:v.readyState,
      positionMs:Math.round((v.currentTime||0)*1000)});
    if(pendingSeek>=0) settleSeek();
    state();
  });
  v.addEventListener('canplay',function(){
    stage('canplay',{readyState:v.readyState});
    if(pendingSeek<0) tryPlay();
    if(seekSettled) watchFrame(generation);
    state();
  });
  v.addEventListener('loadeddata',function(){
    if(!seekSettled) return;
    if(!v.requestVideoFrameCallback) markFirstFrame('loadeddata');
    else watchFrame(generation);
    state();
  });
  v.addEventListener('playing',function(){
    notAllowedAttempts=0;
    stage('playing',{readyState:v.readyState,
      positionMs:Math.round((v.currentTime||0)*1000)});
    try{ if(typeof navigator!=='undefined'&&navigator.mediaSession)
      navigator.mediaSession.playbackState='playing'; }catch(e){}
    state(); });
  v.addEventListener('waiting',function(){
    if(waitingLogged<3){ waitingLogged++;
      stage('waiting',{readyState:v.readyState}); }
    state();
  });
  v.addEventListener('stalled',function(){
    stage('stalled',{readyState:v.readyState,networkState:v.networkState});
    state();
  });
  v.addEventListener('pause',function(){
    try{ if(typeof navigator!=='undefined'&&navigator.mediaSession&&navigator.mediaSession.metadata)
      navigator.mediaSession.playbackState='paused'; }catch(e){}
    state(); });
  v.addEventListener('durationchange',function(){ state(); });
  v.addEventListener('volumechange',function(){ state(); });
  v.addEventListener('ratechange',function(){ state(); });
  v.addEventListener('ended',function(){
    shouldPlay=false;
    clearMediaSession(); state({ended:true}); });
  v.addEventListener('timeupdate',function(){
    var now=Date.now();
    if(now-lastPost>=250){ lastPost=now; state(); }
  });
  v.addEventListener('error',function(){
    if(failed||unloading||clearing||!v.currentSrc) return;
    var code=v.error?v.error.code:0;
    stage('element-error',{detail:'code'+code,readyState:v.readyState,
      networkState:v.networkState});
    fail(code===3||code===4?'WEBVIDEO_DECODE_ERROR':
      'WEBVIDEO_NETWORK_ERROR',0);
  },true);
  if(document.addEventListener)document.addEventListener('fullscreenchange',function(){
    // HTML fullscreen is never the app's fullscreen (F11 is):
    // leave it immediately so presenter/HUD stay in charge.
    if(document.fullscreenElement){
      try{document.exitFullscreen();}catch(e){}
      stage('html-fullscreen-exit',{});
    }
  });
  if(globalThis.addEventListener)globalThis.addEventListener('mousemove',function(){
    var now=Date.now();
    if(now-lastMousePost<200) return;
    lastMousePost=now;
    post({type:'mousemove'});
  },true);
  chrome.webview.addEventListener('message',function(ev){
    var msg=ev.data;
    if(typeof msg==='string'){ try{msg=JSON.parse(msg);}catch(e){return;} }
    if(!msg||!msg.type) return;
    if(msg.type==='load'){ load(msg); return; }
    if(msg.type==='unload'){
      // A stale unload (older generation than the clip now
      // loaded) must never kill the newer clip.
      if(msg.generation&&msg.generation<generation) return;
      unloading=true; shouldPlay=false; pendingSeek=-1;
      if(seekTimer){clearTimeout(seekTimer);seekTimer=0;}
      if(msg.generation){generation=msg.generation;
        globalThis.__lomaGeneration=msg.generation;}
      clearMediaSession();
      clearSource();
      return;
    }
    if(msg.type==='resizeMode'){
      if(msg.generation&&msg.generation!==generation) return;
      applyResizeMode(msg.resizeMode); return;
    }
    if(msg.type==='cursor'){
      document.body.style.cursor=msg.hidden?'none':'';
      v.style.cursor=msg.hidden?'none':'';
      return;
    }
    if(msg.generation&&msg.generation!==generation) return;
    switch(msg.type){
      case 'play': shouldPlay=true; tryPlay(); break;
      case 'pause': shouldPlay=false; v.pause(); break;
      case 'stop': shouldPlay=false; v.pause();
        clearMediaSession();
        try{v.currentTime=0;}catch(e){} state(); break;
      case 'seek':
        try{v.currentTime=clampSeekSeconds((Number(msg.positionMs)||0)/1000);}
        catch(e){}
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
  if (ok) ok = FlushFileBuffers(file) != FALSE;
  CloseHandle(file);
  return ok;
}

bool ReadFileBytes(std::wstring const& path, std::string& out) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ,
                            FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  LARGE_INTEGER size{};
  bool ok = GetFileSizeEx(file, &size) && size.QuadPart >= 0 &&
            size.QuadPart < 4 * 1024 * 1024;
  if (ok) {
    out.resize(static_cast<size_t>(size.QuadPart));
    DWORD read = 0;
    ok = out.empty() ||
         (ReadFile(file, out.data(), static_cast<DWORD>(out.size()),
                   &read, nullptr) &&
          read == out.size());
  }
  CloseHandle(file);
  return ok;
}

// Returns the page folder, or empty on failure. The page is served
// from a virtual host (a real https origin, no giant inline-string
// document: Davi's 0.5.8 page-ready never arrived that way).
//
// index.html is never rewritten in place: an identical existing
// page is left untouched, otherwise the new page lands in a
// unique temp file in the same folder and is moved over the old
// one, so a concurrent instance / a navigation already reading
// the folder can never observe a partial page.
bool WriteFileIfChanged(std::wstring const& target,
                        const void* data, size_t size) {
  std::string existing;
  if (ReadFileBytes(target, existing) && existing.size() == size &&
      (size == 0 || std::memcmp(existing.data(), data, size) == 0)) {
    return true;
  }
  std::wstring temp = target + L"." +
                      std::to_wstring(GetCurrentProcessId()) + L"." +
                      std::to_wstring(GetTickCount64()) + L".tmp";
  if (!WriteFileBytes(temp, data, size)) return false;
  if (!MoveFileExW(temp.c_str(), target.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    DeleteFileW(temp.c_str());
    // Another instance may have just installed the same file.
    return ReadFileBytes(target, existing) &&
           existing.size() == size &&
           (size == 0 ||
            std::memcmp(existing.data(), data, size) == 0);
  }
  return true;
}

std::wstring WritePageFiles() {
  std::wstring base = lomatunes_identity::DataDir();
  if (base.empty()) return {};
  std::wstring folder = base + L"\\webview2-video-page";
  CreateDirectoryW(base.c_str(), nullptr);
  CreateDirectoryW(folder.c_str(), nullptr);
  std::string html(kPageHtml);
  if (!WriteFileIfChanged(folder + L"\\index.html", html.data(),
                          html.size())) {
    return {};
  }
  // Shaka Player DASH-only build (Apache-2.0, vendored): the
  // in-flow clip page loads it from this same virtual host.
  if (!WriteFileIfChanged(folder + L"\\shaka-player.dash.js",
                          vendor::kShakaDashJs,
                          vendor::kShakaDashJsSize)) {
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
  uint64_t const fileSize =
      (static_cast<uint64_t>(fileData.nFileSizeHigh) << 32) |
      fileData.nFileSizeLow;
  if (fileSize < 12) {
    // A zero/truncated remux is a failed remux, not a clip:
    // reject here instead of serving 416s to the element.
    resolved.errorCode = "LOCAL_MP4_INVALID";
    resolved.error = "O arquivo local do videoclipe nao e um MP4 valido.";
    return resolved;
  }
  {
    // Extension + size proved nothing: a corrupt/HTML file with
    // an .mp4 name was served until the element failed. The
    // ftyp box is the cheapest structural proof available here.
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ,
                              FILE_SHARE_READ | FILE_SHARE_WRITE |
                                  FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
    uint8_t head[12]{};
    DWORD read = 0;
    bool const sniffOk =
        file != INVALID_HANDLE_VALUE &&
        ReadFile(file, head, sizeof(head), &read, nullptr) &&
        read == sizeof(head) &&
        web_video::LooksLikeMp4Start(head, read);
    if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    if (!sniffOk) {
      resolved.errorCode = "LOCAL_MP4_INVALID";
      resolved.error = "O arquivo local do videoclipe nao e um MP4 valido.";
      return resolved;
    }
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
// ProxySliceCap (1 MiB opening slice for a sooner first byte,
// 4 MiB continuation) and the body read stops at that cap, so a
// 1080p MP4 is streamed to Chromium in bounded slices (Chromium
// re-ranges for the next slice and for seeks) instead of being
// buffered whole. 200/206 semantics are preserved exactly: an
// upstream that ignores Range for a nonzero start is a 502, never
// wrong bytes at a wrong offset.
namespace http = winrt::Windows::Web::Http;
namespace streams = winrt::Windows::Storage::Streams;

// One shared client for proxy fetches: a fresh HttpClient per
// slice would pay a new TLS handshake to the CDN every slice.
// Auto-redirect is OFF: a 302 to another host was followed with
// the clip's allowlisted headers attached and never revalidated.
// ProxyMediaRequest follows at most 3 redirects itself, each
// target revalidated as https *.googlevideo.com before any
// header is sent to it.
http::HttpClient SharedHttpClient() {
  static http::HttpClient client = [] {
    http::Filters::HttpBaseProtocolFilter filter;
    filter.AllowAutoRedirect(false);
    return http::HttpClient(filter);
  }();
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

// Content headers (Content-Range, Content-Length, Content-Type)
// live on the content, not on the response: in Windows.Web.Http
// they are exposed through HttpContentHeaderCollection
// (response.Content().Headers()), while response.Headers() is the
// HttpResponseHeaderCollection (Location, ETag, Last-Modified).
// Reading Content-Range from the response collection returned
// nothing, so every valid upstream 206 failed slice validation
// and the DASH proxy answered 502 on both sides (grey screen).
std::optional<std::wstring> LookupContentHeader(
    http::HttpResponseMessage const& response, const wchar_t* name) {
  try {
    return CleanHeaderValue(
        std::wstring(response.Content().Headers().Lookup(name)));
  } catch (...) {
    return std::nullopt;
  }
}

// Content-Range specifically: raw content-header lookup first,
// then the typed HttpContentHeaderCollection.ContentRange value,
// so a header the raw map does not surface still parses.
std::optional<std::wstring> LookupContentRange(
    http::HttpResponseMessage const& response) {
  if (auto raw = LookupContentHeader(response, L"Content-Range")) {
    if (!raw->empty()) return raw;
  }
  try {
    auto typed = response.Content().Headers().ContentRange();
    if (typed) {
      return CleanHeaderValue(std::wstring(typed.ToString()));
    }
  } catch (...) {
  }
  return std::nullopt;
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
  // One ThreadPoolTimer per awaited operation, not a watchdog
  // std::thread per read: a trickling slice spawned a thread
  // every 256 KiB. The timer cancels at the deadline, or when
  // the load generation is superseded/unloaded.
  auto done = std::make_shared<std::atomic<bool>>(false);
  winrt::Windows::System::Threading::ThreadPoolTimer timer{nullptr};
  try {
    timer = winrt::Windows::System::Threading::ThreadPoolTimer::
        CreatePeriodicTimer(
            [operation, done, isCurrent,
             deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(timeoutMs)](
                winrt::Windows::System::Threading::ThreadPoolTimer const&) {
              if (done->load()) return;
              if (std::chrono::steady_clock::now() >= deadline ||
                  (isCurrent && !isCurrent())) {
                try { operation.Cancel(); } catch (...) {}
              }
            },
            std::chrono::milliseconds(100));
  } catch (...) {
  }
  try {
    auto result = operation.get();
    done->store(true);
    if (timer) timer.Cancel();
    return result;
  } catch (...) {
    done->store(true);
    if (timer) timer.Cancel();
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
    std::function<bool()> isCurrent,
    std::string upstreamUri = "",
    std::string kind = "mp4") {
  // Everything read from the event args happens here, on the UI
  // STA that raised the event. The fetch and the response stream
  // are then built on a background thread (Microsoft: the content
  // stream "should be agile or be created from a background
  // thread"; WebView2 reads it from a background thread, and a
  // UI-STA stream can stall that read). Setting the response and
  // completing the deferral resume on the UI thread.
  std::wstring uri(args.Request().Uri());
  // DASH segments arrive on the virtual host; the signed
  // googlevideo URL they map to is the upstream (never logged).
  bool const dashSegment = !upstreamUri.empty();
  if (dashSegment) uri = winrt::to_hstring(upstreamUri).c_str();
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
  auto logProxy = [generation, headRequest, kind](int status, uint64_t bytes,
                                            int64_t rangeStart) {
    bool firstSlice = false;
    if (!headRequest && (status == 200 || status == 206)) {
      firstSlice =
          lastLoggedProxyGeneration.exchange(generation) != generation;
    }
    if (!web_video::ShouldLogProxySlice(firstSlice, status, headRequest)) {
      return;
    }
    player_log::Write(std::string("webvideo proxy kind=") + kind +
                      " status=" +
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
    // Smaller opening slice (first byte sooner), 4 MiB after.
    // DASH segments are exact byte ranges Shaka computed from the
    // sidx: capping below the requested range would hand MSE a
    // partial segment, so a dash fetch serves the whole Range
    // (bounded at 32 MiB against a runaway request).
    uint64_t sliceCap = web_video::ProxySliceCap(
        parsed.present && !parsed.suffix ? parsed.start : 0,
        parsed.suffix);
    if (dashSegment && parsed.present && !parsed.suffix &&
        parsed.end >= parsed.start) {
      sliceCap = std::min<uint64_t>(parsed.end - parsed.start + 1,
                                    32ull * 1024 * 1024);
    }
    auto const capped = http_range::CapRangeRequest(parsed, sliceCap);
    int64_t const logRangeStart =
        capped.suffix ? -1 : static_cast<int64_t>(capped.start);
    // Total slice deadline: per-read bounds alone let a
    // trickling CDN hold Chromium's media fetch indefinitely.
    auto const sliceDeadline = std::chrono::steady_clock::now() +
                               std::chrono::seconds(20);
    auto remainingMs = [&sliceDeadline] {
      auto left = std::chrono::duration_cast<std::chrono::milliseconds>(
                      sliceDeadline - std::chrono::steady_clock::now())
                      .count();
      return static_cast<int>(std::clamp<int64_t>(left, 1, 15000));
    };
    co_await winrt::resume_background();
    // Manual redirects, each target revalidated before headers
    // are sent to it (auto-redirect is off in SharedHttpClient).
    http::HttpResponseMessage response{nullptr};
    std::wstring currentUri = uri;
    // A 403/410 on a segment Range is retried in place (bounded,
    // growing pause) before Shaka ever sees it: the signed URL is
    // usually fine and one edge refused, and failing here would
    // drop the clip to audio mid-position. Exhausted retries
    // surface the status and JS re-resolves/falls back honestly.
    for (int attempt = 0;; ++attempt) {
    currentUri = uri;
    for (int hop = 0;; ++hop) {
      http::HttpRequestMessage request(
          head ? http::HttpMethod::Head() : http::HttpMethod::Get(),
          winrt::Windows::Foundation::Uri(winrt::hstring(currentUri)));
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
      response = AwaitBound(
          SharedHttpClient().SendRequestAsync(
              request, http::HttpCompletionOption::ResponseHeadersRead),
          remainingMs(), isCurrent);
      int const hopStatus = static_cast<int>(response.StatusCode());
      bool const redirect = hopStatus == 301 || hopStatus == 302 ||
                            hopStatus == 303 || hopStatus == 307 ||
                            hopStatus == 308;
      if (!redirect) break;
      auto location = LookupHeader(response, L"Location");
      bool locationOk = false;
      if (location && hop < 3) {
        try {
          winrt::Windows::Foundation::Uri target{
              winrt::hstring{*location}};
          locationOk = IsGoogleVideoUri(target);
          if (locationOk) currentUri = std::wstring(target.AbsoluteUri());
        } catch (...) {
          locationOk = false;
        }
      }
      if (!locationOk) {
        player_log::Write(
            "webvideo proxy redirect rejected status=" +
            std::to_string(hopStatus));
        if (onHttpStatus) onHttpStatus(502, generation);
        streams::InMemoryRandomAccessStream empty;
        if (dispatcher) co_await ResumeOnDispatcher{dispatcher};
        respond(empty, 502, L"Bad Gateway",
                corsHeaders() + L"Content-Length: 0\n");
        logProxy(502, 0, logRangeStart);
        deferral.Complete();
        co_return;
      }
    }
    int const attemptStatus = static_cast<int>(response.StatusCode());
    if ((attemptStatus == 403 || attemptStatus == 410) &&
        attempt < 2 && isCurrent()) {
      player_log::Write("webvideo proxy retry kind=" + kind +
                        " status=" + std::to_string(attemptStatus) +
                        " attempt=" + std::to_string(attempt + 1));
      std::this_thread::sleep_for(
          std::chrono::milliseconds(attempt == 0 ? 400 : 900));
      continue;
    }
    break;
    }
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
    std::string const upstreamContentType =
        web_video::NormalizedContentType(
            winrt::to_string(winrt::hstring(contentType)));
    bool const badContentType =
        (status == 200 || status == 206) &&
        !web_video::AcceptableMediaContentType(upstreamContentType, kind);
    bool const genericType =
        contentType.empty() ||
        contentType.find(L"octet-stream") != std::wstring::npos ||
        contentType.find(L"text/plain") != std::wstring::npos;
    // A generic upstream type is relabelled with the side's real
    // type: the DASH audio side is audio/mp4, never video/mp4.
    if (genericType) {
      contentType = kind == "dash-audio" ? L"audio/mp4" : L"video/mp4";
    }
    auto etag = LookupHeader(response, L"ETag");
    auto lastModified = LookupHeader(response, L"Last-Modified");
    auto upstreamContentRange = LookupContentRange(response);

    int outStatus = status;
    winrt::hstring reason = response.ReasonPhrase();
    std::wstring outContentRange;
    std::vector<uint8_t> bytes;
    size_t bytesOffset = 0;
    uint64_t outContentLength = 0;
    bool failed = badContentType;
    std::string failReason = badContentType ? "content-type" : "";
    // Range diagnostics for the failure log (no URL/token/cookie):
    // whether Content-Range arrived, what it parsed to, what was
    // asked, the upstream Content-Length, and the validation
    // outcome. Filled by the HEAD/206 branches below.
    std::string rangeDiag =
        " crPresent=" + std::string(upstreamContentRange ? "1" : "0") +
        " reqStart=" + std::to_string(logRangeStart) +
        " reqEnd=" +
        (capped.suffix ? std::string("suffix")
                       : std::to_string(capped.end)) +
        " clength=" +
        (contentLength ? std::to_string(*contentLength)
                       : std::string("none"));
    if (badContentType) {
      // Diagnosis without secrets: side, upstream status and the
      // declared type only -- never the signed URL or headers.
      // The bare "content-type rejected" line cost a full round
      // trip on Davi's 0.4.85Testing log.
      player_log::Write(
          "webvideo proxy content-type rejected kind=" + kind +
          " upstream=" + std::to_string(status) +
          " ctype=" + (upstreamContentType.empty()
                           ? std::string("(none)")
                           : upstreamContentType) +
          " rangeStart=" + std::to_string(logRangeStart));
    }

    if (failed) {
      // Body is an error page, not media: serve nothing.
    } else if (head) {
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
      rangeDiag += " crStart=" + std::to_string(hs) +
                   " crEnd=" + std::to_string(he) +
                   " crTotal=" +
                   (hUnknown ? std::string("*") : std::to_string(ht)) +
                   " crParsed=" + (rangeOk ? "1" : "0");
      if (status == 206 && !rangeOk) {
        failed = true;
        failReason = "head-range";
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
                    sliceCap, contentLength)
              : 0;
      rangeDiag += " crStart=" + std::to_string(rangeStart) +
                   " crEnd=" + std::to_string(rangeEnd) +
                   " crTotal=" +
                   (unknown ? std::string("*") : std::to_string(total)) +
                   " crParsed=" + (parsedRange ? "1" : "0") +
                   " validateWant=" + std::to_string(want);
      if (want == 0) {
        failed = true;  // wrong slice: never serve it
        failReason = "slice-validation";
      } else {
        auto input = AwaitBound(
            response.Content().ReadAsInputStreamAsync(), remainingMs(), isCurrent);
        bytes.reserve(static_cast<size_t>(want));
        while (bytes.size() < want) {
          if (std::chrono::steady_clock::now() >= sliceDeadline &&
              !bytes.empty()) {
            break;  // consistent short slice; Chromium re-ranges
          }
          uint32_t const chunkWanted = static_cast<uint32_t>(std::min<uint64_t>(
              want - bytes.size(), 256ull * 1024ull));
          streams::Buffer chunk(chunkWanted);
          auto read = AwaitBound(
              input.ReadAsync(chunk, chunkWanted,
                              streams::InputStreamOptions::Partial),
              remainingMs(), isCurrent);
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
          failReason = "empty-body";
        } else if (rangeStart == 0 && bytes.size() >= 12 &&
                   !web_video::LooksLikeMp4Start(bytes.data(),
                                                 bytes.size())) {
          player_log::Write("webvideo proxy body sniff rejected kind=" +
                            kind + " upstream=" +
                            std::to_string(status) + " ctype=" +
                            upstreamContentType);
          failed = true;
          failReason = "body-sniff";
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
      // Suffix with unknown size (chunked 200, Range ignored) is
      // not automatically too big: read cap+1 below -- a body
      // that ends within the cap is the whole file and its tail
      // is servable; only a body past the cap has an unknown
      // tail. A known length past the cap fails up front.
      bool const suffixTooBig =
          capped.suffix && contentLength &&
          *contentLength > sliceCap;
      if (capped.start > 0 || suffixTooBig) {
        // Upstream ignored Range: bytes from offset 0 at a nonzero
        // start would corrupt the timeline. Fail specifically.
        failed = true;
        failReason = "range-ignored";
      } else {
        uint64_t const want =
            contentLength
                ? std::min(*contentLength, sliceCap)
                : (capped.suffix ? sliceCap + 1 : sliceCap);
        bool reachedEof = false;
        auto input = AwaitBound(
            response.Content().ReadAsInputStreamAsync(), remainingMs(), isCurrent);
        bytes.reserve(static_cast<size_t>(want));
        while (bytes.size() < want) {
          if (std::chrono::steady_clock::now() >= sliceDeadline &&
              !bytes.empty()) {
            break;  // consistent short slice; Chromium re-ranges
          }
          uint32_t const chunkWanted = static_cast<uint32_t>(std::min<uint64_t>(
              want - bytes.size(), 256ull * 1024ull));
          streams::Buffer chunk(chunkWanted);
          auto read = AwaitBound(
              input.ReadAsync(chunk, chunkWanted,
                              streams::InputStreamOptions::Partial),
              remainingMs(), isCurrent);
          if (!read || read.Length() == 0) {
            reachedEof = true;
            break;
          }
          size_t const offset = bytes.size();
          bytes.resize(offset + read.Length());
          auto reader = streams::DataReader::FromBuffer(read);
          reader.ReadBytes(winrt::array_view<uint8_t>(
              bytes.data() + offset, bytes.data() + bytes.size()));
        }
        input.Close();
        if (!bytes.empty() && bytes.size() >= 12 &&
            !web_video::LooksLikeMp4Start(bytes.data(), bytes.size())) {
          player_log::Write("webvideo proxy body sniff rejected kind=" +
                            kind + " upstream=" +
                            std::to_string(status) + " ctype=" +
                            upstreamContentType);
          failed = true;
          failReason = "body-sniff";
        } else if (bytes.empty()) {
          // Empty body (incl. Content-Length 0) is a failed
          // fetch, never a synthesized 206 of size-1 bytes.
          failed = true;
          failReason = "empty-body";
        } else if (capped.suffix &&
                   ((contentLength &&
                     bytes.size() != *contentLength) ||
                    (!contentLength &&
                     (!reachedEof || bytes.size() > sliceCap)))) {
          // Truncated body, or unknown-size body past the cap:
          // the tail bytes are not in hand, never guess them.
          failed = true;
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
        } else if (contentLength && *contentLength <= sliceCap &&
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
      // Every proxy-side 502 names its reason plus the upstream
      // status/type, so the next log settles cause in one read.
      player_log::Write(
          "webvideo proxy failed kind=" + kind +
          " reason=" + (failReason.empty() ? "unknown" : failReason) +
          " upstream=" + std::to_string(status) +
          " ctype=" + (upstreamContentType.empty()
                           ? std::string("(none)")
                           : upstreamContentType) +
          " rangeStart=" + std::to_string(logRangeStart) + rangeDiag);
      outStatus = 502;
      reason = L"Bad Gateway";
      bytes.clear();
      bytesOffset = 0;
      outContentLength = 0;
      outContentRange.clear();
      if (onHttpStatus) onHttpStatus(502, generation);
    }
    std::wstring responseHeaders = corsHeaders();
    // Signed-URL slices must never be cached and mixed with a
    // later load's slices.
    responseHeaders += L"Cache-Control: no-store\n";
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
    // Validators for this exact file version: slices of a
    // replaced remux must never mix with the previous file's.
    BY_HANDLE_FILE_INFORMATION fileInfo{};
    uint64_t fileStamp = 0;
    if (GetFileInformationByHandle(file, &fileInfo)) {
      fileStamp =
          (static_cast<uint64_t>(fileInfo.ftLastWriteTime.dwHighDateTime)
           << 32) |
          fileInfo.ftLastWriteTime.dwLowDateTime;
    }
    uint64_t const total =
        sized ? static_cast<uint64_t>(size.QuadPart) : 0;
    auto const slice =
        http_range::ResolveLocalRange(
            parsed, total,
            web_video::ProxySliceCap(
                parsed.present && !parsed.suffix ? parsed.start : 0,
                parsed.suffix));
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
    responseHeaders += L"Cache-Control: no-store\n";
    if (total > 0) {
      responseHeaders += L"ETag: \"loma-" + std::to_wstring(total) +
                         L"-" + std::to_wstring(fileStamp) + L"\"\n";
    }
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
  return web_video::JsonEscapeUtf8(value);
}

int64_t NowSteadyMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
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

bool SameDispatcher(
    winrt::Microsoft::UI::Dispatching::DispatcherQueue const& a,
    winrt::Microsoft::UI::Dispatching::DispatcherQueue const& b) {
  if (!a || !b) return false;
  return winrt::get_abi(a.as<winrt::Windows::Foundation::IUnknown>()) ==
         winrt::get_abi(b.as<winrt::Windows::Foundation::IUnknown>());
}

}  // namespace

WebVideoEngine& WebVideoEngine::Instance() {
  // Intentionally leaked: a function-local static would be
  // destroyed after the WinUI bootstrap shutdown, releasing COM
  // objects (core, dispatcher, revokers) out of order at exit.
  // The process reclaims it; handlers capturing `this` therefore
  // never dangle.
  static WebVideoEngine* engine = new WebVideoEngine();
  return *engine;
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
  if (callback) {
    try {
      callback(ended);
    } catch (...) {
      // A status consumer must never take the engine down.
    }
  }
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
    std::function<bool(bool)> setSurfaceVisible) {
  bool stale = false;
  bool hideStale = false;
  webview2::CoreWebView2 oldCore{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue oldDispatcher{
      nullptr};
  uint64_t oldGeneration = 0;
  bool oldPageReady = false;
  bool resumeSuspended = false;
  bool pauseSuspended = false;
  uint64_t suspensionGeneration = 0;
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer
      oldWatchdogTimer{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer::Tick_revoker
      oldWatchdogTick;
  {
    std::lock_guard lock(m_mutex);
    // Same core already attached (ready, configuring, or failed
    // and awaiting its recovery navigation): re-Attach must not
    // reconfigure/renavigate it into a reload loop.
    if (SameCore(m_core, core)) return;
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
      // A different surface replaces the old one: remember the
      // old core so its page is unloaded below -- otherwise a
      // remount overlap left two clips sounding.
      oldCore = m_core;
      oldDispatcher = m_dispatcher;
      oldGeneration = m_loadGeneration;
      oldPageReady = m_pageReady;
      m_core = core;
      m_dispatcher = dispatcher;
      m_setSurfaceVisible = setSurfaceVisible;
      m_coreReady = false;
      m_pageReady = false;
      m_coreFailed = false;
      m_attachedSurfaceGeneration = surfaceGeneration;
      m_processRecoveryAttempted = false;
      m_recoveryInProgress = false;
      m_pageErrorRecoveryUsed = false;
      m_handshakeRetryUsed = false;
      m_expectingPageReady = true;
      m_attachMs = NowSteadyMs();
      m_surfaceVisibleAcked = false;
      ++m_surfaceVisibleSeq;
      m_surfaceVisibleAttempts = 0;
      // Watchdog bound to the previous surface's dispatcher
      // would never tick on this one: reset it so
      // StartWatchdogLocked creates it on the new dispatcher.
      if (m_watchdogTimer &&
          !SameDispatcher(m_watchdogDispatcher, dispatcher)) {
        oldWatchdogTimer = m_watchdogTimer;
        oldWatchdogTick = std::move(m_watchdogTick);
        m_watchdogTimer = nullptr;
        m_watchdogDispatcher = nullptr;
      }
      StartWatchdogLocked();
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
          // Watchdog stage clocks belong to the previous
          // surface's page: a stale seek clock failed the
          // requeued load as a seek timeout before the fresh
          // page even reported seek-start, and a stale loaded/
          // progress clock did the same to first-frame/stall.
          // The fresh page re-arms each clock at its own stage.
          m_seekStartedMs = 0;
          m_loadedMs = 0;
          m_loadPostedMs = 0;
          m_lastProgressMs = NowSteadyMs();
          m_lastProgressPositionMs = m_state.positionMs;
        }
      }
      // Suspension revalidation for the new surface: a
      // surfaceActive=false recorded by a previous surface (its
      // ApplyProps never ran for this one, or ran while the old
      // core was still attached) must not keep this surface's
      // clip paused/hidden. This surface's own recorded state
      // (owner == this generation, from its ApplyProps) stands,
      // and its pause is re-queued for the fresh page below.
      // Window occlusion is window-level and always stands.
      suspensionGeneration = m_loadGeneration;
      if (m_suspensionSurfaceGeneration != 0 &&
          m_suspensionSurfaceGeneration != surfaceGeneration &&
          !m_surfaceActive) {
        m_surfaceActive = true;
        m_suspensionSurfaceGeneration = surfaceGeneration;
        if (!m_windowOccluded && m_state.active &&
            m_suspendedPlaying) {
          resumeSuspended = true;
          m_suspendedPlaying = false;
        }
      } else if ((!m_surfaceActive || m_windowOccluded) &&
                 m_state.active) {
        pauseSuspended = true;
        if (!m_suspendedPlaying) {
          m_suspendedPlaying = m_state.playing;
        }
      }
      if (resumeSuspended || pauseSuspended) {
        // Same clock freeze as UpdateSuspension: suspension
        // time on the previous surface must not count against
        // this surface's seek/first-frame/stall budgets.
        int64_t const now = NowSteadyMs();
        if (m_seekStartedMs > 0) m_seekStartedMs = now;
        if (m_loadedMs > 0) m_loadedMs = now;
        m_lastProgressMs = now;
        m_lastProgressPositionMs = m_state.positionMs;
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
  if (oldWatchdogTimer) {
    try { oldWatchdogTimer.Stop(); } catch (...) {}
    try { oldWatchdogTick.revoke(); } catch (...) {}
  }
  // Queued (page not ready yet), so they flush after the
  // requeued load in order: a stale suspension resumes, a
  // current suspension stays paused on the fresh page even if
  // the rebuilt load carried shouldPlay=true.
  if (resumeSuspended) {
    player_log::Write("webvideo surface resumed on attach");
    PostCommand("{\"type\":\"play\",\"generation\":" +
                    std::to_string(suspensionGeneration) + "}",
                web_video::CommandKind::kPlay, suspensionGeneration);
  } else if (pauseSuspended) {
    PostCommand("{\"type\":\"pause\",\"generation\":" +
                    std::to_string(suspensionGeneration) + "}",
                web_video::CommandKind::kPause, suspensionGeneration);
  }
  if (oldCore && oldPageReady) {
    // Stop the previous surface's page before the new one can
    // sound (marshal to its STA; never inline off-apartment).
    std::string unloadJson =
        "{\"type\":\"unload\",\"generation\":" +
        std::to_string(oldGeneration) + "}";
    auto postOld = [oldCore, unloadJson] {
      try {
        oldCore.PostWebMessageAsJson(winrt::to_hstring(unloadJson));
      } catch (...) {
      }
    };
    try {
      if (oldDispatcher && !oldDispatcher.HasThreadAccess()) {
        oldDispatcher.TryEnqueue(postOld);
      } else if (oldDispatcher) {
        postOld();
      }
    } catch (...) {
    }
  }
  player_log::Write("webvideo attach");
  // Invisible before the core/page starts, unconditionally:
  // cover/lyrics/loading is what Davi sees until the page
  // reports its first frame at the flip position.
  if (setSurfaceVisible) setSurfaceVisible(false);
  StartCore(core);
}

bool WebVideoEngine::Detach(
    webview2::CoreWebView2 const& core) {
  bool wasActive = false;
  webview2::CoreWebView2 detachedCore{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{
      nullptr};
  uint64_t generation = 0;
  bool pageReady = false;
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer
      watchdogTimer{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueueTimer::Tick_revoker
      watchdogTick;
  {
    std::lock_guard lock(m_mutex);
    if (!SameCore(m_core, core)) return false;
    detachedCore = m_core;
    dispatcher = m_dispatcher;
    generation = m_loadGeneration;
    pageReady = m_pageReady;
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
    m_dashVideoUri.clear();
    m_dashAudioUri.clear();
    m_dashVideoHeaders.clear();
    m_dashAudioHeaders.clear();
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
    m_coreFailed = false;
    m_expectingPageReady = false;
    m_recoveryInProgress = false;
    m_commandQueue.Clear();
    m_surfaceVisibleAcked = false;
    ++m_surfaceVisibleSeq;
    m_surfaceVisibleAttempts = 0;
    m_suspendedPlaying = false;
    // The detached surface's suspension dies with it (window
    // occlusion is window-level and stands); the next surface
    // revalidates from its own ApplyProps/Attach.
    m_surfaceActive = true;
    m_suspensionSurfaceGeneration = 0;
    m_cursorHidden = false;
    // Configured/filter bookkeeping dies with the detached
    // core: keeping it made a later ConfigureCore of the same
    // core (remount) return "already configured" while Detach
    // had revoked every handler, and a retry skip resource
    // filters that were no longer registered -- a page with
    // no message handler and unproxied media.
    if (SameCore(m_configuredCore, core)) {
      m_configuredCoreValid = false;
      m_configuredCore = nullptr;
    }
    if (SameCore(m_filterCore, core)) {
      m_filterCore = nullptr;
      m_resourceFilterCount = 0;
    }
    // Watchdog timer is bound to this surface's dispatcher:
    // reset it so the next Attach creates it on its own
    // dispatcher instead of inheriting a dead one.
    watchdogTimer = m_watchdogTimer;
    watchdogTick = std::move(m_watchdogTick);
    m_watchdogTimer = nullptr;
    m_watchdogDispatcher = nullptr;
    m_seekStartedMs = 0;
    m_loadedMs = 0;
    m_loadPostedMs = 0;
    m_lastProgressMs = 0;
  }
  if (watchdogTimer) {
    try { watchdogTimer.Stop(); } catch (...) {}
    try { watchdogTick.revoke(); } catch (...) {}
  }
  m_cv.notify_all();
  // Best-effort page unload before handlers go away, marshaled
  // to the core's STA (a lost unload was ghost audio).
  if (detachedCore && pageReady && dispatcher) {
    std::string unloadJson =
        "{\"type\":\"unload\",\"generation\":" +
        std::to_string(generation + 1) + "}";
    auto postUnload = [detachedCore, unloadJson] {
      try {
        detachedCore.PostWebMessageAsJson(
            winrt::to_hstring(unloadJson));
      } catch (...) {
      }
    };
    try {
      if (dispatcher.HasThreadAccess()) postUnload();
      else dispatcher.TryEnqueue(postUnload);
    } catch (...) {
    }
  }
  // Each revoker isolated: one throwing revoke must not skip
  // the rest and leave handlers on a dead core.
  try { m_message.revoke(); } catch (...) {}
  try { m_processFailed.revoke(); } catch (...) {}
  try { m_navigation.revoke(); } catch (...) {}
  try { m_navigationCompleted.revoke(); } catch (...) {}
  try { m_domContentLoaded.revoke(); } catch (...) {}
  try { m_newWindow.revoke(); } catch (...) {}
  try { m_download.revoke(); } catch (...) {}
  try { m_permission.revoke(); } catch (...) {}
  try { m_resourceRequested.revoke(); } catch (...) {}
  player_log::Write("webvideo detach");
  // JS must learn the surface is gone (restore audio / clear
  // the clip UI), not only the parked Load waiter.
  if (wasActive) Notify(false);
  return true;
}

bool WebVideoEngine::IsSurfaceCurrent(uint64_t surfaceGeneration) {
  std::lock_guard lock(m_mutex);
  return surfaceGeneration != 0 &&
         (surfaceGeneration == m_pendingSurfaceGeneration ||
          surfaceGeneration == m_attachedSurfaceGeneration);
}

void WebVideoEngine::MarkCoreFailed(uint64_t surfaceGeneration,
                                    std::string code,
                                    std::string message) {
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
    if (m_core && m_attachedSurfaceGeneration == surfaceGeneration &&
        (m_coreReady || m_pageReady)) {
      // The core-creation watchdog fired late for a core that
      // did arrive and is live: poisoning it made every load
      // reject until remount.
      player_log::Write("webvideo core failed live core kept");
      return;
    }
    m_coreFailed = true;
    m_expectingPageReady = false;
    // Settle under the same lock as the guards: FailLocked
    // settles/notifies a waiting Load and hides the surface;
    // with no Load waiting, m_coreFailed makes the next Load
    // reject immediately. Either way JS restores audio.
    generation = FailLocked(std::move(code), std::move(message));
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

void WebVideoEngine::SetResizeMode(std::string mode,
                                   uint64_t surfaceGeneration) {
  mode = web_video::NormalizeResizeMode(mode);
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    // A stale view's props must not overwrite the current
    // surface's mode.
    if (surfaceGeneration != 0 &&
        surfaceGeneration < m_attachedSurfaceGeneration &&
        surfaceGeneration < m_pendingSurfaceGeneration) {
      return;
    }
    if (surfaceGeneration != 0 && m_attachedSurfaceGeneration != 0 &&
        surfaceGeneration != m_attachedSurfaceGeneration &&
        surfaceGeneration != m_pendingSurfaceGeneration) {
      return;
    }
    m_resizeMode = mode;
    generation = m_loadGeneration;
    // Keep the requeue JSON current so a re-Attach reapplies
    // the latest mode, not the mode at load time.
    if (!m_currentLoadJson.empty()) {
      try {
        auto loadJson =
            JsonObject::Parse(winrt::to_hstring(m_currentLoadJson));
        loadJson.SetNamedValue(
            L"resizeMode",
            JsonValue::CreateStringValue(winrt::to_hstring(mode)));
        m_currentLoadJson = winrt::to_string(loadJson.Stringify());
        if (!m_pendingLoadJson.empty()) {
          m_pendingLoadJson = m_currentLoadJson;
        }
      } catch (...) {
      }
    }
  }
  PostCommand("{\"type\":\"resizeMode\",\"generation\":" +
                  std::to_string(generation) +
                  ",\"resizeMode\":\"" + JsonEscape(mode) + "\"}",
              web_video::CommandKind::kResizeMode, generation);
}

void WebVideoEngine::SetSurfaceActive(bool active,
                                      uint64_t surfaceGeneration) {
  bool occluded = false;
  {
    std::lock_guard lock(m_mutex);
    occluded = m_windowOccluded;
  }
  UpdateSuspension(active, occluded, surfaceGeneration);
}

void WebVideoEngine::UpdateSuspension(bool active, bool occluded,
                                      uint64_t surfaceGeneration) {
  bool suspend = false;
  bool resume = false;
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    // Stale surface only: a pending (not yet attached) surface's
    // ApplyProps is current intent and must be recorded even
    // while the previous core is still attached -- rejecting it
    // left the old surface's suspension in force over the new.
    if (surfaceGeneration != 0 &&
        surfaceGeneration != m_attachedSurfaceGeneration &&
        surfaceGeneration != m_pendingSurfaceGeneration &&
        (m_attachedSurfaceGeneration != 0 ||
         m_pendingSurfaceGeneration != 0)) {
      return;
    }
    bool const ownerChanged =
        surfaceGeneration != 0 &&
        surfaceGeneration != m_suspensionSurfaceGeneration;
    bool const wasSuspended = !m_surfaceActive || m_windowOccluded;
    m_surfaceActive = active;
    m_windowOccluded = occluded;
    if (surfaceGeneration != 0) {
      m_suspensionSurfaceGeneration = surfaceGeneration;
    }
    bool const suspended = !m_surfaceActive || m_windowOccluded;
    // A new owner revalidates even without a transition: its
    // page has not seen the pause/hide (or the resume) yet.
    suspend = suspended && (!wasSuspended || ownerChanged) &&
              m_state.active;
    resume = !suspended && (wasSuspended || ownerChanged) &&
             m_state.active;
    generation = m_loadGeneration;
    if (suspend && !m_suspendedPlaying) {
      m_suspendedPlaying = m_state.playing;
    }
    if (suspend || resume) {
      // Watchdog stage clocks freeze across suspension: the
      // tick masked them while hidden, but the member clocks
      // kept their pre-suspend timestamps, so the first tick
      // after resume failed a healthy clip as first-frame/
      // seek/stall timeout for time it spent paused on
      // purpose. Restart each armed clock at the transition;
      // the page's own stage reports re-arm them precisely.
      int64_t const now = NowSteadyMs();
      if (m_seekStartedMs > 0) m_seekStartedMs = now;
      if (m_loadedMs > 0) m_loadedMs = now;
      if (m_loadPostedMs > 0) m_loadPostedMs = now;
      m_lastProgressMs = now;
      m_lastProgressPositionMs = m_state.positionMs;
    }
  }
  if (suspend) {
    // Inactive/minimized used to keep decoding and sounding
    // hidden behind opacity 0.
    player_log::Write("webvideo surface suspended");
    PostCommand("{\"type\":\"pause\",\"generation\":" +
                    std::to_string(generation) + "}",
                web_video::CommandKind::kPause, generation);
    SetSurfaceVisible(false, generation);
  } else if (resume) {
    player_log::Write("webvideo surface resumed");
    bool shouldResume = false;
    {
      std::lock_guard lock(m_mutex);
      shouldResume = m_suspendedPlaying;
      m_suspendedPlaying = false;
    }
    if (shouldResume) {
      PostCommand("{\"type\":\"play\",\"generation\":" +
                      std::to_string(generation) + "}",
                  web_video::CommandKind::kPlay, generation);
    }
    // Revalidate presentation after minimize/restore/monitor
    // move: re-apply the recorded visibility with ack/retry.
    bool visible = false;
    {
      std::lock_guard lock(m_mutex);
      visible = m_state.firstFrameReady && m_state.active;
      m_surfaceVisibleAcked = false;
    }
    if (visible) SetSurfaceVisible(true, generation);
    Notify(false);
  }
}

void WebVideoEngine::SetWindowOccluded(bool occluded) {
  bool active = true;
  {
    std::lock_guard lock(m_mutex);
    active = m_surfaceActive;
  }
  // Generation 0: occlusion is window-level and must not steal
  // suspension ownership from a pending surface's ApplyProps.
  UpdateSuspension(active, occluded, 0);
}

void WebVideoEngine::SetMouseActivityCallback(
    std::function<void()> callback) {
  std::lock_guard lock(m_mutex);
  m_onMouseActivity = std::move(callback);
}

void WebVideoEngine::ReportMouseActivity() {
  bool notify = false;
  bool restoreCursor = false;
  std::function<void()> mouseCallback;
  {
    std::lock_guard lock(m_mutex);
    int64_t const now = NowSteadyMs();
    m_lastMouseActivityMs = now;
    // Movement over the clip page is activity the window
    // subclass never sees: restore the page cursor here and
    // tell the window (idle tick + native cursor) below.
    restoreCursor = m_cursorHidden;
    m_cursorHidden = false;
    mouseCallback = m_onMouseActivity;
    // HUD wake channel: a throttled status emit while a clip is
    // active (the page and the window subclass both report).
    notify = m_state.active && now - m_lastStatusNotifyMs >= 200;
    if (notify) m_lastStatusNotifyMs = now;
  }
  if (mouseCallback) {
    try {
      mouseCallback();
    } catch (...) {
    }
  }
  if (restoreCursor) SetCursorHidden(false);
  if (notify) Notify(false);
}

void WebVideoEngine::SetCursorHidden(bool hidden) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    generation = m_loadGeneration;
    m_cursorHidden = hidden;
  }
  PostCommand(std::string("{\"type\":\"cursor\",\"generation\":") +
                  std::to_string(generation) + ",\"hidden\":" +
                  (hidden ? "true" : "false") + "}",
              web_video::CommandKind::kCursor, generation);
}

void WebVideoEngine::StartCore(
    webview2::CoreWebView2 const& core) {
  auto isCurrent = [this, core] {
    std::lock_guard lock(m_mutex);
    return SameCore(m_core, core);
  };
  try {
    if (!core) throw winrt::hresult_error(E_FAIL, L"no core");
    if (!isCurrent()) return;
    if (!ConfigureCore(core)) {
      // Partial configuration (handlers/filters) must never
      // release a load: media would leave unproxied/unfiltered.
      if (!isCurrent()) return;
      {
        std::lock_guard lock(m_mutex);
        m_coreFailed = true;
        m_expectingPageReady = false;
      }
      Fail("WEBVIDEO_PAGE_ERROR",
           "A superficie do videoclipe nao foi configurada.");
      return;
    }
    if (!isCurrent()) return;
    auto folder = WritePageFiles();
    if (!isCurrent()) return;
    if (folder.empty()) {
      player_log::Write("webvideo page files failed");
      {
        std::lock_guard lock(m_mutex);
        m_coreFailed = true;
        m_expectingPageReady = false;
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
    if (!isCurrent()) return;
    {
      std::lock_guard lock(m_mutex);
      // Core-ready only once configuration + mapping are in and
      // navigation is about to be issued; page-ready (the
      // handshake) is the separate gate that releases loads.
      m_coreReady = true;
      m_expectingPageReady = true;
      m_attachMs = NowSteadyMs();
      StartWatchdogLocked();
    }
    player_log::Write("webvideo core ready");
    player_log::Write("webvideo navigate virtual-host");
    core.Navigate(winrt::hstring(L"https://lomatunes-video.local/index.html"));
  } catch (winrt::hresult_error const& error) {
    // A stale surface's failure must not fail the newer
    // surface's load.
    if (!isCurrent()) {
      player_log::Write("webvideo core failed stale surface ignored");
      return;
    }
    player_log::Write("webvideo core failed hr=" +
                      std::to_string(static_cast<int64_t>(error.code())));
    {
      std::lock_guard lock(m_mutex);
      m_coreFailed = true;
      m_expectingPageReady = false;
    }
    Fail("WEBVIEW2_RUNTIME_MISSING",
         "O componente WebView2 nao abriu o videoclipe.");
  } catch (...) {
    if (!isCurrent()) return;
    player_log::Write("webvideo core failed unknown");
    {
      std::lock_guard lock(m_mutex);
      m_coreFailed = true;
      m_expectingPageReady = false;
    }
    Fail("WEBVIEW2_RUNTIME_MISSING",
         "O componente WebView2 nao abriu o videoclipe.");
  }
}

bool WebVideoEngine::ConfigureCore(webview2::CoreWebView2 const& core) {
  {
    std::lock_guard lock(m_mutex);
    if (m_configuredCoreValid && SameCore(m_configuredCore, core)) {
      // Already configured: re-registering accumulated resource
      // filters and replaced revokers, leaving mixed handlers.
      return true;
    }
  }
  // Settings hardening, each isolated: a property an older
  // runtime does not expose must not abort the rest (or leave
  // the error page / script dialogs / zoom enabled).
  try {
    auto settings = core.Settings();
    auto apply = [](auto&& setter) {
      try { setter(); } catch (...) {}
    };
    apply([&] { settings.IsWebMessageEnabled(true); });
    apply([&] { settings.IsScriptEnabled(true); });
    apply([&] { settings.AreDevToolsEnabled(false); });
    apply([&] { settings.IsStatusBarEnabled(false); });
    apply([&] { settings.AreDefaultContextMenusEnabled(false); });
    apply([&] { settings.IsZoomControlEnabled(false); });
    apply([&] { settings.IsPinchZoomEnabled(false); });
    apply([&] { settings.IsSwipeNavigationEnabled(false); });
    apply([&] { settings.AreBrowserAcceleratorKeysEnabled(false); });
    apply([&] { settings.IsGeneralAutofillEnabled(false); });
    apply([&] { settings.IsPasswordAutosaveEnabled(false); });
    apply([&] { settings.IsBuiltInErrorPageEnabled(false); });
    apply([&] { settings.AreDefaultScriptDialogsEnabled(false); });
    apply([&] { settings.IsReputationCheckingRequired(false); });
  } catch (...) {
    return false;
  }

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
        try {
          if (!isCurrentCore()) return;
          auto const kind = args.ProcessFailedKind();
          player_log::Write("webvideo process failed kind=" +
                            std::to_string(static_cast<int>(kind)));
          bool const browserExited =
              kind == webview2::CoreWebView2ProcessFailedKind::
                          BrowserProcessExited;
          bool recover = false;
          uint64_t failedGeneration = 0;
          {
            std::lock_guard lock(m_mutex);
            failedGeneration = m_loadGeneration;
            m_pageReady = false;
            m_expectingPageReady = false;
            m_pendingLoadJson.clear();
            m_commandQueue.Clear();
            int64_t const now = NowSteadyMs();
            if (now - m_recoveryWindowStartMs > 5 * 60 * 1000) {
              m_recoveryWindowStartMs = now;
              m_recoveriesInWindow = 0;
            }
            // Renderer/GPU/utility death: one recovery
            // navigation, never concurrent, bounded per window
            // so a crash loop settles as audio. Browser-process
            // death is different: this core can never navigate
            // again, so it is detached below and the next flip
            // needs a fresh surface (distinct error code).
            recover = !browserExited &&
                      web_video::RecoveryAllowed(m_recoveriesInWindow,
                                                 m_recoveryInProgress);
            if (recover) {
              m_recoveryInProgress = true;
              ++m_recoveriesInWindow;
              m_processRecoveryAttempted = true;
              m_expectingPageReady = true;
              m_attachMs = now;
              StartWatchdogLocked();
            }
            m_coreFailed = true;
          }
          // Generation-scoped: a Load that arrived after the
          // failure (queued for the recovery navigation below)
          // must not be settled by the previous clip's death.
          FailForGeneration(
              failedGeneration,
              browserExited ? "WEBVIEW2_BROWSER_PROCESS_EXITED"
                            : "WEBVIEW2_PROCESS_FAILED",
              "O processo do videoclipe falhou; voltando ao audio.");
          if (browserExited) {
            // Release the dead core so a remounted surface can
            // attach; the old view's Detach then reports false
            // and settles its own generation.
            std::lock_guard lock(m_mutex);
            if (SameCore(m_core, core)) {
              m_core = nullptr;
              m_attachedSurfaceGeneration = 0;
              m_coreReady = false;
              m_configuredCoreValid = false;
              m_configuredCore = nullptr;
              m_filterCore = nullptr;
              m_resourceFilterCount = 0;
            }
            return;
          }
          if (recover && isCurrentCore()) {
            try {
              core.Navigate(winrt::hstring(
                  L"https://lomatunes-video.local/index.html"));
              player_log::Write("webvideo process recovery navigate");
            } catch (...) {
              player_log::Write("webvideo process recovery failed");
              uint64_t queuedGeneration = 0;
              {
                std::lock_guard lock(m_mutex);
                m_recoveryInProgress = false;
                m_expectingPageReady = false;
                queuedGeneration = m_loadGeneration;
              }
              // A Load queued for this recovery settles now,
              // not at its 30s timeout.
              if (queuedGeneration != failedGeneration) {
                FailForGeneration(
                    queuedGeneration, "WEBVIEW2_PROCESS_FAILED",
                    "O processo do videoclipe falhou; voltando ao audio.");
              }
            }
          }
        } catch (...) {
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
      [this, core, isCurrentCore](
          webview2::CoreWebView2 const&,
          webview2::CoreWebView2NavigationCompletedEventArgs const& args) {
        try {
          if (!isCurrentCore()) return;
          player_log::Write(
              std::string("webvideo navigation completed success=") +
              (args.IsSuccess() ? "1" : "0") + " webErrorStatus=" +
              std::to_string(static_cast<int>(args.WebErrorStatus())));
          if (args.IsSuccess()) return;
          bool retry = false;
          bool failLoad = false;
          {
            std::lock_guard lock(m_mutex);
            // Failure after page-ready was ignored, leaving a
            // dead page marked ready. It is a page failure like
            // any other: clear readiness, retry navigation once
            // when idle, fail the clip when one is active.
            bool const wasReady = m_pageReady;
            m_pageReady = false;
            m_recoveryInProgress = false;
            if (m_state.active || !wasReady) {
              failLoad = true;
              m_coreFailed = true;
              m_expectingPageReady = false;
            } else if (!m_handshakeRetryUsed) {
              retry = true;
              m_handshakeRetryUsed = true;
              m_expectingPageReady = true;
              m_attachMs = NowSteadyMs();
              StartWatchdogLocked();
            } else {
              m_coreFailed = true;
              m_expectingPageReady = false;
            }
          }
          if (retry && isCurrentCore()) {
            try {
              core.Navigate(winrt::hstring(
                  L"https://lomatunes-video.local/index.html"));
              player_log::Write("webvideo navigation retry");
            } catch (...) {
              Fail("WEBVIDEO_PAGE_ERROR",
                   "A pagina local do videoclipe nao carregou.");
            }
          } else if (failLoad) {
            Fail("WEBVIDEO_PAGE_ERROR",
                 "A pagina local do videoclipe nao carregou.");
          }
        } catch (...) {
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
  // Filter accumulation guard: a ConfigureCore retry after a
  // partial failure (a later handler registration threw) must
  // not re-add filters already on this core -- duplicates invoke
  // the request handler repeatedly per request. Progress is
  // recorded per filter, so a retry adds only what is missing.
  {
    int added = 0;
    {
      std::lock_guard lock(m_mutex);
      if (!SameCore(m_filterCore, core)) {
        m_filterCore = core;
        m_resourceFilterCount = 0;
      }
      added = m_resourceFilterCount;
    }
    auto recordFilter = [this, &core](int count) {
      std::lock_guard lock(m_mutex);
      if (SameCore(m_filterCore, core)) {
        m_resourceFilterCount = count;
      }
    };
    if (added < 1) {
      core.AddWebResourceRequestedFilter(
          L"https://*.googlevideo.com/*",
          webview2::CoreWebView2WebResourceContext::All);
      recordFilter(1);
    }
    if (added < 2) {
      core.AddWebResourceRequestedFilter(
          L"https://googlevideo.com/*",
          webview2::CoreWebView2WebResourceContext::All);
      recordFilter(2);
    }
    if (added < 3) {
      core.AddWebResourceRequestedFilter(
          L"https://lomatunes-media.local/*",
          webview2::CoreWebView2WebResourceContext::All);
      recordFilter(3);
    }
  }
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
          std::string dashVideoUri;
          std::string dashAudioUri;
          std::vector<std::pair<std::wstring, std::wstring>>
              dashVideoHeaders;
          std::vector<std::pair<std::wstring, std::wstring>>
              dashAudioHeaders;
          {
            std::lock_guard lock(m_mutex);
            headers = m_headers;
            dispatcher = m_dispatcher;
            generation = m_loadGeneration;
            localPath = m_localMediaPath;
            localSegment = m_localMediaSegment;
            proxyUri = m_proxyUri;
            dashVideoUri = m_dashVideoUri;
            dashAudioUri = m_dashAudioUri;
            dashVideoHeaders = m_dashVideoHeaders;
            dashAudioHeaders = m_dashAudioHeaders;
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
            // In-flow DASH sides: exact virtual segments map to
            // this load's signed URLs with each side's own client
            // headers. Anything else on the host stays a 404.
            if ((segment == "dash-video" && !dashVideoUri.empty()) ||
                (segment == "dash-audio" && !dashAudioUri.empty())) {
              bool const videoSide = segment == "dash-video";
              ProxyMediaRequest(
                  sender.Environment(), args, args.GetDeferral(),
                  dispatcher,
                  videoSide ? dashVideoHeaders : dashAudioHeaders,
                  generation,
                  [this](int status, uint64_t proxyGeneration) {
                    RecordProxyHttpStatus(status, proxyGeneration);
                  },
                  isCurrent,
                  videoSide ? dashVideoUri : dashAudioUri,
                  videoSide ? "dash-video" : "dash-audio");
              return;
            }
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
  {
    std::lock_guard lock(m_mutex);
    m_configuredCore = core;
    m_configuredCoreValid = true;
  }
  return true;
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
    if (callback) {
      try {
        callback(Bool(message, L"escape", false));
      } catch (...) {
      }
    }
    return;
  }
  if (type == "fullscreenkeyup") {
    std::function<void(bool)> callback;
    {
      std::lock_guard lock(m_mutex);
      callback = m_onFullscreenKeyRelease;
    }
    if (callback) {
      try {
        callback(Bool(message, L"escape", false));
      } catch (...) {
      }
    }
    return;
  }
  if (type == "mousemove") {
    ReportMouseActivity();
    return;
  }
  // Status schema version: absent = v1 (older page), a newer
  // major is a contract break, never silently normalized.
  if (Num(message, L"v", 1) > 1) {
    player_log::Write("webvideo page message schema rejected");
    return;
  }
  auto generation =
      web_video::ClampGeneration(Num(message, L"generation", 0));
  bool ended = false;
  bool settled = false;
  bool notify = false;
  bool collapse = false;
  bool reveal = false;
  bool reloadPage = false;
  bool flushQueue = false;
  std::string pendingLoad;
  {
    std::lock_guard lock(m_mutex);
    if (type == "ready") {
      // Page-ready is not media-ready: it only releases the one
      // queued load command. A ready stamped with a stale load
      // generation is dropped; the initial ready carries 0. A
      // spurious ready when no handshake is expected (already
      // ready, no navigation/recovery in flight) must not
      // "cure" a real failure or rearm recovery without backoff.
      if (generation != 0 && generation != m_loadGeneration) return;
      if (m_pageReady && !m_expectingPageReady) return;
      if (!m_expectingPageReady && m_coreFailed) return;
      m_pageReady = true;
      m_coreReady = true;
      m_coreFailed = false;
      m_expectingPageReady = false;
      m_recoveryInProgress = false;
      m_processRecoveryAttempted = false;
      player_log::Write("webvideo page ready");
      if (!m_pendingLoadJson.empty()) {
        pendingLoad = m_pendingLoadJson;
        m_pendingLoadJson.clear();
      }
      // Queued commands flush on page-ready whether or not a
      // load was pending (pause/seek/volume/unload issued
      // before the handshake used to wait for a load that
      // might never come).
      flushQueue = true;
      notify = true;
    } else if (type == "pageerror") {
      if (generation != 0 && generation != m_loadGeneration) return;
      // Script failure: name only, never the message (it can
      // carry the stream URL). Sanitized to an enum-like token.
      auto name = Str(message, L"name");
      if (name.size() > 40) name = name.substr(0, 40);
      for (auto& c : name) {
        bool const ok = (c >= 'a' && c <= 'z') ||
                        (c >= 'A' && c <= 'Z') ||
                        (c >= '0' && c <= '9') || c == '-' || c == '_';
        if (!ok) c = '_';
      }
      player_log::Write("webvideo page error name=" + name);
      if (!m_state.active) {
        // Idle page script failure: the page cannot be trusted
        // for the next flip. Clear readiness and reload it once
        // (bounded); the handshake watchdog fails it if the
        // reload never readies.
        m_pageReady = false;
        if (!m_pageErrorRecoveryUsed && m_core) {
          m_pageErrorRecoveryUsed = true;
          m_expectingPageReady = true;
          m_attachMs = NowSteadyMs();
          StartWatchdogLocked();
          reloadPage = true;
        } else {
          m_coreFailed = true;
        }
        notify = true;
      } else if (m_state.loaded && m_state.firstFrameReady &&
                 generation == 0) {
        // An unrelated script error while a clip is playing
        // with a frame up must not kill the clip.
        return;
      } else {
        // FailLocked, not a hand-rolled subset: it also clears
        // the pending load, the command queue and the watchdog
        // stage timers, which this branch used to leave behind
        // for the next load/page-ready to trip over.
        FailLocked("WEBVIDEO_PAGE_ERROR",
                   "A pagina local do videoclipe falhou.");
        settled = true;
        notify = true;
        collapse = true;
        m_pageReady = false;
      }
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
                        web_video::FiniteClamp(
                            Num(message, key, 0), -9007199254740991.0,
                            9007199254740991.0, 0)));
          }
        }
        if (logStage) player_log::Write(line);
        if (stageName == "seek-start") {
          // Seek watchdog clock starts at the real seek (issued
          // at loadedmetadata), never at load-post: buffering
          // before metadata belongs to the media budget.
          if (!m_state.loaded) m_seekStartedMs = NowSteadyMs();
          return;
        }
        if (stageName == "seeked" || stageName == "seek-timeout") {
          // Seek settled (or page-side settled it): first-frame /
          // stall watchdogs own the rest, not the seek clock.
          m_seekStartedMs = 0;
          return;
        }
        if (stageName == "play-rejected") {
          // Optimistic playing (Play) is revoked honestly.
          m_state.playing = false;
          m_state.buffering = false;
          notify = true;
        } else {
          return;
        }
      } else if (type == "error") {
        std::string errorCode = Str(message, L"code");
        if (errorCode.empty()) errorCode = "WEBVIDEO_ERROR";
        std::string errorMessage =
            "O videoclipe nao carregou no WebView2.";
        int httpStatus = static_cast<int>(web_video::FiniteClamp(
            Num(message, L"httpStatus", 0), 0, 599, 0));
        // The element cannot see the HTTP status behind a failed
        // media fetch; the proxy recorded it for this generation.
        // 403/410 is an expired signed URL, whatever the element
        // called it; other statuses refine a network error.
        if (m_lastProxyGeneration == generation &&
            m_lastProxyHttpStatus >= 400) {
          if (m_lastProxyHttpStatus == 403 ||
              m_lastProxyHttpStatus == 410) {
            errorCode = "STREAM_URL_EXPIRED";
            errorMessage = "A URL do videoclipe expirou.";
          }
          if (httpStatus == 0) {
            httpStatus = m_lastProxyHttpStatus;
          }
        }
        // FailLocked clears pending load/queue/watchdog timers
        // too; the hand-rolled subset here left them behind.
        FailLocked(errorCode, errorMessage, httpStatus);
        settled = true;
        notify = true;
        collapse = true;
        player_log::Write("webvideo load error code=" + errorCode +
                          " httpStatus=" + std::to_string(httpStatus));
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
        // First frame counts only with real dimensions and
        // current data, for this generation (the page checks
        // too; native is the gate that reveals).
        int64_t const reportedWidth = static_cast<int64_t>(
            web_video::FiniteClamp(Num(message, L"width", 0), 0, 16384, 0));
        int64_t const reportedHeight = static_cast<int64_t>(
            web_video::FiniteClamp(Num(message, L"height", 0), 0, 16384, 0));
        int const readyState = static_cast<int>(
            web_video::FiniteClamp(Num(message, L"readyState", 0), 0, 4, 0));
        bool const reportedFirstFrame =
            Bool(message, L"firstFrameReady", false) &&
            web_video::FirstFrameValid(reportedWidth, reportedHeight,
                                       readyState);
        auto const latch = web_video::LatchLoaded(
            {m_state.loaded, m_state.firstFrameReady},
            Bool(message, L"loaded", false), reportedFirstFrame);
        m_state.loaded = latch.loaded;
        m_state.firstFrameReady = latch.firstFrameReady;
        // The one reveal: surface stays invisible from Attach
        // and Load until the page proves a frame at the flip
        // position. Checked against the recorded flag so a
        // re-attached surface mid-clip reveals on its next
        // status instead of staying hidden.
        reveal = m_state.firstFrameReady &&
                 (!m_surfaceVisible || !m_surfaceVisibleAcked) &&
                 m_surfaceActive && !m_windowOccluded;
        m_state.playing = Bool(message, L"playing", false);
        m_state.buffering = Bool(message, L"buffering", false);
        m_state.ended = Bool(message, L"ended", false);
        // Page input is untrusted range-wise: clamp everything
        // before it reaches JS/SMTC or the watchdog.
        m_state.positionMs = web_video::FiniteClamp(
            Num(message, L"positionMs", m_state.positionMs), 0,
            24.0 * 60 * 60 * 1000, m_state.positionMs);
        m_state.durationMs = web_video::FiniteClamp(
            Num(message, L"durationMs", m_state.durationMs), 0,
            24.0 * 60 * 60 * 1000, 0);
        m_state.volume = web_video::FiniteClamp(
            Num(message, L"volume", m_state.volume), 0, 1, 1);
        m_state.muted = Bool(message, L"muted", m_state.muted);
        m_state.rate = web_video::FiniteClamp(
            Num(message, L"rate", m_state.rate), 0.25, 4, 1);
        m_state.width = reportedWidth;
        m_state.height = reportedHeight;
        {
          int64_t const now = NowSteadyMs();
          if (m_state.playing &&
              m_state.positionMs > m_lastProgressPositionMs + 100) {
            m_lastProgressPositionMs = m_state.positionMs;
            m_lastProgressMs = now;
          }
          if (!m_state.buffering) m_lastProgressMs = now;
        }
        if (m_state.loaded && !wasLoaded) {
          m_loadedMs = NowSteadyMs();
          m_seekStartedMs = 0;
          m_lastProgressMs = m_loadedMs;
          m_lastProgressPositionMs = m_state.positionMs;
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
          m_dashVideoUri.clear();
          m_dashAudioUri.clear();
          m_dashVideoHeaders.clear();
          m_dashAudioHeaders.clear();
          m_currentLoadJson.clear();
          m_state.playing = false;
          m_state.buffering = false;
          // No black last frame left over the cover.
          collapse = true;
        }
        // Coalesce status notifies: timeupdate already throttles
        // page-side, but waiting/seek/pause bursts could still
        // flood the dispatcher/JS bridge. Transitions (loaded,
        // ended, reveal) always notify immediately.
        {
          int64_t const now = NowSteadyMs();
          notify = settled || ended || reveal ||
                   now - m_lastStatusNotifyMs >= 100;
          if (notify) m_lastStatusNotifyMs = now;
        }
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
  if (reloadPage) {
    webview2::CoreWebView2 core{nullptr};
    winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{
        nullptr};
    {
      std::lock_guard lock(m_mutex);
      core = m_core;
      dispatcher = m_dispatcher;
    }
    if (core && dispatcher) {
      auto navigate = [core] {
        try {
          core.Navigate(winrt::hstring(
              L"https://lomatunes-video.local/index.html"));
        } catch (...) {
        }
      };
      try {
        if (dispatcher.HasThreadAccess()) navigate();
        else dispatcher.TryEnqueue(navigate);
      } catch (...) {
      }
    }
  }
  if (!pendingLoad.empty()) {
    // Load first, then queued commands (pause/seek/volume issued
    // during the flip) in their queued order.
    uint64_t loadGeneration = 0;
    {
      std::lock_guard lock(m_mutex);
      loadGeneration = m_loadGeneration;
      m_loadPostedMs = NowSteadyMs();
      // Seek clock starts at the page's seek-start stage, not
      // here (see there): slow buffering is not a seek failure.
      m_seekStartedMs = 0;
      m_lastProgressMs = m_loadPostedMs;
    }
    PostCommand(pendingLoad, web_video::CommandKind::kLoad,
                loadGeneration);
  }
  if (flushQueue) FlushCommandQueue();
  if (collapse) {
    PostCommand("{\"type\":\"unload\",\"generation\":" +
                    std::to_string(generation) + "}",
                web_video::CommandKind::kUnload, generation);
    SetSurfaceVisible(false, generation);
  }
  // Reveal before notifying JS: the frame is already there
  // when the loading overlay comes off, never a grey flash
  // between overlay removal and surface show.
  // No retry-budget refill from status ticks: a reveal that
  // keeps failing stays bounded per desired-state request.
  if (reveal) SetSurfaceVisible(true, generation);
  if (notify) Notify(ended);
}

uint64_t WebVideoEngine::FailLocked(std::string code,
                                    std::string message,
                                    int httpStatus) {
  m_headers.clear();
  m_localMediaPath.clear();
  m_localMediaSegment.clear();
  m_proxyUri.clear();
  m_dashVideoUri.clear();
  m_dashAudioUri.clear();
  m_dashVideoHeaders.clear();
  m_dashAudioHeaders.clear();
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
  m_commandQueue.Clear();
  // Watchdog stage timers die with the load: a stale seek/
  // progress clock must not fail (or stall-judge) the next one.
  m_seekStartedMs = 0;
  m_loadedMs = 0;
  m_loadPostedMs = 0;
  m_lastProgressMs = 0;
  m_lastProgressPositionMs = -1;
  m_suspendedPlaying = false;
  return m_loadGeneration;
}

void WebVideoEngine::NotifyFailure(uint64_t generation) {
  m_cv.notify_all();
  // Only unload/hide when this generation is still current: a
  // superseded load's failure tail must not erase the new clip.
  bool current = false;
  {
    std::lock_guard lock(m_mutex);
    current = generation == m_loadGeneration;
  }
  if (current) {
    PostCommand("{\"type\":\"unload\",\"generation\":" +
                    std::to_string(generation) + "}",
                web_video::CommandKind::kUnload, generation);
    SetSurfaceVisible(false, generation);
  }
  Notify(false);
}

void WebVideoEngine::Fail(std::string code, std::string message,
                          int httpStatus) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    generation = m_loadGeneration;
  }
  FailForGeneration(generation, std::move(code), std::move(message),
                    httpStatus);
}

void WebVideoEngine::FailForGeneration(uint64_t generation,
                                       std::string code,
                                       std::string message,
                                       int httpStatus) {
  {
    std::lock_guard lock(m_mutex);
    if (generation != m_loadGeneration) {
      // Late/spurious error for a superseded clip: never drop
      // the clip now playing.
      player_log::Write("webvideo fail stale generation ignored code=" +
                        code);
      return;
    }
    FailLocked(std::move(code), std::move(message), httpStatus);
  }
  NotifyFailure(generation);
}

void WebVideoEngine::SetSurfaceVisible(bool visible,
                                       uint64_t generation) {
  {
    std::lock_guard lock(m_mutex);
    if (generation != 0 && generation != m_loadGeneration) return;
    // A changed desired state is a new request with a fresh
    // bounded budget. Re-applying the same unacked state (status
    // reveal ticks, watchdog) must not refill it every tick:
    // refill at most once per 10s, so retries stay bounded.
    int64_t const now = NowSteadyMs();
    if (visible != m_surfaceVisible || m_surfaceVisibleAcked ||
        now - m_surfaceVisibleResetMs >= 10000) {
      ++m_surfaceVisibleSeq;
      m_surfaceVisibleAttempts = 0;
      m_surfaceVisibleAcked = false;
      m_surfaceVisibleResetMs = now;
    }
    m_surfaceVisible = visible;
  }
  player_log::Write(std::string("webvideo surface visible=") +
                    (visible ? "1" : "0"));
  ApplySurfaceVisible();
}

void WebVideoEngine::ApplySurfaceVisible() {
  // Bounded total tries per desired-state request, however the
  // retries are triggered (retry timer, watchdog piggyback,
  // status reveal): none of them refills the budget.
  constexpr int kMaxAttempts = 8;
  std::function<bool(bool)> setVisible;
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  bool visible = false;
  uint64_t seq = 0;
  {
    std::lock_guard lock(m_mutex);
    if (m_surfaceVisibleAcked) return;
    if (m_surfaceVisibleAttempts >= kMaxAttempts) return;
    visible = m_surfaceVisible;
    seq = m_surfaceVisibleSeq;
    setVisible = m_setSurfaceVisible;
    dispatcher = m_dispatcher;
  }
  if (!setVisible || !dispatcher) {
    // No surface/STA yet (async creation): the recorded desired
    // state applies at Attach / first-frame reveal. Not counted
    // against the budget -- nothing was attempted.
    return;
  }
  {
    std::lock_guard lock(m_mutex);
    if (seq != m_surfaceVisibleSeq || m_surfaceVisibleAcked) return;
    ++m_surfaceVisibleAttempts;
  }
  auto apply = [this, setVisible, visible, seq] {
    {
      // A queued apply for a superseded request must not flip
      // the surface back, nor ack the newer request by matching
      // its value alone (false-positive ack).
      std::lock_guard lock(m_mutex);
      if (seq != m_surfaceVisibleSeq) return;
    }
    bool acked = false;
    try {
      acked = setVisible(visible);
    } catch (...) {
      acked = false;
    }
    bool retry = false;
    bool exhausted = false;
    {
      std::lock_guard lock(m_mutex);
      if (seq == m_surfaceVisibleSeq &&
          m_surfaceVisible == visible) {
        m_surfaceVisibleAcked = acked;
        retry = !acked &&
                m_surfaceVisibleAttempts < kMaxAttempts;
        exhausted = !acked && !retry;
      }
    }
    if (retry) {
      // Bounded retry on the UI dispatcher timer, never a
      // one-shot dispatch that can be lost in silence. The
      // holder keeps the timer alive until it ticks and is
      // cleared inside the tick: capturing the timer itself in
      // its own handler was a reference cycle that leaked it.
      winrt::Microsoft::UI::Dispatching::DispatcherQueue queue{nullptr};
      {
        std::lock_guard lock(m_mutex);
        queue = m_dispatcher;
      }
      if (queue) {
        try {
          auto timer = queue.CreateTimer();
          timer.Interval(std::chrono::milliseconds(300));
          timer.IsRepeating(false);
          auto holder = std::make_shared<
              winrt::Microsoft::UI::Dispatching::
                  DispatcherQueueTimer>(timer);
          timer.Tick([this, holder](
                         winrt::Microsoft::UI::Dispatching::
                             DispatcherQueueTimer const&,
                         winrt::Windows::Foundation::IInspectable const&) {
            *holder = nullptr;
            ApplySurfaceVisible();
          });
          timer.Start();
        } catch (...) {
        }
      }
    } else if (exhausted) {
      player_log::Write("webvideo surface visible unacked");
    }
  };
  try {
    if (dispatcher.HasThreadAccess()) {
      apply();
    } else if (!dispatcher.TryEnqueue(apply)) {
      player_log::Write("webvideo surface visible enqueue failed");
      // Counted as an attempt above; the watchdog piggyback may
      // retry within the same bounded budget.
    }
  } catch (...) {
  }
}

void WebVideoEngine::PostCommand(std::string json,
                                 web_video::CommandKind kind,
                                 uint64_t generation) {
  // Queued older commands go first: a command requeued after a
  // failed enqueue/post used to sit in the queue until the next
  // page-ready (which, on an already-ready page, never comes),
  // while newer commands posted straight past it -- a queued
  // pause overtaken by a play, a seek lost entirely. Flush
  // before posting anything newer. Load/unload are exempt:
  // queued transport belongs AFTER its load, and an unload
  // supersedes the queue instead of draining it into the page.
  if (kind != web_video::CommandKind::kLoad &&
      kind != web_video::CommandKind::kUnload) {
    bool flushFirst = false;
    {
      std::lock_guard lock(m_mutex);
      flushFirst = m_pageReady && m_core && !m_flushingCommandQueue &&
                   !m_commandQueue.Empty();
    }
    if (flushFirst) FlushCommandQueue();
  }
  webview2::CoreWebView2 core{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  {
    std::lock_guard lock(m_mutex);
    if (generation == 0) generation = m_loadGeneration;
    // A newer surface is still creating: commands belong to its
    // page, not the old core's. Queue them for its handshake.
    bool const newerSurfacePending =
        m_pendingSurfaceGeneration != 0 &&
        m_pendingSurfaceGeneration != m_attachedSurfaceGeneration;
    if (!m_coreReady || !m_pageReady || !m_core ||
        newerSurfacePending) {
      m_commandQueue.Push({kind, generation, json});
      return;
    }
    core = m_core;
    dispatcher = m_dispatcher;
  }
  auto post = [this, core, json, kind, generation] {
    try {
      core.PostWebMessageAsJson(winrt::to_hstring(json));
    } catch (...) {
      // Delivery failed on the STA: requeue for the next
      // handshake/flush instead of losing the command.
      std::lock_guard lock(m_mutex);
      m_commandQueue.Push({kind, generation, json});
    }
  };
  if (!dispatcher) {
    std::lock_guard lock(m_mutex);
    m_commandQueue.Push({kind, generation, json});
    return;
  }
  try {
    if (dispatcher.HasThreadAccess()) {
      post();
    } else if (!dispatcher.TryEnqueue(post)) {
      player_log::Write("webvideo command enqueue failed queued");
      std::lock_guard lock(m_mutex);
      m_commandQueue.Push({kind, generation, json});
    }
  } catch (...) {
    std::lock_guard lock(m_mutex);
    m_commandQueue.Push({kind, generation, json});
  }
}

void WebVideoEngine::FlushCommandQueue() {
  std::vector<web_video::QueuedCommand> commands;
  {
    std::lock_guard lock(m_mutex);
    if (!m_pageReady || !m_core || m_flushingCommandQueue) return;
    // A newer surface still creating owns the next page:
    // draining now would post to the old core (or requeue in
    // coalesced order). Its handshake flushes.
    if (m_pendingSurfaceGeneration != 0 &&
        m_pendingSurfaceGeneration != m_attachedSurfaceGeneration) {
      return;
    }
    m_flushingCommandQueue = true;
    commands = m_commandQueue.DrainForGeneration(m_loadGeneration);
  }
  for (auto& command : commands) {
    PostCommand(std::move(command.json), command.kind,
                command.generation);
  }
  {
    std::lock_guard lock(m_mutex);
    m_flushingCommandQueue = false;
  }
}

void WebVideoEngine::StartWatchdogLocked() {
  // Caller holds m_mutex. The timer is created on the surface
  // dispatcher; creation from another thread is supported by
  // DispatcherQueue, and Tick always runs on that STA.
  if (!m_dispatcher) return;
  if (m_watchdogTimer &&
      SameDispatcher(m_watchdogDispatcher, m_dispatcher)) {
    return;
  }
  if (m_watchdogTimer) {
    // Dispatcher changed under the timer (new surface): the old
    // timer is bound to a dead STA and would never tick again.
    try { m_watchdogTimer.Stop(); } catch (...) {}
    try { m_watchdogTick.revoke(); } catch (...) {}
    m_watchdogTimer = nullptr;
    m_watchdogDispatcher = nullptr;
  }
  try {
    m_watchdogTimer = m_dispatcher.CreateTimer();
    m_watchdogDispatcher = m_dispatcher;
    m_watchdogTimer.Interval(std::chrono::seconds(1));
    m_watchdogTimer.IsRepeating(true);
    m_watchdogTick = m_watchdogTimer.Tick(
        winrt::auto_revoke,
        [this](winrt::Microsoft::UI::Dispatching::
                   DispatcherQueueTimer const&,
               winrt::Windows::Foundation::IInspectable const&) {
          try {
            WatchdogTick();
          } catch (...) {
          }
        });
    m_watchdogTimer.Start();
  } catch (...) {
    m_watchdogTimer = nullptr;
    m_watchdogDispatcher = nullptr;
  }
}

void WebVideoEngine::WatchdogTick() {
  web_video::WatchdogInput input;
  uint64_t generation = 0;
  webview2::CoreWebView2 core{nullptr};
  {
    std::lock_guard lock(m_mutex);
    input.active = m_state.active;
    input.pageReady = m_pageReady;
    input.loaded = m_state.loaded;
    input.firstFrameReady = m_state.firstFrameReady;
    input.playingIntent = m_state.playing || m_state.buffering;
    input.buffering = m_state.buffering;
    input.ended = m_state.ended;
    input.nowMs = NowSteadyMs();
    input.attachMs = m_expectingPageReady ? m_attachMs : 0;
    input.loadPostedMs = m_loadPostedMs;
    input.seekStartedMs = m_seekStartedMs;
    input.loadedMs = m_loadedMs;
    input.lastProgressMs = m_lastProgressMs;
    input.handshakeRetryUsed = m_handshakeRetryUsed;
    generation = m_loadGeneration;
    core = m_core;
    // Suspended (inactive/minimized) clips are paused on
    // purpose: no stall/first-frame failure while hidden.
    if (!m_surfaceActive || m_windowOccluded) {
      input.buffering = false;
      input.loadedMs = 0;
      input.seekStartedMs = 0;
      if (m_lastProgressMs > 0) m_lastProgressMs = input.nowMs;
    }
  }
  auto const action = web_video::EvaluateWatchdog(input);
  switch (action) {
    case web_video::WatchdogAction::kNone:
      // Reveal retry piggyback: an unacked desired visibility
      // is re-applied until the view confirms it.
      {
        bool unacked = false;
        {
          std::lock_guard lock(m_mutex);
          unacked = !m_surfaceVisibleAcked &&
                    m_setSurfaceVisible != nullptr;
        }
        // Bounded inside ApplySurfaceVisible: this piggyback
        // cannot refill the retry budget every second.
        if (unacked) ApplySurfaceVisible();
      }
      // Command-queue piggyback: a command requeued after a
      // failed enqueue/post on an already-ready page has no
      // next handshake to flush it; drain it here within a
      // second instead of losing it until the next flip.
      FlushCommandQueue();
      return;
    case web_video::WatchdogAction::kRetryHandshake: {
      {
        std::lock_guard lock(m_mutex);
        if (!m_expectingPageReady || m_pageReady) return;
        m_handshakeRetryUsed = true;
        m_attachMs = NowSteadyMs();
      }
      player_log::Write("webvideo handshake retry navigate");
      if (core) {
        try {
          core.Navigate(winrt::hstring(
              L"https://lomatunes-video.local/index.html"));
        } catch (...) {
        }
      }
      return;
    }
    case web_video::WatchdogAction::kFailHandshake:
      {
        std::lock_guard lock(m_mutex);
        m_expectingPageReady = false;
        m_coreFailed = true;
        m_recoveryInProgress = false;
      }
      player_log::Write("webvideo handshake timeout");
      FailForGeneration(generation, "WEBVIDEO_PAGE_ERROR",
                        "A pagina local do videoclipe nao carregou.");
      return;
    case web_video::WatchdogAction::kFailSeekTimeout:
      player_log::Write("webvideo seek watchdog timeout");
      FailForGeneration(generation, "WEBVIDEO_SEEK_TIMEOUT",
                        "O videoclipe nao alcancou a posicao.");
      return;
    case web_video::WatchdogAction::kFailFirstFrameTimeout:
      player_log::Write("webvideo first-frame watchdog timeout");
      FailForGeneration(generation, "WEBVIDEO_FIRST_FRAME_TIMEOUT",
                        "O videoclipe nao apresentou imagem.");
      return;
    case web_video::WatchdogAction::kFailStalled:
      player_log::Write("webvideo stall watchdog timeout");
      FailForGeneration(generation, "WEBVIDEO_STALLED",
                        "O videoclipe parou de carregar.");
      return;
  }
}

WebVideoState WebVideoEngine::Load(
    std::string uri,
    std::vector<std::pair<std::wstring, std::wstring>> headers,
    double positionMs, bool shouldPlay, double volume, bool muted,
    double rate, std::string title, std::string artist,
    std::string album, std::string artworkUrl,
    WebVideoDashSource dash) {
  // Sanitize numeric inputs once: NaN/negative/huge values in
  // the hand-built JSON lost the load command entirely.
  positionMs = web_video::FiniteClamp(positionMs, 0,
                                      24.0 * 60 * 60 * 1000, 0);
  volume = web_video::FiniteClamp(volume, 0, 1, 1);
  rate = web_video::FiniteClamp(rate, 0.25, 4, 1);
  // Artwork is fetched by the page outside the media filters:
  // https only, bounded length.
  if (artworkUrl.rfind("https://", 0) != 0 || artworkUrl.size() > 2048) {
    artworkUrl.clear();
  }
  // In-flow DASH: both sides must be signed googlevideo URLs
  // (the proxy intercepts nothing else); the manifest itself is
  // local text with virtual-host BaseURLs, handed to the page.
  bool const dashLoad = dash.present();
  ResolvedSource resolved;
  if (dashLoad) {
    auto const videoCheck = ResolveSource(dash.videoUri);
    auto const audioCheck = ResolveSource(dash.audioUri);
    if (!videoCheck.errorCode.empty() ||
        !audioCheck.errorCode.empty() ||
        dash.manifest.size() > 256 * 1024) {
      resolved.errorCode = "STREAM_INCOMPATIBLE_FORMAT";
      resolved.error =
          "O videoclipe em fluxo precisa de video e audio MP4.";
    } else {
      resolved.pageUri = uri;
    }
  } else {
    resolved = ResolveSource(uri);
  }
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
    m_proxyUri = dashLoad || !resolved.mediaPath.empty()
                     ? ""
                     : resolved.pageUri;
    m_dashVideoUri = dashLoad ? dash.videoUri : "";
    m_dashAudioUri = dashLoad ? dash.audioUri : "";
    m_dashVideoHeaders = dashLoad
        ? http_range::SanitizeWebHeaders(dash.videoHeaders)
        : std::vector<std::pair<std::wstring, std::wstring>>{};
    m_dashAudioHeaders = dashLoad
        ? http_range::SanitizeWebHeaders(dash.audioHeaders)
        : std::vector<std::pair<std::wstring, std::wstring>>{};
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
    m_state.positionMs = positionMs;
    m_state.volume = volume;
    m_state.muted = muted;
    m_state.rate = rate;
    m_commandQueue.Clear();
    m_loadPostedMs = 0;
    m_seekStartedMs = 0;
    m_loadedMs = 0;
    m_lastProgressMs = NowSteadyMs();
    m_lastProgressPositionMs = positionMs;
    StartWatchdogLocked();
    // A Load during ProcessFailed recovery queues for the
    // recovery page-ready instead of rejecting on the failed
    // flag the recovery itself set: the recovery navigation is
    // already in flight and its handshake releases the pending
    // load (and clears the flag). Rejecting here made every
    // flip that raced a renderer death fail even though the
    // surface was already coming back. No recovery in flight
    // (browser-process death, handshake failure) still rejects
    // immediately, and a recovery that never readies settles
    // this load through the handshake watchdog.
    bool const recoveryQueueing =
        m_recoveryInProgress && m_expectingPageReady && m_core;
    if (!resolved.errorCode.empty() ||
        (m_coreFailed && !recoveryQueueing)) {
      // Rejected loads retain nothing: no headers, no local
      // binding, no proxy URI for a stale request to use.
      m_headers.clear();
      m_localMediaPath.clear();
      m_localMediaSegment.clear();
      m_proxyUri.clear();
      m_dashVideoUri.clear();
      m_dashAudioUri.clear();
      m_dashVideoHeaders.clear();
      m_dashAudioHeaders.clear();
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
    // Only tear down the page when still current: a newer load
    // may already own the surface.
    bool current = false;
    {
      std::lock_guard lock(m_mutex);
      current = generation == m_loadGeneration;
    }
    if (current) {
      PostCommand("{\"type\":\"unload\",\"generation\":" +
                      std::to_string(generation) + "}",
                  web_video::CommandKind::kUnload, generation);
      SetSurfaceVisible(false, generation);
    }
    return rejected;
  }
  std::string json = "{\"type\":\"load\",\"v\":1,\"generation\":" +
                     std::to_string(generation) + ",\"uri\":\"" +
                     JsonEscape(resolved.pageUri) +
                     "\",\"positionMs\":" +
                     web_video::FormatJsonNumber(positionMs, 0) +
                     ",\"shouldPlay\":" + (shouldPlay ? "true" : "false") +
                     ",\"volume\":" +
                     web_video::FormatJsonNumber(volume, 1) +
                     ",\"muted\":" + (muted ? "true" : "false") +
                     ",\"rate\":" + web_video::FormatJsonNumber(rate, 1) +
                     ",\"resizeMode\":\"" + JsonEscape(resizeMode) +
                     "\",\"title\":\"" + JsonEscape(title) +
                     "\",\"artist\":\"" + JsonEscape(artist) +
                     "\",\"album\":\"" + JsonEscape(album) +
                     "\",\"artworkUrl\":\"" + JsonEscape(artworkUrl) +
                     "\"" +
                     (dashLoad ? ",\"dashManifest\":\"" +
                                     JsonEscape(dash.manifest) + "\""
                               : "") +
                     "}";
  // Hide before the load command is queued/posted, and stay
  // hidden until the first-frame status reveals the surface:
  // showing at load start painted the grey empty WebView2
  // over/under the loading overlay while the clip buffered.
  SetSurfaceVisible(false, generation);
  player_log::Write(
      std::string("webvideo load begin kind=") +
      (dashLoad ? "dash-stream"
                : resolved.mediaPath.empty() ? "remote-mp4"
                                             : "local-mp4") +
      " generation=" + std::to_string(generation));
  {
    std::lock_guard lock(m_mutex);
    if (generation != m_loadGeneration) {
      WebVideoState superseded;
      superseded.errorCode = "WEBVIDEO_LOAD_SUPERSEDED";
      superseded.error = "O videoclipe foi substituido por outra faixa.";
      return superseded;
    }
    // A newer surface still creating owns the next page: queue
    // for its handshake instead of posting to the old core.
    pageReady = m_pageReady &&
                !(m_pendingSurfaceGeneration != 0 &&
                  m_pendingSurfaceGeneration !=
                      m_attachedSurfaceGeneration);
    m_currentLoadJson = json;
    // Exactly one delivery: post now when the page is ready, or
    // queue for the ready handler to post once. Never both.
    if (!pageReady) m_pendingLoadJson = json;
  }
  if (pageReady) {
    // The local file (if any) was recorded under the lock above,
    // before the page can set its src, so the intercepted media
    // request always resolves against this load's file.
    {
      std::lock_guard lock(m_mutex);
      m_loadPostedMs = NowSteadyMs();
      // Seek clock starts at the page's seek-start stage, not
      // at load-post (slow buffering is not a seek failure).
      m_seekStartedMs = 0;
      m_lastProgressMs = m_loadPostedMs;
    }
    PostCommand(json, web_video::CommandKind::kLoad, generation);
    FlushCommandQueue();
  }
  // Bounded wait for canplay/error. Two phases: first-flip core
  // + page creation, then the media itself. Total stays under
  // the JS 35s bridge guard. Timeout is an error, never a retry
  // loop: JS restores audio, same containment as 0.5.7.
  std::unique_lock lock(m_mutex);
  // Surface ack: if no Fabric surface has ever begun creation,
  // give mounting a short grace, then fail distinctly instead
  // of parking the flip for the full 30s with audio stopped.
  if (!m_pageReady && !m_core && m_pendingSurfaceGeneration == 0 &&
      m_surfaceGeneration == 0) {
    m_cv.wait_for(lock, std::chrono::seconds(2), [this, generation] {
      return m_pageReady || m_loadSettled ||
             generation != m_loadGeneration || m_core ||
             m_pendingSurfaceGeneration != 0;
    });
    if (generation == m_loadGeneration && !m_loadSettled && !m_core &&
        m_pendingSurfaceGeneration == 0 && !m_pageReady) {
      m_state.active = false;
      m_state.buffering = false;
      m_state.errorCode = "WEBVIDEO_SURFACE_NOT_MOUNTED";
      m_state.error = "A superficie do videoclipe nao montou.";
      m_loadSettled = true;
      m_pendingLoadJson.clear();
      m_currentLoadJson.clear();
      m_headers.clear();
      m_localMediaPath.clear();
      m_localMediaSegment.clear();
      m_proxyUri.clear();
      m_dashVideoUri.clear();
      m_dashAudioUri.clear();
      m_dashVideoHeaders.clear();
      m_dashAudioHeaders.clear();
      player_log::Write("webvideo load surface not mounted");
      return m_state;
    }
  }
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
    m_dashVideoUri.clear();
    m_dashAudioUri.clear();
    m_dashVideoHeaders.clear();
    m_dashAudioHeaders.clear();
    m_state.active = false;
    player_log::Write("webvideo load timeout generation=" +
                      std::to_string(generation) + " coreReady=" +
                      (m_coreReady ? "1" : "0") + " pageReady=" +
                      (m_pageReady ? "1" : "0"));
    lock.unlock();
    // Revalidate: a newer load may have taken the surface in
    // the unlock window.
    bool current = false;
    {
      std::lock_guard guard(m_mutex);
      current = generation == m_loadGeneration;
    }
    if (current) {
      PostCommand("{\"type\":\"unload\",\"generation\":" +
                      std::to_string(generation) + "}",
                  web_video::CommandKind::kUnload, generation);
      SetSurfaceVisible(false, generation);
    }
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

void WebVideoEngine::SetFullscreenKeyReleaseCallback(
    std::function<void(bool)> callback) {
  std::lock_guard lock(m_mutex);
  m_onFullscreenKeyRelease = std::move(callback);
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
    m_dashVideoUri.clear();
    m_dashAudioUri.clear();
    m_dashVideoHeaders.clear();
    m_dashAudioHeaders.clear();
    m_commandQueue.Clear();
    m_seekStartedMs = 0;
    m_loadedMs = 0;
    m_state = WebVideoState{};
    m_state.errorCode = "WEBVIDEO_LOAD_SUPERSEDED";
    m_state.error = "O videoclipe foi substituido por outra faixa.";
  }
  m_cv.notify_all();
  PostCommand("{\"type\":\"unload\",\"generation\":" +
                  std::to_string(generation) + "}",
              web_video::CommandKind::kUnload, generation);
  SetSurfaceVisible(false, generation);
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
                  std::to_string(generation) + "}",
              web_video::CommandKind::kPlay, generation);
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
                  std::to_string(generation) + "}",
              web_video::CommandKind::kPause, generation);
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
                  std::to_string(generation) + "}",
              web_video::CommandKind::kStop, generation);
  // No black stopped frame left over the cover.
  SetSurfaceVisible(false, generation);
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
    m_dashVideoUri.clear();
    m_dashAudioUri.clear();
    m_dashVideoHeaders.clear();
    m_dashAudioHeaders.clear();
    m_localMediaPath.clear();
    m_localMediaSegment.clear();
    m_state = WebVideoState{};
  }
  m_cv.notify_all();
  PostCommand("{\"type\":\"unload\",\"generation\":" +
                  std::to_string(generation) + "}",
              web_video::CommandKind::kUnload, generation);
  SetSurfaceVisible(false, generation);
}
void WebVideoEngine::SeekTo(double positionMs) {
  positionMs = web_video::FiniteClamp(positionMs, 0,
                                      24.0 * 60 * 60 * 1000, 0);
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    if (m_state.durationMs > 0) {
      positionMs = std::min(positionMs, m_state.durationMs);
    }
    m_state.positionMs = positionMs;
    if (m_state.durationMs <= 0 ||
        positionMs < m_state.durationMs - 350) {
      m_state.ended = false;
    }
    m_lastProgressMs = NowSteadyMs();
    m_lastProgressPositionMs = positionMs;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"seek\",\"generation\":" +
                  std::to_string(generation) + ",\"positionMs\":" +
                  web_video::FormatJsonNumber(positionMs, 0) + "}",
              web_video::CommandKind::kSeek, generation);
}
void WebVideoEngine::SetVolume(double volume) {
  volume = web_video::FiniteClamp(volume, 0, 1, 1);
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.volume = volume;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"volume\",\"generation\":" +
              std::to_string(generation) + ",\"volume\":" +
                  web_video::FormatJsonNumber(volume, 1) + "}",
              web_video::CommandKind::kVolume, generation);
}
void WebVideoEngine::SetMuted(bool muted) {
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.muted = muted;
    generation = m_loadGeneration;
  }
  // Kind + generation like every sibling command: kOther/0
  // neither coalesced in the pre-ready queue nor drained with
  // its load generation.
  PostCommand("{\"type\":\"muted\",\"generation\":" +
                  std::to_string(generation) + ",\"muted\":" +
                  (muted ? "true" : "false") + "}",
              web_video::CommandKind::kMuted, generation);
}
void WebVideoEngine::SetRate(double rate) {
  rate = web_video::FiniteClamp(rate, 0.25, 4, 1);
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    m_state.rate = rate;
    generation = m_loadGeneration;
  }
  PostCommand("{\"type\":\"rate\",\"generation\":" +
              std::to_string(generation) + ",\"rate\":" +
                  web_video::FormatJsonNumber(rate, 1) + "}",
              web_video::CommandKind::kRate, generation);
}
void WebVideoEngine::ReportError(std::string code, std::string message) {
  Fail(std::move(code), std::move(message));
}
WebVideoState WebVideoEngine::State() {
  std::lock_guard lock(m_mutex);
  WebVideoState state = m_state;
  state.surfaceMounted =
      m_core != nullptr || m_pendingSurfaceGeneration != 0;
  state.coreReady = m_coreReady;
  state.pageReady = m_pageReady;
  state.surfaceVisible = m_surfaceVisible && m_surfaceVisibleAcked;
  state.lastMouseActivityMs = m_lastMouseActivityMs;
  state.cursorHidden = m_cursorHidden;
  return state;
}

}  // namespace lomatunes
