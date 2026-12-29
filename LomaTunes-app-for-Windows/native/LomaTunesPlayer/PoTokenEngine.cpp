#include "pch.h"
#include "PoTokenEngine.h"

#include "AppIdentity.h"
#include "PlayerLog.h"
#include "vendor/BgUtilsJs.h"

#include <windows.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>
#include <winrt/Windows.Foundation.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <memory>
#include <mutex>
#include <thread>

// Why a hidden Win32 window + controller on its own STA thread:
// the same pattern the web-session login window uses (this Win32
// app cannot create a WinUI Xaml Window). The window is never
// shown; the controller is invisible. All mint operations
// serialize on that thread, so a profile switch can never race a
// mint from the previous profile.

namespace lomatunes {
namespace {

namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

constexpr UINT kWakeMessage = WM_APP + 41;
constexpr UINT_PTR kTimeoutTimer = 1;

// WinRT projection: ExecuteScriptAsync, awaited in order so the
// bgutils bundle always lands before the mint script that uses it.
winrt::fire_and_forget InjectScripts(webview2::CoreWebView2 core,
                                     winrt::hstring bundle,
                                     winrt::hstring mintScript) {
  try {
    co_await core.ExecuteScriptAsync(bundle);
    co_await core.ExecuteScriptAsync(mintScript);
  } catch (...) {
  }
}

std::wstring Utf8ToWide(const std::string& text) {
  if (text.empty()) return L"";
  const int size = MultiByteToWideChar(
      CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
      nullptr, 0);
  if (size <= 0) return L"";
  std::wstring wide(size, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(),
                      static_cast<int>(text.size()), wide.data(),
                      size);
  return wide;
}

std::string SafeProfile(const std::string& profileId) {
  std::string safe;
  for (char c : profileId) {
    safe += (isalnum(static_cast<unsigned char>(c)) || c == '-' ||
             c == '_')
                ? c
                : '_';
  }
  return safe.empty() ? "principal" : safe;
}

std::filesystem::path ProfileFolder(const std::string& profileId) {
  std::wstring base = lomatunes_identity::DataDir();
  return std::filesystem::path(base) / L"po-token" /
         Utf8ToWide(SafeProfile(profileId));
}

std::string JsonEscape(const std::string& text) {
  std::string out;
  for (unsigned char c : text) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c >= 0x20) out += static_cast<char>(c);
    }
  }
  return out;
}

size_t JsonValueStart(const std::string& json,
                      const std::string& key) {
  const std::string needle = "\"" + key + "\"";
  size_t pos = json.find(needle);
  if (pos == std::string::npos) return std::string::npos;
  pos += needle.size();
  while (pos < json.size() &&
         (json[pos] == ' ' || json[pos] == '\t' ||
          json[pos] == '\r' || json[pos] == '\n')) {
    ++pos;
  }
  if (pos >= json.size() || json[pos] != ':') {
    return std::string::npos;
  }
  ++pos;
  while (pos < json.size() &&
         (json[pos] == ' ' || json[pos] == '\t' ||
          json[pos] == '\r' || json[pos] == '\n')) {
    ++pos;
  }
  return pos;
}

std::string JsonStringField(const std::string& json,
                            const std::string& key) {
  size_t i = JsonValueStart(json, key);
  if (i == std::string::npos || i >= json.size() ||
      json[i] != '"') {
    return "";
  }
  std::string value;
  for (++i; i < json.size(); ++i) {
    if (json[i] == '\\' && i + 1 < json.size()) {
      const char escaped = json[++i];
      switch (escaped) {
        case 'n': value += '\n'; break;
        case 'r': value += '\r'; break;
        case 't': value += '\t'; break;
        default: value += escaped; break;
      }
    } else if (json[i] == '"') {
      break;
    } else {
      value += json[i];
    }
  }
  return value;
}

bool JsonBoolField(const std::string& json,
                   const std::string& key) {
  const size_t pos = JsonValueStart(json, key);
  return pos != std::string::npos &&
         json.compare(pos, 4, "true") == 0;
}

// Mint script injected after the vendored bgutils-js bundle. The
// minter lives in the page (integrity token TTL ~6-12 h; refreshed
// after 5 h here). Visitor identity is read from the page's own
// anonymous ytcfg -- this folder never holds an account session.
const char* kMintScript = R"JS(
(function(){
  if (globalThis.__lomaMintInstalled) return;
  globalThis.__lomaMintInstalled = true;
  var minter = null, minterAt = 0;
  function post(o){ try{ chrome.webview.postMessage(JSON.stringify(o)); }catch(e){} }
  function visitor(){
    try{
      var cfg = globalThis.ytcfg;
      if (cfg && cfg.get) {
        var v = cfg.get('VISITOR_DATA');
        if (v) return String(v);
        var ctx = cfg.get('INNERTUBE_CONTEXT');
        if (ctx && ctx.client && ctx.client.visitorData)
          return String(ctx.client.visitorData);
      }
    }catch(e){}
    return '';
  }
  async function ensureMinter(){
    if (minter && Date.now() - minterAt < 5*60*60*1000) return minter;
    var bg = globalThis.__lomaBg;
    if (!bg) throw new Error('bgutils-missing');
    var REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
    var challenge = await bg.getChallenge({
      requestKey: REQUEST_KEY, fetchFunction: fetch.bind(globalThis)});
    var script = challenge.interpreterJavascript &&
      challenge.interpreterJavascript
        .privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (script) new Function(script)();
    var client = await bg.BotGuardClient.create({
      program: challenge.program,
      globalName: challenge.globalName,
      globalObject: globalThis});
    var webPoSignalOutput = [];
    var botguardResponse = await client.snapshot({webPoSignalOutput});
    var resp = await fetch(bg.buildURL('GenerateIT', true), {
      method: 'POST', headers: bg.getHeaders(),
      body: JSON.stringify([REQUEST_KEY, botguardResponse])});
    if (!resp.ok) throw new Error('generateit-' + resp.status);
    var data = await resp.json();
    minter = await bg.WebPoMinter.create({
      integrityToken: data[0], estimatedTtlSecs: data[1],
      mintRefreshThreshold: data[2],
      websafeFallbackToken: data[3]}, webPoSignalOutput);
    minterAt = Date.now();
    return minter;
  }
  chrome.webview.addEventListener('message', async function(ev){
    var msg = ev.data;
    if (typeof msg === 'string') {
      try{ msg = JSON.parse(msg); }catch(e){ return; }
    }
    if (!msg || msg.type !== 'mint') return;
    try{
      var m = await ensureMinter();
      var token = await m.mintAsWebsafeString(String(msg.videoId || ''));
      post({type:'mint-result', requestId: msg.requestId,
        success: !!token, token: token || '', visitor: visitor()});
    }catch(e){
      minter = null;
      post({type:'mint-result', requestId: msg.requestId,
        success: false, code: 'PO_TOKEN_MINT_FAILED',
        error: String((e && e.message) || e).slice(0, 160)});
    }
  });
  post({type:'mint-ready'});
})();
)JS";

struct Operation {
  enum class Kind { kMint, kForget } kind;
  std::string profileId;
  std::string videoId;
  std::function<void(std::string)> done;
};

struct Engine {
  std::mutex mutex;
  std::deque<Operation> queue;
  std::thread thread;
  HWND hwnd = nullptr;
  bool threadStarted = false;

  // STA-thread-only state.
  webview2::CoreWebView2Controller controller{nullptr};
  std::string activeProfile;
  bool pageReady = false;
  bool creating = false;
  std::unique_ptr<Operation> current;
  uint64_t nextRequestId = 1;
  uint64_t currentRequestId = 0;

  void Wake() {
    if (hwnd) PostMessageW(hwnd, kWakeMessage, 0, 0);
  }

  void Enqueue(Operation op) {
    {
      std::lock_guard lock(mutex);
      queue.push_back(std::move(op));
      if (!threadStarted) {
        threadStarted = true;
        thread = std::thread([this] { Run(); });
        thread.detach();
        return;
      }
    }
    Wake();
  }

  void ResolveCurrent(std::string json) {
    KillTimer(hwnd, kTimeoutTimer);
    auto op = std::move(current);
    current.reset();
    currentRequestId = 0;
    if (op && op->done) {
      try {
        op->done(std::move(json));
      } catch (...) {
      }
    }
    Pump();
  }

  void TeardownController() {
    pageReady = false;
    creating = false;
    if (controller) {
      try {
        controller.Close();
      } catch (...) {
      }
      controller = nullptr;
    }
    activeProfile.clear();
  }

  void Pump() {
    if (current) return;
    Operation op;
    {
      std::lock_guard lock(mutex);
      if (queue.empty()) return;
      op = std::move(queue.front());
      queue.pop_front();
    }
    current = std::make_unique<Operation>(std::move(op));
    if (current->kind == Operation::Kind::kForget) {
      const std::string profile = current->profileId;
      if (activeProfile == profile) TeardownController();
      // Folder deletion retries briefly: the WebView2 processes
      // may still be releasing files after Close.
      std::thread([this, profile] {
        auto folder = ProfileFolder(profile);
        for (int attempt = 0; attempt < 20; ++attempt) {
          std::error_code error;
          std::filesystem::remove_all(folder, error);
          if (!std::filesystem::exists(folder)) break;
          std::this_thread::sleep_for(
              std::chrono::milliseconds(500));
        }
        player_log::Write("potoken forget profile=" +
                          SafeProfile(profile));
        // Resolve back on the STA thread (wParam=1).
        PostMessageW(hwnd, kWakeMessage, 1, 0);
      }).detach();
      return;
    }
    // Mint: reuse the live surface for the same profile; a
    // different profile tears it down (identity isolation).
    if (controller && activeProfile != current->profileId) {
      player_log::Write("potoken profile switch from=" +
                        SafeProfile(activeProfile) + " to=" +
                        SafeProfile(current->profileId));
      TeardownController();
    }
    SetTimer(hwnd, kTimeoutTimer, 35000, nullptr);
    if (controller && pageReady) {
      SendMint();
    } else if (!creating) {
      CreateSurface();
    }
  }

  void SendMint() {
    if (!controller || !current) return;
    try {
      currentRequestId = nextRequestId++;
      std::string json =
          "{\"type\":\"mint\",\"requestId\":" +
          std::to_string(currentRequestId) + ",\"videoId\":\"" +
          JsonEscape(current->videoId) + "\"}";
      controller.CoreWebView2().PostWebMessageAsJson(
          winrt::to_hstring(json));
      player_log::Write("potoken mint begin profile=" +
                        SafeProfile(current->profileId));
    } catch (...) {
      ResolveCurrent(
          "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
          "\"error\":\"Falha ao pedir o token anônimo.\"}");
    }
  }

  winrt::fire_and_forget CreateSurface() {
    creating = true;
    const std::string profile = current ? current->profileId : "";
    try {
      auto folder = ProfileFolder(profile);
      std::error_code error;
      std::filesystem::create_directories(folder, error);
      auto environment =
          co_await webview2::CoreWebView2Environment::
              CreateWithOptionsAsync(
                  L"", winrt::hstring(folder.wstring()), nullptr);
      auto options =
          environment.CreateCoreWebView2ControllerOptions();
      options.ProfileName(winrt::hstring(
          L"lomatunes-potoken-" + Utf8ToWide(SafeProfile(profile))));
      options.IsInPrivateModeEnabled(false);
      auto windowReference =
          webview2::CoreWebView2ControllerWindowReference::
              CreateFromWindowHandle(static_cast<uint64_t>(
                  reinterpret_cast<uintptr_t>(hwnd)));
      controller = co_await environment
                       .CreateCoreWebView2ControllerAsync(
                           windowReference, options);
      controller.IsVisible(false);
      controller.Bounds(
          winrt::Windows::Foundation::Rect{0, 0, 800, 600});
      activeProfile = profile;
      auto core = controller.CoreWebView2();
      auto settings = core.Settings();
      settings.IsWebMessageEnabled(true);
      settings.AreDevToolsEnabled(false);
      settings.IsStatusBarEnabled(false);
      settings.AreDefaultContextMenusEnabled(false);
      core.NavigationStarting(
          [](auto const&,
             webview2::CoreWebView2NavigationStartingEventArgs const&
                 args) {
            // Pinned to the anonymous YouTube origin: this
            // surface never signs in and never wanders.
            try {
              winrt::Windows::Foundation::Uri uri{
                  winrt::hstring(std::wstring(args.Uri()))};
              std::wstring host(uri.Host());
              if (uri.SchemeName() != L"https" ||
                  (host != L"www.youtube.com" &&
                   host != L"youtube.com" &&
                   host != L"consent.youtube.com")) {
                args.Cancel(true);
              }
            } catch (...) {
              args.Cancel(true);
            }
          });
      core.NewWindowRequested(
          [](auto const&,
             webview2::CoreWebView2NewWindowRequestedEventArgs const&
                 args) { args.Handled(true); });
      core.DownloadStarting(
          [](auto const&,
             webview2::CoreWebView2DownloadStartingEventArgs const&
                 args) {
            args.Cancel(true);
            args.Handled(true);
          });
      core.PermissionRequested(
          [](auto const&,
             webview2::CoreWebView2PermissionRequestedEventArgs const&
                 args) {
            args.State(webview2::CoreWebView2PermissionState::Deny);
          });
      core.WebMessageReceived(
          [this](auto const&,
                 webview2::CoreWebView2WebMessageReceivedEventArgs const&
                     args) { OnMessage(args); });
      core.NavigationCompleted(
          [this](auto const&,
                 webview2::CoreWebView2NavigationCompletedEventArgs const&
                     args) {
            if (!args.IsSuccess() || !controller) return;
            // Inject bgutils-js (MIT) + the mint script into the
            // anonymous YouTube page; mint-ready releases the
            // queued mint.
            try {
              std::string bundle(
                  reinterpret_cast<const char*>(vendor::kBgUtilsJs),
                  vendor::kBgUtilsJsSize);
              InjectScripts(controller.CoreWebView2(),
                            winrt::to_hstring(bundle),
                            winrt::to_hstring(
                                std::string(kMintScript)));
            } catch (...) {
            }
          });
      creating = false;
      core.Navigate(L"https://www.youtube.com/");
    } catch (...) {
      creating = false;
      player_log::Write("potoken surface failed profile=" +
                        SafeProfile(profile));
      if (current) {
        ResolveCurrent(
            "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
            "\"error\":\"Não consegui abrir a superfície isolada "
            "do token anônimo.\"}");
      }
    }
  }

  void OnMessage(
      webview2::CoreWebView2WebMessageReceivedEventArgs const& args) {
    std::string json;
    try {
      json = winrt::to_string(args.TryGetWebMessageAsString());
    } catch (...) {
      return;
    }
    const std::string type = JsonStringField(json, "type");
    if (type == "mint-ready") {
      pageReady = true;
      if (current &&
          current->kind == Operation::Kind::kMint) {
        SendMint();
      }
      return;
    }
    if (type != "mint-result" || !current) return;
    const size_t idPos = JsonValueStart(json, "requestId");
    uint64_t requestId = 0;
    if (idPos != std::string::npos) {
      try {
        requestId = std::stoull(json.substr(idPos, 20));
      } catch (...) {
      }
    }
    if (requestId != currentRequestId) return;  // stale page reply
    const bool success = JsonBoolField(json, "success");
    player_log::Write(std::string("potoken mint ") +
                      (success ? "ok" : "failed") + " profile=" +
                      SafeProfile(current->profileId));
    if (success) {
      ResolveCurrent(
          "{\"success\":true,\"token\":\"" +
          JsonEscape(JsonStringField(json, "token")) +
          "\",\"visitor\":\"" +
          JsonEscape(JsonStringField(json, "visitor")) + "\"}");
    } else {
      ResolveCurrent(
          "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
          "\"error\":\"" +
          JsonEscape(JsonStringField(json, "error")) + "\"}");
    }
  }

  static LRESULT CALLBACK WndProc(HWND window, UINT message,
                                  WPARAM wParam, LPARAM lParam) {
    auto* engine = reinterpret_cast<Engine*>(
        GetWindowLongPtrW(window, GWLP_USERDATA));
    if (message == kWakeMessage && engine) {
      if (wParam == 1 && engine->current &&
          engine->current->kind == Operation::Kind::kForget) {
        // Forget deletion finished on its helper thread.
        engine->ResolveCurrent("{\"success\":true}");
        return 0;
      }
      engine->Pump();
      return 0;
    }
    if (message == WM_TIMER && wParam == kTimeoutTimer && engine) {
      if (engine->current &&
          engine->current->kind == Operation::Kind::kMint) {
        player_log::Write("potoken mint timeout profile=" +
                          SafeProfile(engine->current->profileId));
        // A stuck page/minter is torn down so the next mint
        // starts from a clean surface.
        engine->TeardownController();
        engine->ResolveCurrent(
            "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
            "\"error\":\"O token anônimo demorou demais.\"}");
      }
      return 0;
    }
    return DefWindowProcW(window, message, wParam, lParam);
  }

  void Run() {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    WNDCLASSW windowClass{};
    windowClass.lpfnWndProc = WndProc;
    windowClass.hInstance = GetModuleHandleW(nullptr);
    windowClass.lpszClassName = L"LomaTunesPoTokenWindow";
    RegisterClassW(&windowClass);
    hwnd = CreateWindowExW(0, windowClass.lpszClassName,
                           L"LomaTunes PO token", WS_POPUP, 0, 0,
                           800, 600, nullptr, nullptr,
                           windowClass.hInstance, nullptr);
    if (!hwnd) {
      // No surface: every queued mint fails honestly.
      std::lock_guard lock(mutex);
      while (!queue.empty()) {
        auto op = std::move(queue.front());
        queue.pop_front();
        if (op.done) {
          op.done(
              "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
              "\"error\":\"Sem superfície para o token anônimo.\"}");
        }
      }
      return;
    }
    SetWindowLongPtrW(hwnd, GWLP_USERDATA,
                      reinterpret_cast<LONG_PTR>(this));
    Pump();
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  }
};

Engine& Instance() {
  static Engine engine;
  return engine;
}

}  // namespace

void MintPoToken(std::string profileId, std::string videoId,
                 bool loggedIn,
                 std::function<void(std::string)> done) {
  if (loggedIn) {
    // Davi's rule, enforced natively too: a logged-in profile
    // uses the person's own account; no anonymous token, no
    // surface, nothing generated.
    player_log::Write("potoken mint refused route=account "
                      "profile=" +
                      SafeProfile(profileId));
    if (done) {
      done(
          "{\"success\":false,\"code\":\"PO_TOKEN_ACCOUNT_ROUTE\","
          "\"error\":\"Perfil logado usa a conta da pessoa; "
          "token anônimo não é gerado.\"}");
    }
    return;
  }
  Instance().Enqueue(Operation{Operation::Kind::kMint,
                               std::move(profileId),
                               std::move(videoId),
                               std::move(done)});
}

void ForgetPoTokenProfile(std::string profileId,
                          std::function<void(std::string)> done) {
  Instance().Enqueue(Operation{Operation::Kind::kForget,
                               std::move(profileId), "",
                               std::move(done)});
}

}  // namespace lomatunes
