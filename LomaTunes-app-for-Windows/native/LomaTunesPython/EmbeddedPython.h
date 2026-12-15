#pragma once
// Embedded CPython core for LomaTunes Windows.
//
// Design rules (Fase 2 spec):
//  - Official CPython DLLs, in-process. No python.exe, no subprocess,
//    no local server, no sidecar.
//  - Interpreter initialized exactly once per process. It is deliberately
//    NOT finalized/reinitialized on JS reload (CPython extensions such as
//    yt-dlp's deps are not safe to re-import after Py_Finalize); shutdown()
//    is only for process exit / the standalone test harness.
//  - All Python work runs on one dedicated worker thread, so the UI/JS
//    thread never blocks; the GIL is acquired per call on that thread.
//  - Contract preserved from Android/Chaquopy:
//      ytdlp.main.request_json(action, payloadJson) -> JSON string
//      ytdlp.main.romanize_json(payloadJson)        -> JSON string
//    The shared Python package is used as-is from
//    LomaTunes-app-for-Windows/python (copied into the app package at
//    build time by scripts/prepare-python-runtime.ps1, never duplicated
//    in source control).
#include <condition_variable>
#include <deque>
#include <future>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace lomatunes {

struct EmbeddedPythonConfig {
  // Directory containing the embeddable CPython distribution
  // (python312.dll, python312.zip, Lib/site-packages, ...).
  // Empty = let CPython find its own home (test harness on Linux).
  std::wstring pythonHome;
  // Extra sys.path entries: shared python/ package + site-packages.
  std::vector<std::wstring> moduleSearchPaths;
};

class EmbeddedPython {
 public:
  static EmbeddedPython& instance();

  // Idempotent; safe to call from any thread. Returns false + error text
  // instead of crashing the app when the runtime is missing/broken.
  bool initialize(const EmbeddedPythonConfig& config, std::string& error);
  bool initialized() const { return initialized_; }
  // Stage where initialization stopped ("ready" on success) and the real
  // CPython error text, so the UI never shows a generic unavailable note.
  std::string initStage() const { return initStage_; }
  std::string initError() const { return initError_; }
  // Detailed status JSON: module/initialized/imports/versions/stage/error.
  // Runs import checks (yt_dlp, ytmusicapi, ytdlp.main) on the worker.
  std::future<std::string> status();

  // Async: queued on the Python worker thread. Resolves with the JSON
  // string returned by ytdlp.main.request_json / romanize_json, or a
  // {"success":false,...} JSON on native failure (same error shape the
  // Android bridge produces).
  std::future<std::string> request(std::string action, std::string payloadJson);
  std::future<std::string> romanize(std::string payloadJson);

  // Cooperative cancel of the currently running request (async exception
  // injected into the worker thread). Queued requests are dropped.
  void cancelCurrent();

  // Process-exit only. Drains the queue, stops the worker, finalizes CPython.
  void shutdown();

  EmbeddedPython(const EmbeddedPython&) = delete;
  EmbeddedPython& operator=(const EmbeddedPython&) = delete;

 private:
  EmbeddedPython() = default;
  ~EmbeddedPython();
  struct Job {
    std::string function;  // "request_json" | "romanize_json"
    std::string action;    // request_json only
    std::string payloadJson;
    std::promise<std::string> result;
  };
  void workerLoop();
  std::string callPython(Job& job);  // runs on worker thread, holds GIL

  std::once_flag initOnce_;
  bool initialized_ = false;
  std::string initStage_ = "not-started";
  std::string initError_;
  std::wstring pythonHome_;
  std::thread worker_;
  std::mutex mutex_;
  std::condition_variable cv_;
  std::deque<Job> queue_;
  bool stopping_ = false;
  unsigned long workerThreadId_ = 0;  // Python thread id, for cancel
  bool jobRunning_ = false;
};

}  // namespace lomatunes
