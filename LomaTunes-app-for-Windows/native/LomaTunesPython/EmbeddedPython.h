#pragma once
// Embedded CPython core for LomaTunes Windows.
//
// Design rules:
//  - Official CPython DLLs, in-process. No python.exe/subprocess/server.
//  - Interpreter initialized exactly once per process and not finalized on
//    JS reload; shutdown() is process-exit / test-harness only.
//  - Separate scheduler lanes so catalog work cannot occupy the worker
//    needed to start/change playback:
//      playback: 1 dedicated worker (stream extraction, highest priority)
//      catalog:  2 workers (search/playlists/status)
//      lyrics:   1 worker (romanization)
//      offline:  1 dedicated worker (user download; never queued
//                behind or evicted by catalog work)
//    CPython's GIL still serializes pure-Python bytecode, but network waits
//    release it; each worker acquires the GIL per call
//    through PyGILState_Ensure. Catalog HTTP clients are thread-local in
//    shared/python/ytdlp/search.py.
//  - Contract preserved: ytdlp.main.request_json / romanize_json.
#include <array>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace lomatunes {

struct EmbeddedPythonConfig {
  std::wstring pythonHome;
  std::vector<std::wstring> moduleSearchPaths;
};

class EmbeddedPython {
 public:
  static EmbeddedPython& instance();

  bool initialize(const EmbeddedPythonConfig& config, std::string& error);
  bool initialized() const { return initialized_; }
  std::string initStage() const { return initStage_; }
  std::string initError() const { return initError_; }
  std::future<std::string> status();
  std::future<std::string> request(std::string action, std::string payloadJson);
  std::future<std::string> romanize(std::string payloadJson);
  // Native-only sensitive request (web-session capture): unique
  // dedupe key with no payload, payload cleared after the call.
  // Never reachable from JS.
  std::future<std::string> nativeRequest(std::string action,
                                         std::string payloadJson);

  // Player-scoped cancel: drops queued playback/lyrics work and injects an
  // async exception into running playback/lyrics jobs. Catalog searches are
  // deliberately untouched, so leaving/changing the player cannot kill a
  // user's search (the old single-queue cancel did exactly that).
  void cancelCurrent();
  void shutdown();

  EmbeddedPython(const EmbeddedPython&) = delete;
  EmbeddedPython& operator=(const EmbeddedPython&) = delete;

 private:
  enum class Lane : size_t { Playback = 0, Catalog = 1, Lyrics = 2, Offline = 3 };
  static constexpr size_t kLaneCount = 4;

  struct Job {
    std::string function;  // request_json | romanize_json | status
    std::string action;
    std::string payloadJson;
    std::string key;       // dedupe key (function + action + payload)
    Lane lane = Lane::Catalog;
    int priority = 0;
    uint64_t sequence = 0;
    std::chrono::steady_clock::time_point enqueuedAt;
    std::vector<std::promise<std::string>> waiters;
    bool cancelled = false;
  };

  EmbeddedPython() = default;
  ~EmbeddedPython();

  std::future<std::string> enqueue(std::shared_ptr<Job> job);
  void workerLoop(Lane lane);
  std::string callPython(Job& job);
  void finishJob(const std::shared_ptr<Job>& job, std::string output,
                 const char* outcome);
  void cancelQueuedLocked(Lane lane, const std::string& onlyAction,
                          std::vector<std::shared_ptr<Job>>& cancelled);

  std::once_flag initOnce_;
  bool initialized_ = false;
  std::string initStage_ = "not-started";
  std::string initError_;
  std::wstring pythonHome_;

  std::vector<std::thread> workers_;
  std::mutex mutex_;
  std::array<std::condition_variable, kLaneCount> laneCv_;
  std::array<std::deque<std::shared_ptr<Job>>, kLaneCount> queues_;
  std::unordered_map<std::string, std::weak_ptr<Job>> inFlight_;
  std::array<std::unordered_set<unsigned long>, kLaneCount> runningThreadIds_;
  uint64_t nextSequence_ = 0;
  bool stopping_ = false;
};

}  // namespace lomatunes
