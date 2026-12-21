#include "EmbeddedPython.h"

#define PY_SSIZE_T_CLEAN
// CPython ships Release only: pyconfig.h would autolink python312_d.lib
// in Debug builds. Hide _DEBUG while including Python.h.
#if defined(_DEBUG)
#undef _DEBUG
#include <Python.h>
#define _DEBUG 1
#else
#include <Python.h>
#endif

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <utility>

namespace lomatunes {
namespace {

std::string jsonEscape(const std::string& text) {
  std::string safe;
  for (unsigned char c : text) {
    if (c == '"' || c == '\\') { safe += '\\'; safe += static_cast<char>(c); }
    else if (c == '\n' || c == '\r' || c == '\t') safe += ' ';
    else if (c >= 0x20) safe += static_cast<char>(c);
  }
  return safe;
}

std::string errorJson(const std::string& code, const std::string& message,
                      const std::string& stage = "PYTHON") {
  // Same shape Android's bridge returns, with the real error text.
  return "{\"success\":false,\"code\":\"" + code +
         "\",\"stage\":\"" + stage + "\",\"error\":\"" +
         jsonEscape(message) + "\",\"message\":\"" +
         jsonEscape(message) + "\"}";
}

std::string fetchPythonError() {
  PyObject *type = nullptr, *value = nullptr, *tb = nullptr;
  PyErr_Fetch(&type, &value, &tb);
  std::string message = "Erro desconhecido no Python incorporado.";
  if (type) {
    PyObject* name = PyObject_GetAttrString(type, "__name__");
    if (name) {
      const char* utf8 = PyUnicode_AsUTF8(name);
      if (utf8) message = std::string(utf8) + ": ";
      Py_DECREF(name);
    }
  }
  if (value) {
    PyObject* text = PyObject_Str(value);
    if (text) {
      const char* utf8 = PyUnicode_AsUTF8(text);
      if (utf8) message += utf8;
      Py_DECREF(text);
    }
  }
  Py_XDECREF(type);
  Py_XDECREF(value);
  Py_XDECREF(tb);
  return message;
}

}  // namespace

EmbeddedPython& EmbeddedPython::instance() {
  static EmbeddedPython self;
  return self;
}

EmbeddedPython::~EmbeddedPython() { shutdown(); }

bool EmbeddedPython::initialize(const EmbeddedPythonConfig& config,
                                std::string& error) {
  std::call_once(initOnce_, [&] {
    pythonHome_ = config.pythonHome;
    PyConfig pyConfig;
    PyConfig_InitIsolatedConfig(&pyConfig);
    pyConfig.parse_argv = 0;
    pyConfig.write_bytecode = 0;
    pyConfig.buffered_stdio = 0;
    pyConfig.site_import = 0;
    auto fail = [&](const char* stage, const std::string& message) {
      initStage_ = stage;
      initError_ = message;
      PyConfig_Clear(&pyConfig);
    };
    if (!config.pythonHome.empty()) {
      // Deterministic path configuration. The embeddable distribution
      // normally relies on python312._pth NEXT TO THE LOADED DLL, but
      // here python312.dll also sits beside LomaTunes.exe (the exe links
      // it) while the runtime tree lives in python\ -- so _pth lookup
      // and home-relative stdlib search are ambiguous. Set home, prefix
      // and the full module search path explicitly instead.
      initStage_ = "set-home";
      for (wchar_t** field : {&pyConfig.home, &pyConfig.prefix,
                              &pyConfig.exec_prefix, &pyConfig.base_prefix,
                              &pyConfig.base_exec_prefix}) {
        if (PyStatus_Exception(PyConfig_SetString(
                &pyConfig, field, config.pythonHome.c_str()))) {
          fail("set-home", "Falha ao definir o home do CPython incorporado.");
          return;
        }
      }
      initStage_ = "set-module-search-paths";
      pyConfig.module_search_paths_set = 1;
      std::vector<std::wstring> paths = {
          config.pythonHome + L"\\python312.zip",
          config.pythonHome,
          config.pythonHome + L"\\Lib\\site-packages",
      };
      paths.insert(paths.end(), config.moduleSearchPaths.begin(),
                   config.moduleSearchPaths.end());
      for (const auto& path : paths) {
        if (PyStatus_Exception(PyWideStringList_Append(
                &pyConfig.module_search_paths, path.c_str()))) {
          fail("set-module-search-paths",
               "Falha ao montar o sys.path do CPython incorporado.");
          return;
        }
      }
    }
    initStage_ = "py-initialize";
    PyStatus status = Py_InitializeFromConfig(&pyConfig);
    PyConfig_Clear(&pyConfig);
    if (PyStatus_Exception(status)) {
      initStage_ = "py-initialize";
      initError_ = status.err_msg ? status.err_msg
                                  : "Py_InitializeFromConfig falhou.";
      if (status.func) initError_ += std::string(" (") + status.func + ")";
      return;
    }
    // When pythonHome is empty (test harness / system CPython), explicit
    // module paths were not part of PyConfig; append them to sys.path
    // while this thread still holds the GIL. With a bundled home they are
    // already present and appending duplicates is harmless.
    if (PyObject* sysPath = PySys_GetObject("path")) {
      for (const auto& path : config.moduleSearchPaths) {
        if (PyObject* entry = PyUnicode_FromWideChar(path.c_str(), -1)) {
          PyList_Append(sysPath, entry);
          Py_DECREF(entry);
        }
      }
    }
    PyErr_Clear();
    // Release the GIL held by the initializing thread; worker threads
    // acquire it per call. The main thread state is kept for shutdown.
    PyEval_SaveThread();
    initialized_ = true;
    initStage_ = "ready";
    initError_.clear();
    // Playback gets a dedicated worker; catalog gets two (network waits
    // release the GIL, clients are thread-local); lyrics is isolated so
    // romanization never delays extraction or search.
    workers_.emplace_back(&EmbeddedPython::workerLoop, this, Lane::Playback);
    workers_.emplace_back(&EmbeddedPython::workerLoop, this, Lane::Catalog);
    workers_.emplace_back(&EmbeddedPython::workerLoop, this, Lane::Catalog);
    workers_.emplace_back(&EmbeddedPython::workerLoop, this, Lane::Lyrics);
    // The user's offline download gets its own worker: on the catalog
    // lane it sat at priority 20 behind searches and could be evicted
    // when the bounded queue filled (its own status polls included),
    // which saved lyrics but never started the audio/cover.
    workers_.emplace_back(&EmbeddedPython::workerLoop, this, Lane::Offline);
  });
  error = initError_;
  return initialized_;
}

namespace {

bool IsPlaybackAction(const std::string& action) {
  return action == "stream_url" || action == "audio_stream" ||
         action == "video_stream" || action == "stream_info" ||
         action == "audio_formats" || action == "video_formats" ||
         action == "audio_file" || action == "video_file" ||
         action == "info";
}

int PriorityFor(const std::string& function, const std::string& action) {
  if (function == "status") return 100;
  if (IsPlaybackAction(action)) return 100;
  // Offline progress/cancel must not wait behind catalog work; the
  // download itself runs on the dedicated offline lane.
  if (action == "offline_download_status" ||
      action == "offline_download_cancel") return 90;
  if (action == "offline_download") return 80;
  if (action.rfind("offline_", 0) == 0) return 85;
  if (action == "search") return 50;
  if (action == "import_playlist") return 40;
  if (function == "romanize_json") return 50;
  return 20;
}

const char* LaneName(int lane) {
  return lane == 0 ? "playback" : lane == 1 ? "catalog"
         : lane == 2 ? "lyrics" : "offline";
}

bool IsOfflineAction(const std::string& action) {
  return action == "offline_download";
}

std::string WithTiming(std::string output, const char* lane,
                       const std::string& action, long long queueMs,
                       long long execMs, const char* outcome) {
  // Timing travels with the result so JS diagnostics can separate queue
  // wait from Python/network execution. Never includes payload/URL/query.
  std::string timing = ",\"_timing\":{\"lane\":\"" + std::string(lane) +
      "\",\"action\":\"" + action + "\",\"queueMs\":" +
      std::to_string(queueMs) + ",\"execMs\":" + std::to_string(execMs) +
      ",\"totalMs\":" + std::to_string(queueMs + execMs) +
      ",\"outcome\":\"" + outcome + "\"}";
  if (!output.empty() && output.back() == '}') {
    output.insert(output.size() - 1, timing);
  }
  std::fprintf(stderr,
               "[python] lane=%s action=%s queueMs=%lld execMs=%lld "
               "totalMs=%lld outcome=%s\n",
               lane, action.c_str(), queueMs, execMs, queueMs + execMs,
               outcome);
  return output;
}

}  // namespace

void EmbeddedPython::cancelQueuedLocked(
    Lane lane, const std::string& onlyAction,
    std::vector<std::shared_ptr<Job>>& cancelled) {
  auto& queue = queues_[static_cast<size_t>(lane)];
  for (auto it = queue.begin(); it != queue.end();) {
    if (onlyAction.empty() || (*it)->action == onlyAction) {
      (*it)->cancelled = true;
      inFlight_.erase((*it)->key);
      cancelled.push_back(*it);
      it = queue.erase(it);
    } else {
      ++it;
    }
  }
}

void EmbeddedPython::finishJob(const std::shared_ptr<Job>& job,
                               std::string output, const char* outcome) {
  auto now = std::chrono::steady_clock::now();
  long long totalMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                          now - job->enqueuedAt)
                          .count();
  // finishJob is also used for queued cancellations (execMs=0); workerLoop
  // passes already-timed output for executed jobs via outcome="executed".
  std::string finalOutput =
      std::string(outcome) == "executed"
          ? std::move(output)
          : WithTiming(std::move(output),
                       LaneName(static_cast<int>(job->lane)),
                       job->action.empty() ? job->function : job->action,
                       totalMs, 0, outcome);
  for (auto& waiter : job->waiters) waiter.set_value(finalOutput);
  job->waiters.clear();
}

std::future<std::string> EmbeddedPython::enqueue(std::shared_ptr<Job> job) {
  std::promise<std::string> promise;
  auto future = promise.get_future();
  if (!initialized_) {
    promise.set_value(errorJson(
        "PYTHON_INIT_FAILED",
        initError_.empty() ? "CPython incorporado nao inicializado."
                           : initError_,
        initStage_));
    return future;
  }
  std::vector<std::shared_ptr<Job>> cancelled;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (stopping_) {
      promise.set_value(errorJson("CANCELLED", "Python encerrando."));
      return future;
    }
    // Dedupe identical in-flight work: repeated searches/extractions and
    // recommendation/user overlap share one Python execution.
    auto existing = inFlight_.find(job->key);
    if (existing != inFlight_.end()) {
      if (auto alive = existing->second.lock()) {
        if (!alive->cancelled) {
          alive->waiters.push_back(std::move(promise));
          return future;
        }
      }
      inFlight_.erase(existing);
    }
    // Latest wins for work that is only useful while current: queued
    // extraction of the same media type superseded by a newer
    // track/mode request. Running jobs are not interrupted here;
    // cancelCurrent() owns that decision.
    if (job->lane == Lane::Playback) {
      cancelQueuedLocked(Lane::Playback, job->action, cancelled);
    }
    job->sequence = ++nextSequence_;
    job->enqueuedAt = std::chrono::steady_clock::now();
    job->waiters.push_back(std::move(promise));
    auto& queue = queues_[static_cast<size_t>(job->lane)];
    // Priority insertion, FIFO within the same priority. Catalog is
    // bounded: stale low-priority work is dropped instead of accumulating
    // behind typing/recommendations.
    if (job->lane == Lane::Catalog && queue.size() >= 16) {
      // Offline control work (status/cancel/artwork/list/delete) is
      // user-initiated and never a victim, whatever the backlog.
      auto victim = queue.end();
      for (auto it = queue.begin(); it != queue.end(); ++it) {
        if ((*it)->action.rfind("offline_", 0) == 0) continue;
        if (victim == queue.end() ||
            (*it)->priority < (*victim)->priority ||
            ((*it)->priority == (*victim)->priority &&
             (*it)->sequence < (*victim)->sequence)) {
          victim = it;
        }
      }
      if (victim != queue.end() && (*victim)->priority <= job->priority) {
        (*victim)->cancelled = true;
        inFlight_.erase((*victim)->key);
        cancelled.push_back(*victim);
        queue.erase(victim);
      }
    }
    auto pos = std::find_if(queue.begin(), queue.end(), [&](const auto& queued) {
      return queued->priority < job->priority;
    });
    queue.insert(pos, job);
    inFlight_[job->key] = job;
  }
  for (auto& stale : cancelled) {
    finishJob(stale, errorJson("CANCELLED", "Requisicao substituida."),
              "cancelled-queued");
  }
  laneCv_[static_cast<size_t>(job->lane)].notify_one();
  return future;
}

std::future<std::string> EmbeddedPython::status() {
  auto job = std::make_shared<Job>();
  job->function = "status";
  job->action = "status";
  job->lane = Lane::Catalog;
  job->priority = PriorityFor(job->function, job->action);
  job->key = "status";
  if (!initialized_) {
    std::promise<std::string> promise;
    auto future = promise.get_future();
    promise.set_value(
        "{\"success\":false,\"module_registered\":true,"
        "\"python_initialized\":false,\"dependencies_ready\":false,"
        "\"search_ready\":false,\"stage\":\"" + initStage_ +
        "\",\"code\":\"PYTHON_INIT_FAILED\",\"error\":\"" +
        jsonEscape(initError_.empty() ? "CPython nao inicializado."
                                      : initError_) +
        "\"}");
    return future;
  }
  return enqueue(std::move(job));
}

std::future<std::string> EmbeddedPython::request(std::string action,
                                                 std::string payloadJson) {
  auto job = std::make_shared<Job>();
  job->function = "request_json";
  job->action = action;
  job->payloadJson = payloadJson;
  job->lane = IsPlaybackAction(action) ? Lane::Playback
              : IsOfflineAction(action) ? Lane::Offline : Lane::Catalog;
  job->priority = PriorityFor(job->function, action);
  job->key = job->function + ":" + action + ":" + payloadJson;
  return enqueue(std::move(job));
}

std::future<std::string> EmbeddedPython::romanize(std::string payloadJson) {
  auto job = std::make_shared<Job>();
  job->function = "romanize_json";
  job->action = "romanize";
  job->payloadJson = payloadJson;
  job->lane = Lane::Lyrics;
  job->priority = PriorityFor(job->function, job->action);
  job->key = job->function + ":" + payloadJson;
  return enqueue(std::move(job));
}

std::future<std::string> EmbeddedPython::nativeRequest(
    std::string action, std::string payloadJson) {
  auto job = std::make_shared<Job>();
  job->function = "native_request_json";
  job->action = action;
  job->payloadJson = std::move(payloadJson);
  job->lane = Lane::Catalog;
  job->priority = 90;
  // Unique key with NO payload: sensitive capture data must never
  // sit in the dedupe map key.
  static std::atomic<uint64_t> counter{0};
  job->key = "native:" + action + ":" +
             std::to_string(counter.fetch_add(1)) + ":" +
             std::to_string(
                 std::chrono::steady_clock::now().time_since_epoch().count());
  return enqueue(std::move(job));
}

void EmbeddedPython::cancelCurrent() {
  std::vector<std::shared_ptr<Job>> cancelled;
  std::vector<unsigned long> running;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    cancelQueuedLocked(Lane::Playback, "", cancelled);
    cancelQueuedLocked(Lane::Lyrics, "", cancelled);
    for (auto lane : {Lane::Playback, Lane::Lyrics}) {
      for (auto tid : runningThreadIds_[static_cast<size_t>(lane)]) {
        running.push_back(tid);
      }
    }
  }
  for (auto& job : cancelled) {
    finishJob(job, errorJson("CANCELLED", "Requisicao cancelada."),
              "cancelled-queued");
  }
  if (!running.empty() && initialized_) {
    PyGILState_STATE gil = PyGILState_Ensure();
    for (auto tid : running) {
      PyThreadState_SetAsyncExc(tid, PyExc_KeyboardInterrupt);
    }
    PyGILState_Release(gil);
  }
}

std::string EmbeddedPython::callPython(Job& job) {
  PyGILState_STATE gil = PyGILState_Ensure();
  unsigned long pythonTid = PyThreadState_Get()->thread_id;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    runningThreadIds_[static_cast<size_t>(job.lane)].insert(pythonTid);
  }
  auto clearRunning = [&] {
    std::lock_guard<std::mutex> lock(mutex_);
    runningThreadIds_[static_cast<size_t>(job.lane)].erase(pythonTid);
  };
  std::string output;
  if (job.function == "status") {
    // Import checks on the worker thread: proves stdlib, site-packages
    // (.pyd deps included) and the shared package all load for real.
    auto importVersion = [](const char* name, const char* attr,
                            std::string& version, std::string& error) {
      PyObject* mod = PyImport_ImportModule(name);
      if (!mod) { error = fetchPythonError(); return false; }
      if (attr) {
        PyObject* v = PyObject_GetAttrString(mod, attr);
        if (v) {
          const char* utf8 = PyUnicode_AsUTF8(v);
          if (utf8) version = utf8;
          Py_DECREF(v);
        } else {
          PyErr_Clear();
        }
      }
      Py_DECREF(mod);
      return true;
    };
    std::string mainVersion, importError;
    bool shared = importVersion("ytdlp.main", "VERSION", mainVersion, importError);
    bool ready = shared;
    output = std::string("{\"success\":") + (ready ? "true" : "false") +
        ",\"module_registered\":true,\"python_initialized\":true" +
        ",\"dependencies_ready\":" + (ready ? "true" : "false") +
        ",\"search_ready\":" + (ready ? "true" : "false") +
        ",\"stage\":\"" + (ready ? "ready" : "import") + "\"" +
        ",\"python_version\":\"" + jsonEscape(Py_GetVersion()) + "\"" +
        ",\"provider\":\"innertube\"" +
        ",\"provider_version\":\"" + jsonEscape(mainVersion) + "\"" +
        ",\"imports\":{\"ytdlp_main\":" + (shared ? "true" : "false") + "}" +
        (ready ? "" : ",\"code\":\"PYTHON_IMPORT_FAILED\",\"error\":\"" +
                          jsonEscape(importError) + "\"") +
        "}";
    clearRunning();
    PyGILState_Release(gil);
    return output;
  }
  PyObject* module = PyImport_ImportModule("ytdlp.main");
  if (!module) {
    output = errorJson("PYTHON_ERROR", fetchPythonError());
  } else {
    PyObject* fn = PyObject_GetAttrString(module, job.function.c_str());
    if (!fn || !PyCallable_Check(fn)) {
      output = errorJson("PYTHON_ERROR", fetchPythonError());
    } else {
      PyObject* result = nullptr;
      if (job.function == "request_json" || job.function == "native_request_json") {
        result = PyObject_CallFunction(fn, "ss", job.action.c_str(),
                                       job.payloadJson.c_str());
      } else {
        result = PyObject_CallFunction(fn, "s", job.payloadJson.c_str());
      }
      if (!result) {
        output = errorJson("PYTHON_ERROR", fetchPythonError());
      } else {
        const char* utf8 = PyUnicode_AsUTF8(result);
        output = utf8 ? utf8
                      : errorJson("PYTHON_ERROR",
                                  "Retorno Python nao e texto JSON.");
        Py_DECREF(result);
      }
    }
    Py_XDECREF(fn);
    Py_DECREF(module);
  }
  // Sensitive payloads do not linger in the job object.
  std::fill(job.payloadJson.begin(), job.payloadJson.end(), '\0');
  job.payloadJson.clear();
  job.payloadJson.shrink_to_fit();
  clearRunning();
  PyGILState_Release(gil);
  return output;
}

void EmbeddedPython::workerLoop(Lane lane) {
  const size_t laneIndex = static_cast<size_t>(lane);
  for (;;) {
    std::shared_ptr<Job> job;
    {
      std::unique_lock<std::mutex> lock(mutex_);
      laneCv_[laneIndex].wait(
          lock, [&] { return stopping_ || !queues_[laneIndex].empty(); });
      if (queues_[laneIndex].empty()) {
        if (stopping_) return;
        continue;
      }
      job = queues_[laneIndex].front();
      queues_[laneIndex].pop_front();
    }
    auto startedAt = std::chrono::steady_clock::now();
    long long queueMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            startedAt - job->enqueuedAt)
                            .count();
    std::string output;
    const char* outcome = "success";
    try {
      output = callPython(*job);
      if (output.find("\"success\":false") != std::string::npos) {
        outcome = "error";
      }
    } catch (...) {
      output = errorJson("PYTHON_ERROR", "Excecao nativa no worker Python.");
      outcome = "error";
    }
    long long execMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                           std::chrono::steady_clock::now() - startedAt)
                           .count();
    {
      std::lock_guard<std::mutex> lock(mutex_);
      auto it = inFlight_.find(job->key);
      if (it != inFlight_.end() && it->second.lock() == job) {
        inFlight_.erase(it);
      }
    }
    finishJob(job,
              WithTiming(std::move(output), LaneName(static_cast<int>(lane)),
                         job->action.empty() ? job->function : job->action,
                         queueMs, execMs, outcome),
              "executed");
  }
}

void EmbeddedPython::shutdown() {
  if (!initialized_ && workers_.empty()) return;
  std::vector<std::shared_ptr<Job>> cancelled;
  std::vector<unsigned long> running;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    if (stopping_) return;
    stopping_ = true;
    for (auto lane : {Lane::Playback, Lane::Catalog, Lane::Lyrics, Lane::Offline}) {
      cancelQueuedLocked(lane, "", cancelled);
      for (auto tid : runningThreadIds_[static_cast<size_t>(lane)]) {
        running.push_back(tid);
      }
    }
  }
  for (auto& job : cancelled) {
    finishJob(job, errorJson("CANCELLED", "Python encerrando."),
              "cancelled-queued");
  }
  for (auto& cv : laneCv_) cv.notify_all();
  if (!running.empty() && initialized_) {
    PyGILState_STATE gil = PyGILState_Ensure();
    for (auto tid : running) {
      PyThreadState_SetAsyncExc(tid, PyExc_KeyboardInterrupt);
    }
    PyGILState_Release(gil);
  }
  for (auto& worker : workers_) {
    if (worker.joinable()) worker.join();
  }
  workers_.clear();
  if (initialized_) {
    PyGILState_Ensure();
    Py_FinalizeEx();
    initialized_ = false;
  }
}

}  // namespace lomatunes
