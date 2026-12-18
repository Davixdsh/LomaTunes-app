// C ABI implementation over the existing EmbeddedPython + PlayerEngine.
// Compiled together with those sources (see CMakeLists.txt); the engines
// themselves are NOT copied or modified by the Compose experiment.
#include "lomatunes_backend.h"

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "EmbeddedPython.h"
#include "PlayerEngine.h"
#include "video_surface.h"

#include <winrt/base.h>
#include <shobjidl.h>

namespace {

char* Dup(const std::string& text) {
  char* out = static_cast<char*>(std::malloc(text.size() + 1));
  if (!out) return nullptr;
  std::memcpy(out, text.data(), text.size());
  out[text.size()] = '\0';
  return out;
}

std::wstring WidenUtf8(const char* utf8) {
  if (!utf8 || !*utf8) return {};
  const int size = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, nullptr, 0);
  if (size <= 0) return {};
  std::wstring wide(static_cast<size_t>(size - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8, -1, wide.data(), size);
  return wide;
}

std::vector<std::wstring> SplitPaths(const char* utf8) {
  std::vector<std::wstring> paths;
  if (!utf8) return paths;
  const std::string all(utf8);
  size_t start = 0;
  while (start <= all.size()) {
    const size_t end = all.find('\n', start);
    const std::string line = all.substr(
        start, end == std::string::npos ? std::string::npos : end - start);
    if (!line.empty()) paths.push_back(WidenUtf8(line.c_str()));
    if (end == std::string::npos) break;
    start = end + 1;
  }
  return paths;
}

std::string ErrorJson(const char* code, const char* message) {
  // Same shape Python/native errors use; message is a fixed literal here,
  // never payload-derived, so no URL/token can leak through it.
  return std::string("{\"success\":false,\"code\":\"") + code +
         "\",\"stage\":\"NATIVE_MODULE\",\"error\":\"" + message +
         "\",\"message\":\"" + message + "\"}";
}

}  // namespace

extern "C" {

char* loma_python_init(const char* python_home_utf8,
                       const char* module_paths_utf8) {
  lomatunes::EmbeddedPythonConfig config;
  config.pythonHome = WidenUtf8(python_home_utf8);
  config.moduleSearchPaths = SplitPaths(module_paths_utf8);
  std::string error;
  auto& python = lomatunes::EmbeddedPython::instance();
  if (python.initialize(config, error)) return Dup("");
  return Dup(python.initStage() + ": " + error);
}

char* loma_python_request(const char* action_utf8,
                          const char* payload_json_utf8) {
  auto& python = lomatunes::EmbeddedPython::instance();
  if (!python.initialized()) {
    return Dup(ErrorJson("PYTHON_ERROR",
                         "Python incorporado nao inicializado."));
  }
  // Lane selection, priority, dedupe and cancellation live inside
  // EmbeddedPython; this call just waits on its future.
  return Dup(python.request(action_utf8 ? action_utf8 : "",
                            payload_json_utf8 ? payload_json_utf8 : "{}")
                 .get());
}

char* loma_python_romanize(const char* payload_json_utf8) {
  auto& python = lomatunes::EmbeddedPython::instance();
  if (!python.initialized()) {
    return Dup(ErrorJson("ROMANIZATION_ERROR",
                         "Python incorporado nao inicializado."));
  }
  return Dup(python.romanize(payload_json_utf8 ? payload_json_utf8 : "{}")
                 .get());
}

void loma_python_cancel_current(void) {
  lomatunes::EmbeddedPython::instance().cancelCurrent();
}

void loma_python_shutdown(void) {
  lomatunes::EmbeddedPython::instance().shutdown();
}

void loma_player_set_callbacks(loma_status_callback on_status,
                               loma_media_button_callback on_button) {
  // MediaPlayer/SMTC need a WinRT apartment and a stable app identity;
  // without the latter the Windows media flyout shows the exe name.
  try {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
  } catch (...) {
  }
  SetCurrentProcessExplicitAppUserModelID(L"ThisIsLoma.LomaTunesCompose");
  lomatunes::PlayerEngine::Instance().SetCallbacks(
      [on_status](std::string status) {
        if (on_status) on_status(status.c_str());
      },
      [on_button](std::string button) {
        if (on_button) on_button(button.c_str());
      });
}

char* loma_player_load(const char* request_json_utf8) {
  auto operation = lomatunes::PlayerEngine::Instance().LoadAsync(
      request_json_utf8 ? request_json_utf8 : "{}");
  return Dup(winrt::to_string(operation.get()));
}

char* loma_player_play(void) {
  return Dup(lomatunes::PlayerEngine::Instance().Play());
}

char* loma_player_pause(void) {
  return Dup(lomatunes::PlayerEngine::Instance().Pause());
}

char* loma_player_stop(void) {
  return Dup(lomatunes::PlayerEngine::Instance().Stop());
}

char* loma_player_unload(void) {
  return Dup(lomatunes::PlayerEngine::Instance().Unload());
}

char* loma_player_seek_to(double position_ms) {
  return Dup(lomatunes::PlayerEngine::Instance().SeekTo(position_ms));
}

char* loma_player_set_rate(double rate) {
  return Dup(lomatunes::PlayerEngine::Instance().SetRate(rate));
}

char* loma_player_set_volume(double volume) {
  return Dup(lomatunes::PlayerEngine::Instance().SetVolume(volume));
}

char* loma_player_set_muted(int muted) {
  return Dup(lomatunes::PlayerEngine::Instance().SetMuted(muted != 0));
}

char* loma_player_set_metadata(const char* metadata_json_utf8) {
  return Dup(lomatunes::PlayerEngine::Instance().SetMetadata(
      metadata_json_utf8 ? metadata_json_utf8 : "{}"));
}

char* loma_player_status(void) {
  return Dup(lomatunes::PlayerEngine::Instance().StatusJson());
}

int loma_video_surface_attach(void* parent_hwnd, int width, int height) {
  return lomatunes::video_surface::Attach(parent_hwnd, width, height) ? 1 : 0;
}

void loma_video_surface_resize(int width, int height) {
  lomatunes::video_surface::Resize(width, height);
}

void loma_video_surface_set_visible(int visible) {
  lomatunes::video_surface::SetVisible(visible != 0);
}

void loma_video_surface_refresh(void) {
  lomatunes::video_surface::Refresh();
}

void loma_video_surface_detach(void) { lomatunes::video_surface::Detach(); }

char* loma_video_surface_status(void) {
  return Dup(lomatunes::video_surface::StatusJson());
}

void loma_free(char* ptr) { std::free(ptr); }

}  // extern "C"
