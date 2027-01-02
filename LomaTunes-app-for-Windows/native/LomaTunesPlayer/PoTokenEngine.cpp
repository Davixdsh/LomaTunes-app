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

// Why an offscreen Win32 window + controller on its own STA
// thread: the same pattern the web-session login window uses
// (this Win32 app cannot create a WinUI Xaml Window). The window
// is shown NOACTIVATE far offscreen with a visible controller:
// a never-shown window / invisible controller makes Chromium
// treat the page as hidden, which throttles timers, pauses
// requestAnimationFrame and can stall BotGuard's init/snapshot
// indefinitely -- Davi's 0.4.82Testing log paid the full 35 s
// mint timer twice for one clip. Offscreen-but-visible keeps
// the page live without appearing or stealing focus. All mint
// operations serialize on that thread, so a profile switch can
// never race a mint from the previous profile.
//
// Every mint stage is named and timed (surface-create, navigate,
// navigation, inject-bundle, inject-mint, mint-ready, challenge,
// interpreter, botguard-create, snapshot, generateit,
// minter-create, mint): a failure resolves with its stage,
// elapsed ms and native/JS error code, never a token, cookie or
// URL. The whole mint budget is 9 s; on failure the clip goes
// straight to the proof-exempt clients.

namespace lomatunes {
namespace {

namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

constexpr UINT kWakeMessage = WM_APP + 41;
constexpr UINT_PTR kTimeoutTimer = 1;
// Whole-mint ceiling: cold WebView2 + YouTube load + BotGuard is
// a few seconds when healthy; beyond this the clip must not wait.
constexpr UINT kMintBudgetMs = 9000;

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
  // Named stages + hard timeouts on every network/VM step: an
  // unbounded fetch or BotGuard init used to hang until the
  // native 35 s timer, with no stage in the log at all.
  function stage(s){
    globalThis.__lomaMintStage = s;
    post({type:'mint-stage', stage:s});
  }
  // Whole-mint deadline (native budget): every sub-step is
  // capped by the REMAINING budget, so the page timeouts can
  // never sum past the native/JS budgets (they used to: 23s
  // of page caps inside a 9s native budget).
  var mintDeadlineAt = 0;
  function remainingMs(cap){
    if (!mintDeadlineAt) return cap;
    return Math.max(250, Math.min(cap, mintDeadlineAt - Date.now()));
  }
  function withTimeout(promise, ms, label){
    return Promise.race([promise, new Promise(function(_, reject){
      setTimeout(function(){ reject(new Error(label + '-timeout')); },
        remainingMs(ms));
    })]);
  }
  async function fetchWithTimeout(url, opts, ms, label){
    var controller = new AbortController();
    var timer = setTimeout(function(){ controller.abort(); }, ms);
    try{
      var init = {};
      for (var key in (opts || {})) init[key] = opts[key];
      init.signal = controller.signal;
      return await fetch(url, init);
    }catch(e){
      throw new Error(label + '-' + ((e && e.name) === 'AbortError'
        ? 'timeout'
        : String((e && e.message) || e).slice(0, 80)));
    }finally{ clearTimeout(timer); }
  }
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
    if (minter && Date.now() - minterAt < 5*60*60*1000) {
      stage('minter-cached');
      return minter;
    }
    var bg = globalThis.__lomaBg;
    if (!bg) throw new Error('bgutils-missing');
    var REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
    stage('challenge');
    var challenge = await bg.getChallenge({
      requestKey: REQUEST_KEY,
      fetchFunction: function(url, opts){
        return fetchWithTimeout(url, opts, remainingMs(3500), 'challenge-fetch');
      }});
    stage('interpreter');
    var script = challenge.interpreterJavascript &&
      challenge.interpreterJavascript
        .privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (script) new Function(script)();
    stage('botguard-create');
    var client = await withTimeout(bg.BotGuardClient.create({
      program: challenge.program,
      globalName: challenge.globalName,
      globalObject: globalThis}), 4000, 'botguard-create');
    stage('snapshot');
    var webPoSignalOutput = [];
    var botguardResponse = await withTimeout(
      client.snapshot({webPoSignalOutput}), 4000, 'snapshot');
    stage('generateit');
    var resp = await fetchWithTimeout(bg.buildURL('GenerateIT', true), {
      method: 'POST', headers: bg.getHeaders(),
      body: JSON.stringify([REQUEST_KEY, botguardResponse])},
      remainingMs(3500), 'generateit-fetch');
    if (!resp.ok) throw new Error('generateit-' + resp.status);
    var data = await resp.json();
    stage('minter-create');
    minter = await withTimeout(bg.WebPoMinter.create({
      integrityToken: data[0], estimatedTtlSecs: data[1],
      mintRefreshThreshold: data[2],
      websafeFallbackToken: data[3]}, webPoSignalOutput),
      3000, 'minter-create');
    minterAt = Date.now();
    return minter;
  }
  chrome.webview.addEventListener('message', async function(ev){
    var msg = ev.data;
    if (typeof msg === 'string') {
      try{ msg = JSON.parse(msg); }catch(e){ return; }
    }
    if (!msg || msg.type !== 'mint') return;
    mintDeadlineAt = Date.now() +
      Math.max(1000, Number(msg.budgetMs) || 8000);
    try{
      var m = await ensureMinter();
      stage('mint');
      var token = await withTimeout(
        m.mintAsWebsafeString(String(msg.videoId || '')),
        2000, 'mint');
      // The scripts now run at document-created, possibly
      // before ytcfg lands: give the page a short window to
      // publish its anonymous visitor identity.
      var vis = visitor();
      for (var i = 0; !vis && i < 15; i++) {
        await new Promise(function(r){ setTimeout(r, 200); });
        vis = visitor();
      }
      // Visitor identity is required: a token without its
      // anonymous visitor is not a usable proof pair.
      post({type:'mint-result', requestId: msg.requestId,
        success: !!token && !!vis, token: token || '', visitor: vis,
        stage: !token ? 'mint-empty' : (!vis ? 'visitor-missing' : 'mint')});
    }catch(e){
      minter = null;
      post({type:'mint-result', requestId: msg.requestId,
        success: false, code: 'PO_TOKEN_MINT_FAILED',
        stage: String(globalThis.__lomaMintStage || 'mint'),
        error: String((e && e.message) || e).slice(0, 160)});
    }
  });
  post({type:'mint-ready',
    host: String((globalThis.location && location.hostname) || ''),
    visibility: String(document.visibilityState || '')});
})();
)JS";

struct Operation {
  enum class Kind { kMint, kForget } kind;
  std::string profileId;
  std::string videoId;
  // Coalesced duplicate mints (same profile+video while one
  // is queued/current) share one mint; every caller resolves.
  std::vector<std::function<void(std::string)>> dones;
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
  // Final origin reached (www.youtube.com), not the consent
  // interstitial: minting on consent produced a token with
  // no visitor identity. After consent redirects to the
  // final origin, mint-ready fires again and the mint is
  // (re)sent there with a fresh request generation.
  bool finalOriginReady = false;
  bool mintSentOnFinalOrigin = false;
  bool creating = false;
  std::unique_ptr<Operation> current;
  uint64_t nextRequestId = 1;
  uint64_t currentRequestId = 0;
  // Mint diagnosis: last named stage + when this mint started.
  std::string mintStage;
  std::chrono::steady_clock::time_point mintStarted{};

  long long MintElapsedMs() const {
    if (mintStarted.time_since_epoch().count() == 0) return 0;
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now() - mintStarted)
        .count();
  }

  static std::string SafeStage(const std::string& stage) {
    // Stage labels are ours; anything else from the page is
    // dropped instead of logged/echoed.
    if (stage.empty() || stage.size() > 32) return "";
    for (char c : stage) {
      if (!(c >= 'a' && c <= 'z') && c != '-') return "";
    }
    return stage;
  }

  void SetMintStage(const std::string& stage) {
    const std::string safe = SafeStage(stage);
    if (safe.empty()) return;
    mintStage = safe;
    player_log::Write("potoken mint stage=" + mintStage +
                      " elapsedMs=" +
                      std::to_string(MintElapsedMs()) + " profile=" +
                      SafeProfile(current ? current->profileId : ""));
  }

  void ResolveMintFailure(const std::string& stage,
                          const std::string& error,
                          long long errorCode = 0) {
    const std::string safeStage =
        SafeStage(stage).empty() ? mintStage : SafeStage(stage);
    player_log::Write(
        "potoken mint failed stage=" + safeStage +
        " elapsedMs=" + std::to_string(MintElapsedMs()) +
        " errorCode=" + std::to_string(errorCode) + " profile=" +
        SafeProfile(current ? current->profileId : ""));
    ResolveCurrent(
        "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
        "\"stage\":\"" +
        JsonEscape(safeStage) + "\",\"elapsedMs\":" +
        std::to_string(MintElapsedMs()) + ",\"errorCode\":" +
        std::to_string(errorCode) + ",\"error\":\"" +
        JsonEscape(error) + "\"}");
  }

  void Wake() {
    if (hwnd) PostMessageW(hwnd, kWakeMessage, 0, 0);
  }

  void Enqueue(Operation op) {
    {
      std::lock_guard lock(mutex);
      if (op.kind == Operation::Kind::kMint) {
        // Coalesce with the current or an identical queued
        // mint instead of minting twice for one clip.
        auto coalesce = [&op](Operation* target) {
          if (target && target->kind == Operation::Kind::kMint &&
              target->profileId == op.profileId &&
              target->videoId == op.videoId) {
            for (auto& done : op.dones) {
              target->dones.push_back(std::move(done));
            }
            return true;
          }
          return false;
        };
        if (coalesce(current.get())) return;
        for (auto& queued : queue) {
          if (coalesce(&queued)) return;
        }
      }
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
    mintStage.clear();
    mintStarted = {};
    if (op) {
      for (auto& done : op->dones) {
        try { done(json); } catch (...) {}
      }
    }
    Pump();
  }

  void TeardownController() {
    pageReady = false;
    finalOriginReady = false;
    mintSentOnFinalOrigin = false;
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
    mintStarted = std::chrono::steady_clock::now();
    SetTimer(hwnd, kTimeoutTimer, kMintBudgetMs, nullptr);
    mintSentOnFinalOrigin = false;
    if (controller && pageReady && finalOriginReady) {
      SetMintStage("mint-send");
      mintSentOnFinalOrigin = true;
      SendMint();
    } else if (!creating) {
      SetMintStage("surface-create");
      CreateSurface();
    } else {
      SetMintStage("surface-create");
    }
  }

  void SendMint() {
    if (!controller || !current) return;
    try {
      currentRequestId = nextRequestId++;
      const long long remaining = static_cast<long long>(
          kMintBudgetMs) - MintElapsedMs();
      std::string json =
          "{\"type\":\"mint\",\"requestId\":" +
          std::to_string(currentRequestId) + ",\"budgetMs\":" +
          std::to_string(std::max<long long>(1000, remaining - 500)) +
          ",\"videoId\":\"" +
          JsonEscape(current->videoId) + "\"}";
      controller.CoreWebView2().PostWebMessageAsJson(
          winrt::to_hstring(json));
      player_log::Write("potoken mint begin profile=" +
                        SafeProfile(current->profileId));
    } catch (winrt::hresult_error const& error) {
      ResolveMintFailure("mint-send",
                         "Falha ao pedir o token anônimo.",
                         static_cast<long long>(error.code()));
    } catch (...) {
      ResolveMintFailure("mint-send",
                         "Falha ao pedir o token anônimo.");
    }
  }

  // ExecuteScriptAsync, awaited in order so the bgutils bundle
  // always lands before the mint script that uses it. Each script
  // is verified by its return marker and fails on its own stage:
  // the old shared catch(...) swallowed a bundle failure, the
  // mint script then never ran, no mint-ready ever arrived and
  // the clip paid the full mint timer with no diagnosis.
  winrt::fire_and_forget InjectScripts(
      webview2::CoreWebView2 core) {
    try {
      SetMintStage("inject-bundle");
      std::string bundle(
          reinterpret_cast<const char*>(vendor::kBgUtilsJs),
          vendor::kBgUtilsJsSize);
      bundle += "\n;globalThis.__lomaBg?'bg-ok':'bg-missing';";
      const winrt::hstring bundleResult =
          co_await core.ExecuteScriptAsync(
              winrt::to_hstring(bundle));
      if (winrt::to_string(bundleResult) != "\"bg-ok\"") {
        if (current) {
          ResolveMintFailure("inject-bundle",
                             "O gerador do token anônimo não "
                             "carregou na página isolada.");
        }
        co_return;
      }
      SetMintStage("inject-mint");
      std::string mintScript(kMintScript);
      mintScript +=
          "\n;globalThis.__lomaMintInstalled?'mint-ok':'mint-missing';";
      const winrt::hstring mintResult =
          co_await core.ExecuteScriptAsync(
              winrt::to_hstring(mintScript));
      if (winrt::to_string(mintResult) != "\"mint-ok\"") {
        if (current) {
          ResolveMintFailure("inject-mint",
                             "O gerador do token anônimo não "
                             "iniciou na página isolada.");
        }
        co_return;
      }
    } catch (winrt::hresult_error const& error) {
      if (current) {
        ResolveMintFailure(mintStage,
                           "Falha ao injetar o gerador do token "
                           "anônimo.",
                           static_cast<long long>(error.code()));
      }
    } catch (...) {
      if (current) {
        ResolveMintFailure(mintStage,
                           "Falha ao injetar o gerador do token "
                           "anônimo.");
      }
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
      // Visible controller on the offscreen window (see header):
      // an invisible controller hides the page from Chromium.
      controller.IsVisible(true);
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
            if (!controller) return;
            if (!args.IsSuccess() && pageReady) {
              // The mint scripts ran at document-created and the
              // page is already usable; a late navigation failure
              // (subresource/consent churn on the heavy homepage)
              // must not tear down a working minter.
              player_log::Write(
                  "potoken navigation late-failure ignored "
                  "status=" +
                  std::to_string(
                      static_cast<long long>(args.WebErrorStatus())));
              return;
            }
            if (!args.IsSuccess()) {
              // A failed/cancelled navigation (consent redirect
              // off the pinned origin, network error) used to be
              // swallowed here and cost the whole mint timer.
              // Fail on this stage immediately, with the
              // WebErrorStatus as the error code.
              const long long status =
                  static_cast<long long>(args.WebErrorStatus());
              TeardownController();
              if (current) {
                ResolveMintFailure(
                    "navigation",
                    "A página isolada do token anônimo não "
                    "carregou.",
                    status);
              }
              return;
            }
            // Fallback injection only: the scripts normally ran
            // at document-created (below) and mint-ready already
            // released the queued mint long before the heavy
            // homepage finished loading.
            if (!pageReady) InjectScripts(controller.CoreWebView2());
          });
      // Register bgutils-js (MIT) + the mint script for
      // document-created BEFORE navigating: Davi's 0.4.85Testing
      // log shows NavigationCompleted never firing within the
      // 9 s budget on the full youtube.com homepage (stage=
      // navigate, elapsedMs=9067), so waiting for it made the
      // mint fail before it started. At document-created the
      // scripts install as soon as the anonymous origin exists
      // and mint-ready releases the mint while the page is
      // still loading.
      {
        std::string documentScript(
            reinterpret_cast<const char*>(vendor::kBgUtilsJs),
            vendor::kBgUtilsJsSize);
        documentScript += "\n";
        documentScript += kMintScript;
        co_await core.AddScriptToExecuteOnDocumentCreatedAsync(
            winrt::to_hstring(documentScript));
      }
      creating = false;
      SetMintStage("navigate");
      core.Navigate(L"https://www.youtube.com/");
    } catch (winrt::hresult_error const& error) {
      creating = false;
      player_log::Write("potoken surface failed profile=" +
                        SafeProfile(profile));
      if (current) {
        ResolveMintFailure("surface-create",
                           "Não consegui abrir a superfície "
                           "isolada do token anônimo.",
                           static_cast<long long>(error.code()));
      }
    } catch (...) {
      creating = false;
      player_log::Write("potoken surface failed profile=" +
                        SafeProfile(profile));
      if (current) {
        ResolveMintFailure("surface-create",
                           "Não consegui abrir a superfície "
                           "isolada do token anônimo.");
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
    if (type == "mint-stage") {
      if (current && current->kind == Operation::Kind::kMint) {
        SetMintStage(JsonStringField(json, "stage"));
      }
      return;
    }
    if (type == "mint-ready") {
      // Document-created scripts run per document. Only the
      // FINAL origin (www.youtube.com/youtube.com) may mint:
      // the consent document's mint-ready is recorded and the
      // mint waits; when consent redirects and the final
      // document reports ready, the mint is sent there (new
      // request generation, so a consent-era reply is stale).
      const std::string host = JsonStringField(json, "host");
      const bool finalOrigin =
          host == "www.youtube.com" || host == "youtube.com";
      pageReady = true;
      if (finalOrigin) finalOriginReady = true;
      const std::string visibility =
          SafeStage(JsonStringField(json, "visibility"));
      player_log::Write(
          "potoken mint-ready host=" +
          (host.empty() ? std::string("unknown") : host) +
          " finalOrigin=" + (finalOrigin ? "1" : "0") +
          " visibility=" +
          (visibility.empty() ? "unknown" : visibility) +
          " elapsedMs=" + std::to_string(MintElapsedMs()));
      if (current &&
          current->kind == Operation::Kind::kMint &&
          finalOrigin && !mintSentOnFinalOrigin) {
        mintSentOnFinalOrigin = true;
        SetMintStage("mint-send");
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
    const bool success = JsonBoolField(json, "success") &&
                         !JsonStringField(json, "token").empty() &&
                         !JsonStringField(json, "visitor").empty();
    const std::string stage =
        SafeStage(JsonStringField(json, "stage"));
    if (success) {
      player_log::Write("potoken mint ok stage=mint elapsedMs=" +
                        std::to_string(MintElapsedMs()) +
                        " profile=" +
                        SafeProfile(current->profileId));
      ResolveCurrent(
          "{\"success\":true,\"stage\":\"mint\",\"elapsedMs\":" +
          std::to_string(MintElapsedMs()) + ",\"token\":\"" +
          JsonEscape(JsonStringField(json, "token")) +
          "\",\"visitor\":\"" +
          JsonEscape(JsonStringField(json, "visitor")) + "\"}");
    } else {
      ResolveMintFailure(stage.empty() ? mintStage : stage,
                         JsonStringField(json, "error"));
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
        // The stage in this log is where the mint was stuck when
        // the 9 s budget ran out -- the evidence the old 35 s
        // timeout never carried.
        player_log::Write(
            "potoken mint timeout stage=" + engine->mintStage +
            " elapsedMs=" +
            std::to_string(engine->MintElapsedMs()) + " profile=" +
            SafeProfile(engine->current->profileId));
        const std::string stage = engine->mintStage;
        // A stuck page/minter is torn down so the next mint
        // starts from a clean surface.
        engine->TeardownController();
        engine->ResolveMintFailure(stage,
                                   "O token anônimo demorou "
                                   "demais.");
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
    // Offscreen but shown (NOACTIVATE, tool window: no taskbar or
    // Alt-Tab entry, no focus steal) so Chromium keeps the page
    // visible/live for BotGuard instead of hidden-throttled.
    hwnd = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                           windowClass.lpszClassName,
                           L"LomaTunes PO token", WS_POPUP, -32000,
                           -32000, 800, 600, nullptr, nullptr,
                           windowClass.hInstance, nullptr);
    if (hwnd) ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    if (!hwnd) {
      // No surface: every queued mint fails honestly.
      std::lock_guard lock(mutex);
      while (!queue.empty()) {
        auto op = std::move(queue.front());
        queue.pop_front();
        for (auto& done : op.dones) {
          if (done) {
            done(
                "{\"success\":false,\"code\":\"PO_TOKEN_MINT_FAILED\","
                "\"error\":\"Sem superfície para o token anônimo.\"}");
          }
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
  Operation op;
  op.kind = Operation::Kind::kMint;
  op.profileId = std::move(profileId);
  op.videoId = std::move(videoId);
  if (done) op.dones.push_back(std::move(done));
  Instance().Enqueue(std::move(op));
}

void ForgetPoTokenProfile(std::string profileId,
                          std::function<void(std::string)> done) {
  Operation op;
  op.kind = Operation::Kind::kForget;
  op.profileId = std::move(profileId);
  if (done) op.dones.push_back(std::move(done));
  Instance().Enqueue(std::move(op));
}

}  // namespace lomatunes
