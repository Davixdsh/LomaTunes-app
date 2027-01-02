// Windows process: CreateProcessW + anonymous pipe, argument vector
// quoted per CommandLineToArgvW rules, no cmd.exe/shell.
// NOT compile-verified in the authoring environment (no Windows
// toolchain there); build with MSVC/CMake to verify. See README.
#include "Process.hpp"
#include "WindowsQuoting.hpp"

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

#include <string>
#include <mutex>
#include <thread>

namespace loma {
namespace {

std::wstring widen(const std::string& s) {
  if (s.empty()) return {};
  const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(),
                                    static_cast<int>(s.size()), nullptr, 0);
  if (n <= 0) return {}; // invalid UTF-8: caller must treat as failure
  std::wstring out(static_cast<std::size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()),
                      out.data(), n);
  return out;
}


class WindowsProcess final : public IProcess {
 public:
  WindowsProcess(HANDLE process, HANDLE readPipe, HANDLE errPipe)
      : process_(process), pipe_(readPipe), errPipe_(errPipe) {
    if (errPipe_) errThread_ = std::thread(&WindowsProcess::errMain, this);
  }
  ~WindowsProcess() override {
    terminate();
    waitForExit(2000);
    if (pipe_) CloseHandle(pipe_);
    if (errThread_.joinable()) errThread_.join();
    if (errPipe_) CloseHandle(errPipe_);
    if (process_) CloseHandle(process_);
  }
  std::string stderrTail() override {
    std::lock_guard<std::mutex> lock(errMutex_);
    return errTail_;
  }
  long read(std::uint8_t* dst, std::size_t maxBytes) override {
    DWORD got = 0;
    const DWORD want = static_cast<DWORD>(maxBytes > 0x7fffffffu ? 0x7fffffffu : maxBytes);
    if (!ReadFile(pipe_, dst, want, &got, nullptr)) {
      return GetLastError() == ERROR_BROKEN_PIPE ? 0 : -1; // EOF vs error
    }
    return static_cast<long>(got);
  }
  void terminate() override {
    if (process_ && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT)
      TerminateProcess(process_, 1);
  }
  std::optional<int> waitForExit(int timeoutMs) override {
    if (!process_) return std::nullopt;
    if (WaitForSingleObject(process_, static_cast<DWORD>(timeoutMs < 0 ? 0 : timeoutMs)) !=
        WAIT_OBJECT_0) {
      terminate(); // never block join() indefinitely
      if (WaitForSingleObject(process_, 2000) != WAIT_OBJECT_0)
        return std::nullopt;
    }
    DWORD code = 0;
    if (!GetExitCodeProcess(process_, &code)) return std::nullopt;
    return static_cast<int>(code);
  }
  bool running() override {
    return process_ && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT;
  }

 private:
  void errMain() {
    char buf[4096];
    for (;;) {
      DWORD got = 0;
      if (!ReadFile(errPipe_, buf, sizeof(buf), &got, nullptr) || got == 0)
        break;
      std::lock_guard<std::mutex> lock(errMutex_);
      errTail_.append(buf, got);
      if (errTail_.size() > 32768)
        errTail_.erase(0, errTail_.size() - 32768);
    }
  }
  HANDLE process_;
  HANDLE pipe_;
  HANDLE errPipe_;
  std::thread errThread_;
  std::mutex errMutex_;
  std::string errTail_;
};

} // namespace

std::unique_ptr<IProcess> createProcess(const std::vector<std::string>& args) {
  if (args.empty()) return nullptr;
  SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
  HANDLE readPipe = nullptr, writePipe = nullptr;
  if (!CreatePipe(&readPipe, &writePipe, &sa, 0)) return nullptr;
  SetHandleInformation(readPipe, HANDLE_FLAG_INHERIT, 0);
  HANDLE errRead = nullptr, errWrite = nullptr;
  if (!CreatePipe(&errRead, &errWrite, &sa, 0)) {
    CloseHandle(readPipe); CloseHandle(writePipe);
    return nullptr;
  }
  SetHandleInformation(errRead, HANDLE_FLAG_INHERIT, 0);

  std::wstring cmdline;
  for (const auto& a : args) if (!a.empty() && widen(a).empty()) { CloseHandle(readPipe); CloseHandle(writePipe); CloseHandle(errRead); CloseHandle(errWrite); return nullptr; }
  for (std::size_t i = 0; i < args.size(); ++i) {
    if (i) cmdline += L' ';
    cmdline += quoteWindowsArg(widen(args[i]));
  }
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  // NUL for stdin: inherited std handles can be invalid in a GUI
  // (unpackaged Win32) process. stderr goes to its own pipe,
  // drained by a reader thread into a bounded tail: stdout stays
  // exclusively PCM, diagnostics never block the decoder.
  SECURITY_ATTRIBUTES saNull{sizeof(saNull), nullptr, TRUE};
  HANDLE nulIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ|FILE_SHARE_WRITE,
                             &saNull, OPEN_EXISTING, 0, nullptr);
  si.hStdOutput = writePipe;
  si.hStdError = errWrite;
  si.hStdInput = nulIn;
  PROCESS_INFORMATION pi{};
  const BOOL ok = CreateProcessW(nullptr, cmdline.data(), nullptr, nullptr,
                                 TRUE, CREATE_NO_WINDOW, nullptr, nullptr,
                                 &si, &pi);
  CloseHandle(writePipe);
  CloseHandle(errWrite);
  if (nulIn) CloseHandle(nulIn);
  if (!ok) {
    CloseHandle(readPipe);
    CloseHandle(errRead);
    return nullptr;
  }
  CloseHandle(pi.hThread);
  return std::make_unique<WindowsProcess>(pi.hProcess, readPipe, errRead);
}

} // namespace loma
