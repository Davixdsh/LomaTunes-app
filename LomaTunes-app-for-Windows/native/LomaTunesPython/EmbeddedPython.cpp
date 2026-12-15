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
    // Release the GIL held by the initializing thread; the worker thread
    // acquires it per call. The main thread state is kept for shutdown.
    PyEval_SaveThread();
    initialized_ = true;
    initStage_ = "ready";
    initError_.clear();
    worker_ = std::thread(&EmbeddedPython::workerLoop, this);
  });
  error = initError_;
  return initialized_;
}

std::future<std::string> EmbeddedPython::status() {
  Job job;
  job.function = "status";
  auto future = job.result.get_future();
  if (!initialized_) {
    job.result.set_value(
        "{\"success\":false,\"module_registered\":true,"
        "\"python_initialized\":false,\"dependencies_ready\":false,"
        "\"search_ready\":false,\"stage\":\"" + initStage_ +
        "\",\"code\":\"PYTHON_INIT_FAILED\",\"error\":\"" +
        jsonEscape(initError_.empty() ? "CPython nao inicializado."
                                      : initError_) +
        "\"}");
    return future;
  }
  {
    std::lock_guard<std::mutex> lock(mutex_);
    queue_.push_back(std::move(job));
  }
  cv_.notify_one();
  return future;
}

std::future<std::string> EmbeddedPython::request(std::string action,
                                                 std::string payloadJson) {
  Job job;
  job.function = "request_json";
  job.action = std::move(action);
  job.payloadJson = std::move(payloadJson);
  auto future = job.result.get_future();
  if (!initialized_) {
    job.result.set_value(errorJson(
        "PYTHON_INIT_FAILED",
        initError_.empty() ? "CPython incorporado nao inicializado."
                           : initError_,
        initStage_));
    return future;
  }
  {
    std::lock_guard<std::mutex> lock(mutex_);
    queue_.push_back(std::move(job));
  }
  cv_.notify_one();
  return future;
}

std::future<std::string> EmbeddedPython::romanize(std::string payloadJson) {
  Job job;
  job.function = "romanize_json";
  job.payloadJson = std::move(payloadJson);
  auto future = job.result.get_future();
  if (!initialized_) {
    job.result.set_value(errorJson(
        "PYTHON_INIT_FAILED",
        initError_.empty() ? "CPython incorporado nao inicializado."
                           : initError_,
        initStage_));
    return future;
  }
  {
    std::lock_guard<std::mutex> lock(mutex_);
    queue_.push_back(std::move(job));
  }
  cv_.notify_one();
  return future;
}

void EmbeddedPython::cancelCurrent() {
  unsigned long tid = 0;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    // Drop queued work; the running job gets an async exception.
    while (!queue_.empty()) {
      queue_.front().result.set_value(
          errorJson("CANCELLED", "Requisicao cancelada."));
      queue_.pop_front();
    }
    if (jobRunning_) tid = workerThreadId_;
  }
  if (tid && initialized_) {
    PyGILState_STATE gil = PyGILState_Ensure();
    PyThreadState_SetAsyncExc(tid, PyExc_KeyboardInterrupt);
    PyGILState_Release(gil);
  }
}

std::string EmbeddedPython::callPython(Job& job) {
  PyGILState_STATE gil = PyGILState_Ensure();
  {
    std::lock_guard<std::mutex> lock(mutex_);
    workerThreadId_ = PyThreadState_Get()->thread_id;
    jobRunning_ = true;
  }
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
    std::string ytDlpVersion, ytmusicVersion, importError;
    bool ytDlp = importVersion("yt_dlp", nullptr, ytDlpVersion, importError);
    if (ytDlp) {
      PyObject* mod = PyImport_ImportModule("yt_dlp.version");
      if (mod) {
        PyObject* v = PyObject_GetAttrString(mod, "__version__");
        if (v) {
          const char* utf8 = PyUnicode_AsUTF8(v);
          if (utf8) ytDlpVersion = utf8;
          Py_DECREF(v);
        } else PyErr_Clear();
        Py_DECREF(mod);
      } else PyErr_Clear();
    }
    bool ytmusic = ytDlp && importVersion("ytmusicapi", "__version__",
                                          ytmusicVersion, importError);
    std::string mainVersion;
    bool shared = ytmusic &&
        importVersion("ytdlp.main", "VERSION", mainVersion, importError);
    bool ready = ytDlp && ytmusic && shared;
    output = std::string("{\"success\":") + (ready ? "true" : "false") +
        ",\"module_registered\":true,\"python_initialized\":true" +
        ",\"dependencies_ready\":" + (ready ? "true" : "false") +
        ",\"search_ready\":" + (ready ? "true" : "false") +
        ",\"stage\":\"" + (ready ? "ready" : "import") + "\"" +
        ",\"python_version\":\"" + jsonEscape(Py_GetVersion()) + "\"" +
        ",\"yt_dlp_version\":\"" + jsonEscape(ytDlpVersion) + "\"" +
        ",\"ytmusicapi_version\":\"" + jsonEscape(ytmusicVersion) + "\"" +
        ",\"imports\":{\"yt_dlp\":" + (ytDlp ? "true" : "false") +
        ",\"ytmusicapi\":" + (ytmusic ? "true" : "false") +
        ",\"ytdlp_main\":" + (shared ? "true" : "false") + "}" +
        (ready ? "" : ",\"code\":\"PYTHON_IMPORT_FAILED\",\"error\":\"" +
                          jsonEscape(importError) + "\"") +
        "}";
    {
      std::lock_guard<std::mutex> lock(mutex_);
      jobRunning_ = false;
    }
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
      if (job.function == "request_json") {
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
  {
    std::lock_guard<std::mutex> lock(mutex_);
    jobRunning_ = false;
  }
  PyGILState_Release(gil);
  return output;
}

void EmbeddedPython::workerLoop() {
  for (;;) {
    Job job;
    {
      std::unique_lock<std::mutex> lock(mutex_);
      cv_.wait(lock, [&] { return stopping_ || !queue_.empty(); });
      if (queue_.empty()) {
        if (stopping_) return;
        continue;
      }
      job = std::move(queue_.front());
      queue_.pop_front();
    }
    job.result.set_value(callPython(job));
  }
}

void EmbeddedPython::shutdown() {
  if (!initialized_) return;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    stopping_ = true;
  }
  cv_.notify_all();
  if (worker_.joinable()) worker_.join();
  // Re-acquire the GIL on this thread for a clean finalize (exit only).
  PyGILState_Ensure();
  Py_FinalizeEx();
  initialized_ = false;
}

}  // namespace lomatunes
