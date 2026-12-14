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

std::string errorJson(const std::string& code, const std::string& message) {
  // Same shape Android's bridge returns; message is internal/static here.
  return "{\"success\":false,\"code\":\"" + code +
         "\",\"stage\":\"PYTHON\",\"error\":\"" + message +
         "\",\"message\":\"" + message + "\"}";
}

std::string fetchPythonError() {
  PyObject *type = nullptr, *value = nullptr, *tb = nullptr;
  PyErr_Fetch(&type, &value, &tb);
  std::string message = "Erro desconhecido no Python incorporado.";
  if (value) {
    PyObject* text = PyObject_Str(value);
    if (text) {
      const char* utf8 = PyUnicode_AsUTF8(text);
      if (utf8) message = utf8;
      Py_DECREF(text);
    }
  }
  Py_XDECREF(type);
  Py_XDECREF(value);
  Py_XDECREF(tb);
  // Keep the JSON single-line and quote-safe enough for an error surface.
  std::string safe;
  for (char c : message) {
    if (c == '"' || c == '\\') safe += '\\';
    if (c == '\n' || c == '\r') { safe += ' '; continue; }
    safe += c;
  }
  return safe;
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
    PyConfig pyConfig;
    PyConfig_InitIsolatedConfig(&pyConfig);
    pyConfig.parse_argv = 0;
    pyConfig.write_bytecode = 0;
    pyConfig.buffered_stdio = 0;
    if (!config.pythonHome.empty()) {
      if (PyStatus_Exception(PyConfig_SetString(
              &pyConfig, &pyConfig.home, config.pythonHome.c_str()))) {
        initError_ = "Falha ao definir o home do CPython incorporado.";
        PyConfig_Clear(&pyConfig);
        return;
      }
    }
    PyStatus status = Py_InitializeFromConfig(&pyConfig);
    PyConfig_Clear(&pyConfig);
    if (PyStatus_Exception(status)) {
      initError_ = status.err_msg ? status.err_msg
                                  : "Py_InitializeFromConfig falhou.";
      return;
    }
    // Append shared-package paths AFTER init: setting
    // module_search_paths_set would replace the stdlib path entirely.
    for (const auto& path : config.moduleSearchPaths) {
      PyObject* sysPath = PySys_GetObject("path");  // borrowed
      PyObject* entry = PyUnicode_FromWideChar(path.c_str(), -1);
      if (!sysPath || !entry || PyList_Append(sysPath, entry) < 0) {
        Py_XDECREF(entry);
        initError_ = "Falha ao montar o sys.path do CPython incorporado.";
        return;
      }
      Py_DECREF(entry);
    }
    // Release the GIL held by the initializing thread; the worker thread
    // acquires it per call. The main thread state is kept for shutdown.
    PyEval_SaveThread();
    initialized_ = true;
    worker_ = std::thread(&EmbeddedPython::workerLoop, this);
  });
  error = initError_;
  return initialized_;
}

std::future<std::string> EmbeddedPython::request(std::string action,
                                                 std::string payloadJson) {
  Job job;
  job.function = "request_json";
  job.action = std::move(action);
  job.payloadJson = std::move(payloadJson);
  auto future = job.result.get_future();
  if (!initialized_) {
    job.result.set_value(errorJson("NATIVE_MODULE_ERROR",
                                   "CPython incorporado nao inicializado."));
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
    job.result.set_value(errorJson("NATIVE_MODULE_ERROR",
                                   "CPython incorporado nao inicializado."));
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
