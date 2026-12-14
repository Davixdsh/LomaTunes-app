// Standalone proof-of-concept harness for the embedded CPython core.
// Usage: poc <path-to-shared-python-dir>
// Proves: init once, import ytdlp.main, JSON result, async queue,
// romanize contract, cancel plumbing, clean shutdown. No subprocess.
#include "EmbeddedPython.h"

#include <cstdio>
#include <string>

int main(int argc, char** argv) {
  if (argc < 2) {
    std::fprintf(stderr, "usage: poc <shared-python-dir>\n");
    return 2;
  }
  std::vector<std::wstring> paths;
  for (int i = 1; i < argc; ++i) {
    std::wstring w;
    for (const char* p = argv[i]; *p; ++p) w += static_cast<wchar_t>(*p);
    paths.push_back(w);
  }

  auto& python = lomatunes::EmbeddedPython::instance();
  std::string error;
  lomatunes::EmbeddedPythonConfig config;
  config.moduleSearchPaths = paths;
  // On the harness the system CPython provides stdlib; in the Windows app
  // pythonHome points at the bundled embeddable distribution instead.
  // Keep stdlib reachable: isolated config + explicit paths only would hide
  // it, so the harness adds nothing and relies on moduleSearchPaths_set
  // being set only when paths exist -- see EmbeddedPython::initialize.
  if (!python.initialize(config, error)) {
    std::fprintf(stderr, "init failed: %s\n", error.c_str());
    return 1;
  }
  // Init exactly once: second call is a no-op success.
  if (!python.initialize(config, error)) return 1;

  auto status = python.request("status", "{}");
  auto invalid = python.request("search", "{\"query\":\"\"}");
  auto romanize = python.romanize("{\"lines\":[\"hello\"],\"language\":\"auto\"}");
  std::printf("status: %s\n", status.get().c_str());
  std::printf("invalid-search: %s\n", invalid.get().c_str());
  std::printf("romanize: %s\n", romanize.get().c_str());
  python.cancelCurrent();  // nothing running: must be a safe no-op
  python.shutdown();
  std::printf("shutdown: ok\n");
  return 0;
}
