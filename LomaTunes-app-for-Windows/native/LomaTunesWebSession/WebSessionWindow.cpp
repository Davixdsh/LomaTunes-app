#include "pch.h"
#include "WebSessionWindow.h"

#include "EmbeddedPython.h"

#include <windows.h>
#include <winrt/Microsoft.UI.Dispatching.h>
#include <winrt/Microsoft.UI.Xaml.Controls.Primitives.h>
#include <winrt/Microsoft.UI.Xaml.Controls.h>
#include <winrt/Windows.UI.Text.h>
#include <winrt/Microsoft.UI.Xaml.Media.Imaging.h>
#include <winrt/Microsoft.UI.Xaml.h>
#include <winrt/Microsoft.Web.WebView2.Core.h>
#include <winrt/Windows.Foundation.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <memory>
#include <set>
#include <thread>

namespace lomatunes {
namespace {

using namespace winrt::Microsoft::UI::Xaml;
using namespace winrt::Microsoft::UI::Xaml::Controls;
namespace webview2 = winrt::Microsoft::Web::WebView2::Core;

std::atomic<bool> g_open{false};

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

std::string JsonStringField(const std::string& json, const std::string& key) {
  const std::string needle = "\"" + key + "\":\"";
  const size_t start = json.find(needle);
  if (start == std::string::npos) return "";
  std::string value;
  for (size_t i = start + needle.size(); i < json.size(); ++i) {
    if (json[i] == '\\' && i + 1 < json.size()) {
      value += json[++i];
    } else if (json[i] == '"') {
      break;
    } else {
      value += json[i];
    }
  }
  return value;
}

bool JsonBoolField(const std::string& json, const std::string& key) {
  return json.find("\"" + key + "\":true") != std::string::npos;
}

std::wstring Utf8ToWide(const std::string& text) {
  if (text.empty()) return L"";
  const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(),
                                       static_cast<int>(text.size()),
                                       nullptr, 0);
  std::wstring wide(size, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(),
                      static_cast<int>(text.size()), wide.data(), size);
  return wide;
}

bool AllowedHost(const std::wstring& uri) {
  static const std::set<std::wstring> kHosts = {
      L"accounts.google.com", L"myaccount.google.com",
      L"consent.google.com", L"www.google.com", L"accounts.youtube.com",
      L"music.youtube.com", L"www.youtube.com", L"youtube.com"};
  try {
    const winrt::Windows::Foundation::Uri parsed{winrt::hstring(uri)};
    if (parsed.SchemeName() != L"https") return false;
    return kHosts.count(std::wstring(parsed.Host())) > 0;
  } catch (...) {
    return false;
  }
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
  return std::filesystem::path(localAppData) / L"LomaTunes" /
         L"web-session-login" /
         (Utf8ToWide(safe) + L"-" + std::to_wstring(stamp));
}

void DeleteFolderWithRetries(std::filesystem::path folder) {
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
  Window window{nullptr};
  WebView2 webView{nullptr};
  TextBlock status{nullptr};
  Button backButton{nullptr};
  Button concludeButton{nullptr};
  Button cancelButton{nullptr};
  Image avatar{nullptr};
  std::filesystem::path tempFolder;
  std::string candidateJson;  // native-only, cleared after commit
  std::string detectedName;
  bool beginOk = false;
  long long generation = -1;
  bool committed = false;
  bool confirming = false;
  std::atomic<bool> resolved{false};

  void Resolve(std::string json) {
    if (resolved.exchange(true)) return;
    g_open = false;
    if (done) done(std::move(json));
  }

  void SetStatus(const std::wstring& text) {
    if (status) status.Text(winrt::hstring(text));
  }

  void CloseWindow() {
    if (window) {
      auto closing = window;
      window = nullptr;
      closing.Close();
    }
  }

  void Finish(std::string json) {
    candidateJson.assign(candidateJson.size(), '\0');
    candidateJson.clear();
    if (!committed) {
      EmbeddedPython::instance().nativeRequest(
          "youtube_web_session_cancel", "{}");
    }
    DeleteFolderWithRetries(tempFolder);
    Resolve(std::move(json));
    CloseWindow();
  }

  void Cancel() {
    Finish("{\"success\":false,\"code\":\"WEB_SESSION_CANCELLED\","
           "\"error\":\"Login web cancelado. Nada foi guardado.\"}");
  }
};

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
    co_await state->webView.EnsureCoreWebView2Async(environment, options);
    auto core = state->webView.CoreWebView2();
    auto settings = core.Settings();
    settings.IsWebMessageEnabled(false);
    settings.AreDevToolsEnabled(false);
    settings.IsStatusBarEnabled(false);
    settings.AreDefaultContextMenusEnabled(false);
    // Default User-Agent: no disguise.
    core.NavigationStarting(
        [state](auto const&, webview2::CoreWebView2NavigationStartingEventArgs const& args) {
          if (!AllowedHost(std::wstring(args.Uri()))) {
            args.Cancel(true);
            state->SetStatus(
                L"Esta página foi bloqueada: o login só navega em "
                L"páginas do Google/YouTube.");
          }
        });
    core.NavigationCompleted(
        [state](auto const&, webview2::CoreWebView2NavigationCompletedEventArgs const& args) {
          if (args.IsSuccess() && state->beginOk && !state->confirming) {
            state->SetStatus(
                L"Entre na sua conta e escolha o canal, se o Google "
                L"pedir. Quando o YouTube Music abrir, toque em "
                L"\"Concluir e confirmar conta\".");
          }
        });
    core.NewWindowRequested(
        [state](auto const&, webview2::CoreWebView2NewWindowRequestedEventArgs const& args) {
          args.Handled(true);
          const std::wstring uri(args.Uri());
          if (AllowedHost(uri) && state->webView.CoreWebView2()) {
            state->webView.CoreWebView2().Navigate(winrt::hstring(uri));
          }
        });
    core.DownloadStarting(
        [](auto const&, webview2::CoreWebView2DownloadStartingEventArgs const& args) {
          args.Cancel(true);
          args.Handled(true);
        });
    core.PermissionRequested(
        [](auto const&, webview2::CoreWebView2PermissionRequestedEventArgs const& args) {
          args.State(webview2::CoreWebView2PermissionState::Deny);
        });
    core.Navigate(winrt::hstring(
        L"https://accounts.google.com/ServiceLogin?service=youtube&"
        L"continue=https%3A%2F%2Fmusic.youtube.com%2F"));
  } catch (...) {
    state->Finish(
        "{\"success\":false,\"code\":\"WEBVIEW2_RUNTIME_MISSING\","
        "\"error\":\"O componente WebView2 da Microsoft não está "
        "disponível. Reinstale o LomaTunes pelo instalador completo "
        "para baixá-lo; o resto do aplicativo continua funcionando.\"}");
  }
}

winrt::fire_and_forget CaptureAndValidate(std::shared_ptr<State> state) {
  try {
    auto core = state->webView.CoreWebView2();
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
                       "\",\"expires\":" +
                       std::to_string(expires) +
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
    state->SetStatus(L"Conferindo a conta detectada…");
    auto dispatcher = state->window.DispatcherQueue();
    std::thread([state, dispatcher] {
      std::string result =
          EmbeddedPython::instance()
              .nativeRequest("youtube_web_session_validate",
                             state->candidateJson)
              .get();
      dispatcher.TryEnqueue([state, result] {
        if (JsonBoolField(result, "success")) {
          state->confirming = true;
          state->detectedName = JsonStringField(result, "accountName");
          const std::string avatarUrl =
              JsonStringField(result, "avatarUrl");
          if (!avatarUrl.empty()) {
            try {
              state->avatar.Source(
                  Media::Imaging::BitmapImage{
                      winrt::Windows::Foundation::Uri{
                          winrt::hstring(Utf8ToWide(avatarUrl))}});
              state->avatar.Visibility(Visibility::Visible);
            } catch (...) {
            }
          }
          state->SetStatus(
              L"Conta detectada: " +
              (state->detectedName.empty()
                   ? std::wstring(L"conta do YouTube")
                   : Utf8ToWide(state->detectedName)) +
              L". Confirmar guardar a sessão cifrada só neste "
              L"aparelho e perfil? Todos os dados da sessão ficam no "
              L"próprio dispositivo e não vão para nenhum outro lugar.");
          state->concludeButton.Content(winrt::box_value(
              winrt::hstring(L"Confirmar e guardar neste aparelho")));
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
    state->SetStatus(
        L"Não consegui ler a sessão desta janela. Tente concluir de "
        L"novo ou cancele — nada foi guardado.");
  }
}

void Commit(std::shared_ptr<State> state) {
  state->SetStatus(L"Guardando a sessão cifrada neste aparelho…");
  auto dispatcher = state->window.DispatcherQueue();
  std::thread([state, dispatcher] {
    std::string payload = state->candidateJson;
    // Include the confirmed identity so a swapped account between
    // detection and confirmation is rejected in Python.
    if (!state->detectedName.empty() && payload.size() > 1) {
      payload.insert(payload.size() - 1,
                     ",\"expectedName\":\"" +
                         JsonEscape(state->detectedName) + "\"");
    }
    std::string result =
        EmbeddedPython::instance()
            .nativeRequest("youtube_web_session_commit", payload)
            .get();
    payload.assign(payload.size(), '\0');
    dispatcher.TryEnqueue([state, result] {
      if (JsonBoolField(result, "success")) {
        state->committed = true;
        state->Finish(result);
      } else {
        const std::string error = JsonStringField(result, "error");
        state->confirming = false;
        state->concludeButton.Content(winrt::box_value(
            winrt::hstring(L"Concluir e confirmar conta")));
        state->SetStatus(
            error.empty()
                ? L"Não foi possível guardar a sessão. Tente de novo."
                : Utf8ToWide(error));
      }
    });
  }).detach();
}

}  // namespace

bool OpenWebSessionLogin(std::string profileId, double consentVersion,
                         std::function<void(std::string)> done) {
  if (consentVersion != 1) {
    done("{\"success\":false,\"code\":\"WEB_SESSION_CONSENT_REQUIRED\","
         "\"error\":\"Confirme a transparência antes de abrir o login.\"}");
    return true;
  }
  bool expected = false;
  if (!g_open.compare_exchange_strong(expected, true)) return false;

  auto state = std::make_shared<State>();
  state->profileId = std::move(profileId);
  state->done = std::move(done);
  state->tempFolder = TempProfileFolder(state->profileId);

  Window window;
  state->window = window;
  window.Title(winrt::hstring(
      L"Entrar no YouTube Music — página oficial do Google"));

  Grid root;
  RowDefinition topRow;
  topRow.Height(GridLengthHelper::Auto());
  RowDefinition webRow;
  webRow.Height(GridLengthHelper::FromValueAndType(
      1, GridUnitType::Star));
  root.RowDefinitions().Append(topRow);
  root.RowDefinitions().Append(webRow);

  StackPanel top;
  top.Orientation(Orientation::Vertical);
  top.Padding(ThicknessHelper::FromLengths(16, 12, 16, 12));
  top.Spacing(8);

  TextBlock title;
  title.Text(winrt::hstring(
      L"Página oficial do Google/YouTube Music dentro do LomaTunes"));
  title.FontSize(18);
  title.FontWeight(winrt::Windows::UI::Text::FontWeights::SemiBold());
  title.TextWrapping(TextWrapping::Wrap);
  top.Children().Append(title);

  TextBlock transparency;
  transparency.Text(winrt::hstring(
      L"Sua senha e a verificação em duas etapas são digitadas só "
      L"nesta página do Google. Ao concluir, o LomaTunes guarda a "
      L"sessão web completa cifrada só neste aparelho e perfil, "
      L"para a tela inicial e a fila. Todos os dados da sessão "
      L"ficam no próprio dispositivo e não vão para nenhum outro "
      L"lugar."));
  transparency.TextWrapping(TextWrapping::Wrap);
  top.Children().Append(transparency);

  StackPanel statusRow;
  statusRow.Orientation(Orientation::Horizontal);
  statusRow.Spacing(10);
  Image avatar;
  avatar.Width(40);
  avatar.Height(40);
  avatar.Visibility(Visibility::Collapsed);
  state->avatar = avatar;
  statusRow.Children().Append(avatar);
  TextBlock status;
  status.Text(winrt::hstring(L"Abrindo a página oficial do Google…"));
  status.TextWrapping(TextWrapping::Wrap);
  state->status = status;
  statusRow.Children().Append(status);
  top.Children().Append(statusRow);

  StackPanel buttons;
  buttons.Orientation(Orientation::Horizontal);
  buttons.Spacing(10);
  Button back;
  back.Content(winrt::box_value(winrt::hstring(L"Voltar")));
  state->backButton = back;
  Button conclude;
  conclude.Content(
      winrt::box_value(winrt::hstring(L"Concluir e confirmar conta")));
  state->concludeButton = conclude;
  Button cancel;
  cancel.Content(winrt::box_value(winrt::hstring(L"Cancelar")));
  state->cancelButton = cancel;
  buttons.Children().Append(back);
  buttons.Children().Append(conclude);
  buttons.Children().Append(cancel);
  top.Children().Append(buttons);

  Grid::SetRow(top, 0);
  root.Children().Append(top);

  WebView2 webView;
  state->webView = webView;
  Grid::SetRow(webView, 1);
  root.Children().Append(webView);

  back.Click([state](auto const&, auto const&) {
    auto core = state->webView.CoreWebView2();
    if (core && core.CanGoBack()) core.GoBack();
  });
  conclude.Click([state](auto const&, auto const&) {
    if (!state->beginOk) {
      state->SetStatus(L"Aguarde a janela ficar pronta…");
      return;
    }
    if (state->confirming) {
      Commit(state);
    } else {
      CaptureAndValidate(state);
    }
  });
  cancel.Click([state](auto const&, auto const&) { state->Cancel(); });
  window.Closed([state](auto const&, auto const&) {
    if (!state->resolved.load()) {
      state->window = nullptr;
      state->Finish(
          "{\"success\":false,\"code\":\"WEB_SESSION_CANCELLED\","
          "\"error\":\"Login web cancelado. Nada foi guardado.\"}");
    }
  });

  window.Content(root);
  window.Activate();

  // Capture barrier in Python before any conclusion is accepted.
  auto dispatcher = window.DispatcherQueue();
  std::thread([state, dispatcher] {
    std::string result =
        EmbeddedPython::instance()
            .nativeRequest("youtube_web_session_begin",
                           "{\"profileId\":\"" +
                               JsonEscape(state->profileId) + "\"}")
            .get();
    dispatcher.TryEnqueue([state, result] {
      if (JsonBoolField(result, "success")) {
        const std::string needle = "\"generation\":";
        const size_t pos = result.find(needle);
        if (pos != std::string::npos) {
          state->generation = std::stoll(result.substr(pos + needle.size()));
        }
        state->beginOk = true;
      } else {
        state->Finish(
            "{\"success\":false,\"code\":\"WEB_SESSION_ERROR\","
            "\"error\":\"Não foi possível preparar o login web neste "
            "perfil.\"}");
      }
    });
  }).detach();

  InitializeWebView(state);
  return true;
}

}  // namespace lomatunes
