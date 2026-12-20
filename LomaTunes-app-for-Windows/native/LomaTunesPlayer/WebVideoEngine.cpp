#include "pch.h"
#include "WebVideoEngine.h"
#include "PlayerLog.h"

#include <winrt/Windows.Data.Json.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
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
  var hls=null, generation=0, lastPost=0;
  function post(obj){ obj.generation=generation;
    try{ chrome.webview.postMessage(JSON.stringify(obj)); }catch(e){} }
  function state(extra){
    var o={type:'status',loaded:v.readyState>=3,playing:!v.paused&&!v.ended,
      buffering:v.readyState<3&&!v.paused,ended:v.ended,
      positionMs:Math.round((v.currentTime||0)*1000),
      durationMs:isFinite(v.duration)?Math.round(v.duration*1000):0,
      volume:v.volume,muted:v.muted,rate:v.playbackRate,
      width:v.videoWidth||0,height:v.videoHeight||0};
    if(extra) for(var k in extra) o[k]=extra[k];
    post(o);
  }
  function fail(code,http){ post({type:'error',code:code,httpStatus:http||0}); }
  function destroyHls(){ if(hls){ try{hls.destroy();}catch(e){} hls=null; } }
  function load(msg){
    generation=msg.generation||0;
    destroyHls();
    v.pause(); v.removeAttribute('src'); v.load();
    v.volume=msg.volume; v.muted=!!msg.muted; v.playbackRate=msg.rate||1;
    v.style.objectFit=msg.resizeMode==='cover'?'cover':
      msg.resizeMode==='stretch'?'fill':'contain';
    var startAt=Math.max(0,(msg.positionMs||0)/1000);
    var seeked=false;
    function applyStart(){
      if(seeked) return; seeked=true;
      if(startAt>0&&isFinite(v.duration)&&startAt<v.duration-0.35){
        try{v.currentTime=startAt;}catch(e){}
      }
      if(msg.shouldPlay){ var p=v.play(); if(p) p.catch(function(){}); }
      state();
    }
    v.onloadedmetadata=applyStart;
    if(msg.adaptive){
      if(window.Hls&&Hls.isSupported()){
        hls=new Hls({capLevelToPlayerSize:false,maxBufferLength:30,
          backBufferLength:30,enableWorker:true});
        hls.on(Hls.Events.MANIFEST_PARSED,function(ev,data){
          // Containment cap kept: highest variant at or below 720p.
          var best=-1;
          (data.levels||[]).forEach(function(level,i){
            if(level.height&&level.height<=720&&
               (best<0||level.height>data.levels[best].height)) best=i;
          });
          if(best>=0){ hls.autoLevelCapping=best; hls.currentLevel=best; }
          applyStart();
        });
        hls.on(Hls.Events.ERROR,function(ev,data){
          if(!data||!data.fatal) return;
          var http=(data.response&&data.response.code)||0;
          fail(http===403||http===410?'STREAM_URL_EXPIRED':
            data.type===Hls.ErrorTypes.NETWORK_ERROR?
              'WEBVIDEO_NETWORK_ERROR':'WEBVIDEO_DECODE_ERROR',http);
        });
        hls.loadSource(msg.uri);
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
  v.addEventListener('canplay',function(){ state(); });
  v.addEventListener('playing',function(){ state(); });
  v.addEventListener('pause',function(){ state(); });
  v.addEventListener('waiting',function(){ state(); });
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
    fail(code===4?'WEBVIDEO_DECODE_ERROR':'WEBVIDEO_NETWORK_ERROR',0);
  },true);
  chrome.webview.addEventListener('message',function(ev){
    var msg=ev.data;
    if(typeof msg==='string'){ try{msg=JSON.parse(msg);}catch(e){return;} }
    if(!msg||!msg.type) return;
    if(msg.type==='load'){ load(msg); return; }
    if(msg.generation&&msg.generation!==generation) return;
    switch(msg.type){
      case 'play': var p=v.play(); if(p) p.catch(function(){}); break;
      case 'pause': v.pause(); break;
      case 'stop': v.pause(); try{v.currentTime=0;}catch(e){} state(); break;
      case 'unload': destroyHls(); v.pause();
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
  m_resourceResponse.revoke();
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
  // replay its User-Agent/Referer/Origin (allowlist only, never
  // logged) on media requests, like the native transports did.
  core.AddWebResourceRequestedFilter(
      L"https://*.googlevideo.com/*",
      webview2::CoreWebView2WebResourceContext::All);
  m_resourceRequested = core.WebResourceRequested(
      winrt::auto_revoke,
      [this](webview2::CoreWebView2 const&,
             webview2::CoreWebView2WebResourceRequestedEventArgs const& args) {
        try {
          std::vector<std::pair<std::wstring, std::wstring>> headers;
          {
            std::lock_guard lock(m_mutex);
            headers = m_headers;
          }
          auto requestHeaders = args.Request().Headers();
          for (auto const& header : headers) {
            requestHeaders.SetHeader(winrt::hstring(header.first),
                                     winrt::hstring(header.second));
          }
        } catch (...) {
        }
      });
  // hls.js fetches manifest/segments cross-origin from the local
  // page; allow that one origin read on media responses.
  m_resourceResponse = core.WebResourceResponseReceived(
      winrt::auto_revoke,
      [](webview2::CoreWebView2 const&,
         webview2::CoreWebView2WebResourceResponseReceivedEventArgs const&
             args) {
        try {
          std::wstring uri(args.Request().Uri());
          if (uri.find(L".googlevideo.com/") == std::wstring::npos) return;
          args.Response().Headers().AppendHeader(
              L"Access-Control-Allow-Origin", L"*");
        } catch (...) {
        }
      });
}

void WebVideoEngine::OnPageMessage(std::string json) {
  JsonObject message;
  try {
    message = JsonObject::Parse(winrt::to_hstring(json));
  } catch (...) {
    return;
  }
  auto type = Str(message, L"type");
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
    if (type == "error") {
      m_state.loaded = false;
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
  if (type == "error") SetSurfaceVisible(false);
  Notify(ended);
}

void WebVideoEngine::Fail(std::string code, std::string message,
                          int httpStatus) {
  {
    std::lock_guard lock(m_mutex);
    m_state.loaded = false;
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
  // Bounded wait for canplay/error (surface may still be creating
  // its core on first flip). Timeout is an error, never a retry:
  // JS restores audio, same containment as 0.5.7.
  std::unique_lock lock(m_mutex);
  bool settled = m_cv.wait_for(lock, std::chrono::seconds(15), [this, generation] {
    return m_loadSettled || generation != m_loadGeneration;
  });
  if (!settled && generation == m_loadGeneration) {
    m_state.loaded = false;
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
