#include "pch.h"
#include "../LomaTunesPlayer/AppIdentity.h"
#include "WebSessionWindow.h"

#include "EmbeddedPython.h"

#include <windows.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>
#include <winrt/Windows.Foundation.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <set>
#include <thread>

// Why Win32 + CoreWebView2 controller, not a WinUI Xaml Window:
// this app is a ReactNativeWin32App (Win32 + Composition). It never
// creates a Microsoft.UI.Xaml Application, so constructing a
// Microsoft.UI.Xaml.Window on the UI thread fail-fasts the whole
// process (0.4.2 crashed on "Entendi"). A plain Win32 window on its
// own STA thread with a message loop — the same pattern the
// miniplayer uses — hosts the WebView2 controller directly and any
// failure becomes a visible error instead of closing the app.

namespace lomatunes {
namespace {

namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

std::atomic<bool> g_open{false};

constexpr int kIdBack = 101;
constexpr int kIdConclude = 102;
constexpr int kIdCancel = 103;
constexpr int kTopHeight = 190;
// Automatic end-of-login detection (Davi, 0.4.4 test: "ele não pode
// detectar quando a gente terminar de fazer o login?"). When the
// flow leaves Google's sign-in hosts and lands on YouTube
// Music/YouTube, validation starts by itself — but the session is
// still only stored after the person confirms the detected account
// in the frame. Attempts are debounced and capped so a page that
// is not logged in yet (account/channel choice, 2FA) is never
// hammered; the manual button stays as the reserve path.
constexpr int kMaxAutoDetectAttempts = 6;
constexpr int kAutoDetectDebounceMs = 4000;
constexpr int kAutoDetectRetryMs = 5000;

void WriteLog(const std::string& line) {
  // Stage/HRESULT only — never cookies, headers or URLs with tokens.
  try {
    wchar_t localAppData[MAX_PATH]{};
    if (!GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH)) {
      return;
    }
    const auto dir = std::filesystem::path(localAppData) / lomatunes_identity::DataFolderName() /
                     L"logs";
    std::error_code error;
    std::filesystem::create_directories(dir, error);
    std::ofstream out(dir / L"startup.log", std::ios::app);
    out << "web-session: " << line << "\n";
  } catch (...) {
  }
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

// Embedded Python answers with json.dumps, whose default separators
// put a space after the colon: {"success": true, ...}. These tiny
// field readers must skip whitespace around the colon/value — the
// exact-match versions never saw "success":true, so every capture
// preparation read as failure and the login window flashed open and
// closed with "Não foi possível preparar o login web neste perfil"
// (0.4.3, Davi's test). Native error JSON uses no spaces; both
// spellings must parse.
size_t JsonValueStart(const std::string& json, const std::string& key) {
  const std::string needle = "\"" + key + "\"";
  size_t pos = json.find(needle);
  if (pos == std::string::npos) return std::string::npos;
  pos += needle.size();
  while (pos < json.size() &&
         (json[pos] == ' ' || json[pos] == '\t' || json[pos] == '\r' ||
          json[pos] == '\n')) {
    ++pos;
  }
  if (pos >= json.size() || json[pos] != ':') return std::string::npos;
  ++pos;
  while (pos < json.size() &&
         (json[pos] == ' ' || json[pos] == '\t' || json[pos] == '\r' ||
          json[pos] == '\n')) {
    ++pos;
  }
  return pos;
}

std::string JsonStringField(const std::string& json, const std::string& key) {
  size_t i = JsonValueStart(json, key);
  if (i == std::string::npos || i >= json.size() || json[i] != '"') {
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

bool JsonBoolField(const std::string& json, const std::string& key) {
  const size_t pos = JsonValueStart(json, key);
  return pos != std::string::npos && json.compare(pos, 4, "true") == 0;
}

std::wstring Utf8ToWide(const std::string& text) {
  if (text.empty()) return L"";
  const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(),
                                       static_cast<int>(text.size()),
                                       nullptr, 0);
  if (size <= 0) return L"";
  std::wstring wide(size, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(),
                      static_cast<int>(text.size()), wide.data(), size);
  return wide;
}

std::wstring UriHost(const std::wstring& uri) {
  try {
    const winrt::Windows::Foundation::Uri parsed{winrt::hstring(uri)};
    if (parsed.SchemeName() != L"https") return L"";
    return std::wstring(parsed.Host());
  } catch (...) {
    return L"";
  }
}

bool AllowedHost(const std::wstring& uri) {
  static const std::set<std::wstring> kHosts = {
      L"accounts.google.com", L"myaccount.google.com",
      L"consent.google.com", L"www.google.com", L"accounts.youtube.com",
      L"music.youtube.com", L"www.youtube.com", L"youtube.com"};
  return kHosts.count(UriHost(uri)) > 0;
}

// Hosts where the person is still signing in, choosing the
// account/channel or answering 2FA: never auto-detect here.
bool IsSignInHost(const std::wstring& host) {
  static const std::set<std::wstring> kHosts = {
      L"accounts.google.com", L"myaccount.google.com",
      L"consent.google.com", L"accounts.youtube.com"};
  return kHosts.count(host) > 0;
}

// Landing here after the sign-in flow means the login finished;
// the identity is still validated and confirmed before storing.
bool IsPostLoginHost(const std::wstring& host) {
  static const std::set<std::wstring> kHosts = {
      L"music.youtube.com", L"www.youtube.com", L"youtube.com"};
  return kHosts.count(host) > 0;
}

std::filesystem::path TempProfileFolder(const std::string& profileId) {
  wchar_t localAppData[MAX_PATH]{};
  GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH);
  std::string safe;
  for (char c : profileId) {
    safe += (isalnum(static_cast<unsigned char>(c)) || c == '-' || c == '_')
                ? c
                : '_';
  }
  const auto stamp =
      std::chrono::steady_clock::now().time_since_epoch().count();
  return std::filesystem::path(localAppData) / lomatunes_identity::DataFolderName() /
         L"web-session-login" /
         (Utf8ToWide(safe) + L"-" + std::to_wstring(stamp));
}

void DeleteFolderWithRetries(std::filesystem::path folder) {
  if (folder.empty()) return;
  std::thread([folder] {
    for (int attempt = 0; attempt < 20; ++attempt) {
      std::error_code error;
      std::filesystem::remove_all(folder, error);
      if (!std::filesystem::exists(folder)) return;
      std::this_thread::sleep_for(std::chrono::milliseconds(500));
    }
  }).detach();
}

struct State {
  std::string profileId;
  std::function<void(std::string)> done;
  HWND hwnd = nullptr;
  HWND statusLabel = nullptr;
  HWND concludeButton = nullptr;
  webview2::CoreWebView2Controller controller{nullptr};
  winrt::Microsoft::UI::Dispatching::DispatcherQueue dispatcher{nullptr};
  std::filesystem::path tempFolder;
  std::string candidateJson;  // native-only, cleared after commit
  std::string detectedName;
  bool beginOk = false;
  long long generation = -1;
  bool committed = false;
  bool confirming = false;
  bool validating = false;
  bool committing = false;
  bool sawSignInFlow = false;
  int autoDetectAttempts = 0;
  bool autoRetryScheduled = false;
  std::chrono::steady_clock::time_point lastAutoDetect{};
  bool closing = false;
  std::atomic<bool> resolved{false};

  void Resolve(std::string json) {
    if (resolved.exchange(true)) return;
    g_open = false;
    if (done) {
      try {
        done(std::move(json));
      } catch (...) {
      }
    }
  }

  void SetStatus(const std::wstring& text) {
    if (statusLabel) SetWindowTextW(statusLabel, text.c_str());
  }

  void Layout() {
    if (!hwnd) return;
    RECT client{};
    GetClientRect(hwnd, &client);
    const int width = client.right - client.left;
    const int height = client.bottom - client.top;
    if (concludeButton) {
      // Davi 2026-12-23: manual reserve stays discreet in the
      // top-right corner; auto-detection is the normal path.
      MoveWindow(concludeButton, width > 142 ? width - 126 : 16, 8,
                 110, 28, TRUE);
    }
    if (controller) {
      winrt::Windows::Foundation::Rect bounds{
          0, static_cast<float>(kTopHeight), static_cast<float>(width),
          static_cast<float>(height > kTopHeight ? height - kTopHeight
                                                 : 0)};
      try {
        controller.Bounds(bounds);
      } catch (...) {
      }
    }
  }

  // Terminal path: resolve the promise, clean the temporary profile
  // and close the window. Safe to call from the window thread only.
  void Finish(std::string json) {
    candidateJson.assign(candidateJson.size(), '\0');
    candidateJson.clear();
    if (!committed) {
      try {
        EmbeddedPython::instance().nativeRequest(
            "youtube_web_session_cancel", "{}");
      } catch (...) {
      }
    }
    DeleteFolderWithRetries(tempFolder);
    Resolve(std::move(json));
    if (hwnd && !closing) {
      closing = true;
      DestroyWindow(hwnd);
    }
  }

  void Cancel() {
    Finish("{\"success\":false,\"code\":\"WEB_SESSION_CANCELLED\","
           "\"error\":\"Login web cancelado. Nada foi guardado.\"}");
  }

  void FailOpen(const char* stage, long long hr) {
    WriteLog(std::string("open failed stage=") + stage +
             " hr=" + std::to_string(hr));
    Finish(
        "{\"success\":false,\"code\":\"WEBVIEW2_RUNTIME_MISSING\","
        "\"error\":\"Não consegui abrir a janela de login do Google "
        "(componente WebView2 da Microsoft). Reinstale o LomaTunes "
        "pelo instalador completo para baixá-lo; o resto do "
        "aplicativo continua funcionando.\"}");
  }
};

// The one open login window (g_open gates it); the window thread
// owns this copy for the whole message loop so async helpers and
// the window procedure always see a live State.
std::shared_ptr<State> g_state;

void MaybeAutoDetectLogin(std::shared_ptr<State> state);
void Commit(std::shared_ptr<State> state);

std::wstring CurrentHost(const std::shared_ptr<State>& state) {
  try {
    if (!state->controller) return L"";
    auto core = state->controller.CoreWebView2();
    if (!core) return L"";
    return UriHost(std::wstring(core.Source()));
  } catch (...) {
    return L"";
  }
}

winrt::fire_and_forget InitializeWebView(std::shared_ptr<State> state) {
  try {
    std::error_code error;
    std::filesystem::create_directories(state->tempFolder, error);
    auto environment =
        co_await webview2::CoreWebView2Environment::CreateWithOptionsAsync(
            L"", winrt::hstring(state->tempFolder.wstring()), nullptr);
    auto options = environment.CreateCoreWebView2ControllerOptions();
    options.ProfileName(
        winrt::hstring(L"lomatunes-" + Utf8ToWide(state->profileId)));
    options.IsInPrivateModeEnabled(false);
    auto windowReference =
        webview2::CoreWebView2ControllerWindowReference::
            CreateFromWindowHandle(
                static_cast<uint64_t>(
                    reinterpret_cast<uintptr_t>(state->hwnd)));
    state->controller = co_await environment
                            .CreateCoreWebView2ControllerAsync(
                                windowReference, options);
    state->controller.IsVisible(true);
    state->Layout();
    auto core = state->controller.CoreWebView2();
    auto settings = core.Settings();
    settings.IsWebMessageEnabled(false);
    settings.AreDevToolsEnabled(false);
    settings.IsStatusBarEnabled(false);
    settings.AreDefaultContextMenusEnabled(false);
    // Default User-Agent: no disguise.
    core.NavigationStarting(
        [state](auto const&,
                webview2::CoreWebView2NavigationStartingEventArgs const&
                    args) {
          const std::wstring uri(args.Uri());
          if (!AllowedHost(uri)) {
            args.Cancel(true);
            state->SetStatus(
                L"Esta página foi bloqueada: o login só navega em "
                L"páginas do Google/YouTube.");
            return;
          }
          if (IsSignInHost(UriHost(uri))) {
            // Back in the sign-in/account-choice flow: a fresh
            // round of auto-detection is allowed afterwards, and
            // any earlier detected account is stale (the person
            // may be switching account/channel).
            state->sawSignInFlow = true;
            state->autoDetectAttempts = 0;
            if (state->confirming) {
              state->confirming = false;
              state->detectedName.clear();
              SetWindowTextW(state->concludeButton,
                             L"Já fiz login");
            }
          }
        });
    core.NavigationCompleted(
        [state](auto const&,
                webview2::CoreWebView2NavigationCompletedEventArgs const&
                    args) {
          if (!args.IsSuccess()) return;
          const std::wstring host = CurrentHost(state);
          if (IsSignInHost(host)) state->sawSignInFlow = true;
          // Leaving Google's flow and landing on YouTube
          // Music/YouTube is the end of the login: validate by
          // itself, still asking before anything is stored.
          if (IsPostLoginHost(host)) MaybeAutoDetectLogin(state);
          if (state->beginOk && !state->confirming &&
              !state->validating) {
            if (IsPostLoginHost(host) &&
                state->autoDetectAttempts >= kMaxAutoDetectAttempts) {
              state->SetStatus(
                  L"Não confirmei o login automaticamente. Se você "
                  L"já entrou, toque em \"Já fiz login\" no canto "
                  L"superior direito.");
            } else {
              state->SetStatus(
                  L"Entre na sua conta e escolha o canal, se o "
                  L"Google pedir. Quando o YouTube Music abrir, eu "
                  L"detecto o login e confirmo a conta aqui em cima.");
            }
          }
        });
    core.NewWindowRequested(
        [state](auto const&,
                webview2::CoreWebView2NewWindowRequestedEventArgs const&
                    args) {
          args.Handled(true);
          const std::wstring uri(args.Uri());
          if (AllowedHost(uri) && state->controller) {
            state->controller.CoreWebView2().Navigate(winrt::hstring(uri));
          }
        });
    core.DownloadStarting(
        [](auto const&,
           webview2::CoreWebView2DownloadStartingEventArgs const& args) {
          args.Cancel(true);
          args.Handled(true);
        });
    core.PermissionRequested(
        [](auto const&,
           webview2::CoreWebView2PermissionRequestedEventArgs const& args) {
          args.State(webview2::CoreWebView2PermissionState::Deny);
        });
    WriteLog("window open, navigating to Google sign-in");
    core.Navigate(winrt::hstring(
        L"https://accounts.google.com/ServiceLogin?service=youtube&"
        L"continue=https%3A%2F%2Fmusic.youtube.com%2F"));
  } catch (winrt::hresult_error const& error) {
    state->FailOpen("environment/controller",
                    static_cast<long long>(error.code()));
  } catch (...) {
    state->FailOpen("environment/controller", 0);
  }
}

void ScheduleAutoDetectRetry(std::shared_ptr<State> state) {
  if (state->autoRetryScheduled ||
      state->autoDetectAttempts >= kMaxAutoDetectAttempts ||
      state->resolved.load()) {
    return;
  }
  state->autoRetryScheduled = true;
  auto dispatcher = state->dispatcher;
  std::thread([state, dispatcher] {
    std::this_thread::sleep_for(
        std::chrono::milliseconds(kAutoDetectRetryMs));
    if (dispatcher) {
      dispatcher.TryEnqueue([state] {
        state->autoRetryScheduled = false;
        MaybeAutoDetectLogin(state);
      });
    }
  }).detach();
}

winrt::fire_and_forget CaptureAndValidate(std::shared_ptr<State> state,
                                          bool automatic = false);

void MaybeAutoDetectLogin(std::shared_ptr<State> state) {
  if (!state->beginOk || state->confirming || state->validating ||
      state->committing || state->committed || state->closing ||
      state->resolved.load() || !state->sawSignInFlow) {
    return;
  }
  if (!IsPostLoginHost(CurrentHost(state))) return;
  if (state->autoDetectAttempts >= kMaxAutoDetectAttempts) return;
  const auto now = std::chrono::steady_clock::now();
  if (state->lastAutoDetect.time_since_epoch().count() != 0 &&
      now - state->lastAutoDetect <
          std::chrono::milliseconds(kAutoDetectDebounceMs)) {
    return;
  }
  ++state->autoDetectAttempts;
  state->lastAutoDetect = now;
  WriteLog("auto-detect login attempt=" +
           std::to_string(state->autoDetectAttempts));
  state->SetStatus(L"Detectei o login, confirmando a conta…");
  CaptureAndValidate(state, true);
}

winrt::fire_and_forget CaptureAndValidate(std::shared_ptr<State> state,
                                          bool automatic) {
  if (state->validating) co_return;
  state->validating = true;
  try {
    if (!state->controller) throw std::runtime_error("no controller");
    auto core = state->controller.CoreWebView2();
    if (!core) throw std::runtime_error("no core");
    static const wchar_t* kUris[] = {
        L"https://music.youtube.com/", L"https://www.youtube.com/",
        L"https://accounts.youtube.com/", L"https://accounts.google.com/",
        L"https://www.google.com/"};
    std::set<std::string> seen;
    std::string cookiesJson = "[";
    bool first = true;
    for (const wchar_t* uri : kUris) {
      auto cookies =
          co_await core.Profile().CookieManager().GetCookiesAsync(
              winrt::hstring(uri));
      for (auto const& cookie : cookies) {
        const std::string name = winrt::to_string(cookie.Name());
        const std::string domain = winrt::to_string(cookie.Domain());
        const std::string path = winrt::to_string(cookie.Path());
        const std::string key = name + "|" + domain + "|" + path;
        if (!seen.insert(key).second) continue;
        const auto expires = static_cast<long long>(cookie.Expires());
        if (!first) cookiesJson += ",";
        first = false;
        cookiesJson += "{\"name\":\"" + JsonEscape(name) +
                       "\",\"value\":\"" +
                       JsonEscape(winrt::to_string(cookie.Value())) +
                       "\",\"domain\":\"" + JsonEscape(domain) +
                       "\",\"path\":\"" + JsonEscape(path) +
                       "\",\"expires\":" + std::to_string(expires) +
                       ",\"secure\":" +
                       (cookie.IsSecure() ? "true" : "false") +
                       ",\"httpOnly\":" +
                       (cookie.IsHttpOnly() ? "true" : "false") + "}";
      }
    }
    cookiesJson += "]";
    state->candidateJson = "{\"profileId\":\"" +
                           JsonEscape(state->profileId) +
                           "\",\"generation\":" +
                           std::to_string(state->generation) +
                           ",\"cookies\":" + cookiesJson + "}";
    state->SetStatus(automatic
                         ? L"Detectei o login, confirmando a conta…"
                         : L"Conferindo a conta detectada…");
    auto dispatcher = state->dispatcher;
    std::thread([state, dispatcher, automatic] {
      std::string result;
      try {
        result = EmbeddedPython::instance()
                     .nativeRequest("youtube_web_session_validate",
                                    state->candidateJson)
                     .get();
      } catch (...) {
        result = "{}";
      }
      dispatcher.TryEnqueue([state, result, automatic] {
        state->validating = false;
        if (state->resolved.load() || state->closing) return;
        if (JsonBoolField(result, "success")) {
          // Davi 2026-12-23: detected login concludes by itself,
          // no extra click. Consent was already given on the
          // transparency screen before this window opened.
          state->detectedName = JsonStringField(result, "accountName");
          state->SetStatus(
              L"Conta detectada: " +
              (state->detectedName.empty()
                   ? std::wstring(L"conta do YouTube")
                   : Utf8ToWide(state->detectedName)) +
              L". Guardando a sessão cifrada só neste aparelho…");
          Commit(state);
        } else if (automatic) {
          // Not confirmed yet (still choosing account/channel, or
          // cookies settling): keep waiting quietly, retry a
          // bounded number of times, manual button as reserve.
          // Python's reason is not shown here on purpose.
          WriteLog("auto-detect not confirmed attempt=" +
                   std::to_string(state->autoDetectAttempts));
          if (state->autoDetectAttempts < kMaxAutoDetectAttempts) {
            state->SetStatus(
                L"Ainda não confirmei o login. Continue escolhendo "
                L"a conta ou o canal; eu tento de novo sozinho.");
            ScheduleAutoDetectRetry(state);
          } else {
            state->SetStatus(
                L"Não confirmei o login automaticamente. Se você "
                L"já entrou, toque em \"Já fiz login\" no canto "
                L"superior direito.");
          }
        } else {
          const std::string error = JsonStringField(result, "error");
          state->SetStatus(
              error.empty()
                  ? L"Não detectei login concluído. Entre na conta, "
                    L"abra o YouTube Music e tente concluir de novo."
                  : Utf8ToWide(error));
        }
      });
    }).detach();
  } catch (...) {
    state->validating = false;
    if (automatic &&
        state->autoDetectAttempts < kMaxAutoDetectAttempts) {
      state->SetStatus(
          L"Ainda não confirmei o login. Continue escolhendo a "
          L"conta ou o canal; eu tento de novo sozinho.");
      ScheduleAutoDetectRetry(state);
    } else if (automatic) {
      state->SetStatus(
          L"Não confirmei o login automaticamente. Se você já "
          L"entrou, toque em \"Já fiz login\" no canto superior direito.");
    } else {
      state->SetStatus(
          L"Não consegui ler a sessão desta janela. Tente concluir "
          L"de novo ou cancele — nada foi guardado.");
    }
  }
}

void Commit(std::shared_ptr<State> state) {
  if (state->committing || state->validating) return;
  state->committing = true;
  state->SetStatus(L"Guardando a sessão cifrada neste aparelho…");
  auto dispatcher = state->dispatcher;
  std::thread([state, dispatcher] {
    std::string payload = state->candidateJson;
    // Include the confirmed identity so a swapped account between
    // detection and confirmation is rejected in Python.
    if (!state->detectedName.empty() && payload.size() > 1) {
      payload.insert(payload.size() - 1,
                     ",\"expectedName\":\"" +
                         JsonEscape(state->detectedName) + "\"");
    }
    std::string result;
    try {
      result = EmbeddedPython::instance()
                   .nativeRequest("youtube_web_session_commit", payload)
                   .get();
    } catch (...) {
      result = "{}";
    }
    payload.assign(payload.size(), '\0');
    dispatcher.TryEnqueue([state, result] {
      state->committing = false;
      if (state->resolved.load() || state->closing) return;
      if (JsonBoolField(result, "success")) {
        state->committed = true;
        WriteLog("session committed");
        state->Finish(result);
      } else {
        const std::string error = JsonStringField(result, "error");
        state->confirming = false;
        // Account may have been switched after detection; allow a
        // fresh automatic round on the next post-login page.
        state->autoDetectAttempts = 0;
        SetWindowTextW(state->concludeButton,
                       L"Já fiz login");
        state->SetStatus(
            error.empty()
                ? L"Não foi possível guardar a sessão. Tente de novo."
                : Utf8ToWide(error));
      }
    });
  }).detach();
}

LRESULT CALLBACK WindowProc(HWND hwnd, UINT message, WPARAM wParam,
                            LPARAM lParam) {
  auto* raw = reinterpret_cast<State*>(
      GetWindowLongPtrW(hwnd, GWLP_USERDATA));
  if (message == WM_NCCREATE) {
    auto* create = reinterpret_cast<CREATESTRUCTW*>(lParam);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA,
                      reinterpret_cast<LONG_PTR>(create->lpCreateParams));
    return DefWindowProcW(hwnd, message, wParam, lParam);
  }
  if (!raw) return DefWindowProcW(hwnd, message, wParam, lParam);
  // The window thread owns a shared_ptr copy (see WindowThread); the
  // raw pointer stays valid until WM_DESTROY ends the message loop.
  State& state = *raw;
  switch (message) {
    case WM_SIZE:
      state.Layout();
      return 0;
    case WM_COMMAND: {
      const int id = LOWORD(wParam);
      try {
        if (id == kIdBack) {
          if (state.controller) {
            auto core = state.controller.CoreWebView2();
            if (core && core.CanGoBack()) core.GoBack();
          }
        } else if (id == kIdConclude) {
          if (!state.beginOk) {
            state.SetStatus(L"Aguarde a janela ficar pronta…");
          } else if (state.validating || state.committing) {
            state.SetStatus(L"Confirmando a conta detectada…");
          } else if (state.confirming) {
            Commit(g_state);
          } else {
            CaptureAndValidate(g_state);
          }
        } else if (id == kIdCancel) {
          state.Cancel();
        }
      } catch (...) {
        state.SetStatus(
            L"Algo falhou nesta janela. Nada foi guardado; você pode "
            L"cancelar e tentar de novo.");
      }
      return 0;
    }
    case WM_CLOSE:
      if (!state.resolved.load()) {
        state.Cancel();
      } else if (!state.closing) {
        state.closing = true;
        DestroyWindow(hwnd);
      }
      return 0;
    case WM_DESTROY:
      state.hwnd = nullptr;
      if (state.controller) {
        try {
          state.controller.Close();
        } catch (...) {
        }
        state.controller = nullptr;
      }
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(hwnd, message, wParam, lParam);
  }
}

HWND MakeLabel(HWND parent, const wchar_t* text, int x, int y, int width,
               int height) {
  return CreateWindowExW(0, L"STATIC", text,
                         WS_CHILD | WS_VISIBLE | SS_LEFT,
                         x, y, width, height, parent, nullptr,
                         GetModuleHandleW(nullptr), nullptr);
}

void WindowThread(std::shared_ptr<State> state) {
  g_state = state;
  try {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
  } catch (...) {
  }
  try {
    auto queueController =
        winrt::Microsoft::UI::Dispatching::DispatcherQueueController::
            CreateOnCurrentThread();
    state->dispatcher = queueController.DispatcherQueue();

    WNDCLASSEXW windowClass{};
    windowClass.cbSize = sizeof(windowClass);
    windowClass.lpfnWndProc = WindowProc;
    windowClass.hInstance = GetModuleHandleW(nullptr);
    windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    windowClass.hbrBackground =
        reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
    windowClass.lpszClassName = L"LomaTunesWebSessionWindow";
    RegisterClassExW(&windowClass);

    RECT workArea{};
    SystemParametersInfoW(SPI_GETWORKAREA, 0, &workArea, 0);
    const int width = 980;
    const int height = 760;
    const int x = workArea.left +
                  ((workArea.right - workArea.left) - width) / 2;
    const int y = workArea.top +
                  ((workArea.bottom - workArea.top) - height) / 2;
    state->hwnd = CreateWindowExW(
        0, windowClass.lpszClassName,
        L"Entrar no YouTube Music — página oficial do Google",
        WS_OVERLAPPEDWINDOW, x, y, width, height, nullptr, nullptr,
        windowClass.hInstance, state.get());
    if (!state->hwnd) {
      state->FailOpen("CreateWindowExW",
                      static_cast<long long>(GetLastError()));
      return;
    }

    MakeLabel(state->hwnd,
              L"Página oficial do Google/YouTube Music dentro do "
              L"LomaTunes",
              16, 10, 800, 24);
    MakeLabel(state->hwnd,
              L"Sua senha e a verificação em duas etapas são digitadas "
              L"só nesta página do Google. Ao concluir, o LomaTunes "
              L"guarda a sessão web completa cifrada só neste aparelho "
              L"e perfil, para a tela inicial, a fila e a busca de "
              L"músicas. Todos os dados "
              L"da sessão ficam no próprio dispositivo e não vão para "
              L"nenhum outro lugar.",
              16, 36, 920, 44);
    state->statusLabel = MakeLabel(
        state->hwnd, L"Abrindo a página oficial do Google…", 16, 84,
        920, 44);
    CreateWindowExW(0, L"BUTTON", L"Voltar",
                    WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 16, 134, 110,
                    36, state->hwnd,
                    reinterpret_cast<HMENU>(
                        static_cast<INT_PTR>(kIdBack)),
                    windowClass.hInstance, nullptr);
    state->concludeButton = CreateWindowExW(
        0, L"BUTTON", L"Já fiz login",
        WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 838, 8, 110, 28,
        state->hwnd,
        reinterpret_cast<HMENU>(static_cast<INT_PTR>(kIdConclude)),
        windowClass.hInstance, nullptr);
    CreateWindowExW(0, L"BUTTON", L"Cancelar",
                    WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 136, 134, 130,
                    36, state->hwnd,
                    reinterpret_cast<HMENU>(
                        static_cast<INT_PTR>(kIdCancel)),
                    windowClass.hInstance, nullptr);

    ShowWindow(state->hwnd, SW_SHOW);
    SetForegroundWindow(state->hwnd);
    state->Layout();

    // Capture barrier in Python before any conclusion is accepted.
    auto dispatcher = state->dispatcher;
    std::thread([state, dispatcher] {
      std::string result;
      try {
        result = EmbeddedPython::instance()
                     .nativeRequest("youtube_web_session_begin",
                                    "{\"profileId\":\"" +
                                        JsonEscape(state->profileId) +
                                        "\"}")
                     .get();
      } catch (...) {
        result = "{}";
      }
      dispatcher.TryEnqueue([state, result] {
        if (JsonBoolField(result, "success")) {
          const std::string needle = "\"generation\":";
          const size_t pos = result.find(needle);
          if (pos != std::string::npos) {
            try {
              state->generation =
                  std::stoll(result.substr(pos + needle.size()));
            } catch (...) {
            }
          }
          state->beginOk = true;
          WriteLog("capture prepared");
          // The page may already have landed on YouTube Music
          // before the capture barrier answered.
          MaybeAutoDetectLogin(state);
        } else {
          // Surface Python's real reason (profile mismatch, storage)
          // instead of one generic message; log stage/code only.
          const std::string code = JsonStringField(result, "code");
          const std::string error = JsonStringField(result, "error");
          WriteLog("capture prepare failed code=" +
                   (code.empty() ? std::string("UNKNOWN") : code));
          state->Finish(
              "{\"success\":false,\"code\":\"" +
              JsonEscape(code.empty() ? "WEB_SESSION_ERROR" : code) +
              "\",\"error\":\"" +
              JsonEscape(error.empty()
                             ? "Não foi possível preparar o login web "
                               "neste perfil."
                             : error) +
              "\"}");
        }
      });
    }).detach();

    InitializeWebView(state);

    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
    // Window closed without a terminal path (should not happen):
    // never leave the JS promise hanging or the gate latched.
    if (!state->resolved.load()) state->Cancel();
    queueController.ShutdownQueue();
  } catch (winrt::hresult_error const& error) {
    state->FailOpen("window-thread",
                    static_cast<long long>(error.code()));
  } catch (...) {
    state->FailOpen("window-thread", 0);
  }
  g_state = nullptr;
  try {
    winrt::uninit_apartment();
  } catch (...) {
  }
}

}  // namespace

bool OpenWebSessionLogin(std::string profileId, double consentVersion,
                         std::function<void(std::string)> done) {
  try {
    // Any recorded consent version opens; JS owns the current
    // notice version (v2 added music search). Reject only none.
    if (consentVersion < 1) {
      done("{\"success\":false,\"code\":\"WEB_SESSION_CONSENT_REQUIRED\","
           "\"error\":\"Confirme a transparência antes de abrir o "
           "login.\"}");
      return true;
    }
    bool expected = false;
    if (!g_open.compare_exchange_strong(expected, true)) return false;

    auto state = std::make_shared<State>();
    state->profileId = std::move(profileId);
    state->done = std::move(done);
    state->tempFolder = TempProfileFolder(state->profileId);
    // Own STA thread + message loop, like the miniplayer: the RN
    // Win32 UI thread has no XAML Application and must never be
    // asked to create WinUI windows.
    std::thread(WindowThread, state).detach();
    return true;
  } catch (...) {
    g_open = false;
    try {
      done("{\"success\":false,\"code\":\"WEB_SESSION_ERROR\","
           "\"error\":\"Não consegui abrir a janela de login do "
           "Google. O resto do aplicativo continua funcionando.\"}");
    } catch (...) {
    }
    return true;
  }
}

}  // namespace lomatunes
