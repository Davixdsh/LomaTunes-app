// POSIX process (Linux; basis for Android): pipe + posix_spawn.
// No shell. Phase 2: posix_spawn instead of fork+exec -- safe in a
// multithreaded process (React Native app), no child-side code runs
// between fork and exec, and spawn failure (missing binary) is
// reported synchronously by posix_spawn's return value on glibc and
// bionic (Android API 28+). fork+execvp remains as ENOSYS fallback.
// Verified on Linux in this environment; Android NOT verified.
#include "Process.hpp"

#include <cerrno>
#include <csignal>
#include <cstring>
#include <thread>
#include <chrono>

#include <fcntl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#include <spawn.h>

extern char** environ;

namespace loma {
namespace {

class PosixProcess final : public IProcess {
 public:
  PosixProcess(pid_t pid, int readFd) : pid_(pid), fd_(readFd) {}
  ~PosixProcess() override {
    terminate();
    waitForExit(2000);
    if (fd_ >= 0) ::close(fd_);
  }
  long read(std::uint8_t* dst, std::size_t maxBytes) override {
    for (;;) {
      const ssize_t n = ::read(fd_, dst, maxBytes);
      if (n < 0 && errno == EINTR) continue;
      return static_cast<long>(n); // 0 EOF, -1 error
    }
  }
  void terminate() override {
    if (pid_ > 0 && !reaped_) ::kill(pid_, SIGTERM);
  }
  std::optional<int> waitForExit(int timeoutMs) override {
    if (reaped_) return exitCode_;
    const auto deadline = std::chrono::steady_clock::now() +
                          std::chrono::milliseconds(timeoutMs);
    for (;;) {
      int status = 0;
      const pid_t r = ::waitpid(pid_, &status, WNOHANG);
      if (r == pid_) {
        reaped_ = true;
        exitCode_ = WIFEXITED(status) ? WEXITSTATUS(status)
                                      : 128 + WTERMSIG(status);
        return exitCode_;
      }
      if (r < 0 && errno != EINTR) { reaped_ = true; exitCode_ = -1; return exitCode_; }
      if (std::chrono::steady_clock::now() >= deadline) {
        ::kill(pid_, SIGKILL); // never block join() indefinitely
        int status = 0;
        if (::waitpid(pid_, &status, 0) == pid_) {
          reaped_ = true;
          exitCode_ = WIFEXITED(status) ? WEXITSTATUS(status)
                                        : 128 + WTERMSIG(status);
          return exitCode_;
        }
        return std::nullopt;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
  }
  bool running() override {
    if (reaped_) return false;
    int status = 0;
    return ::waitpid(pid_, &status, WNOHANG) == 0;
  }

 private:
  pid_t pid_;
  int fd_;
  bool reaped_ = false;
  int exitCode_ = -1;
};

} // namespace

std::unique_ptr<IProcess> createProcess(const std::vector<std::string>& args) {
  if (args.empty()) return nullptr;
  int pipeFds[2];
  if (::pipe(pipeFds) != 0) return nullptr;
  std::vector<char*> argv;
  argv.reserve(args.size() + 1);
  for (const auto& a : args) argv.push_back(const_cast<char*>(a.c_str()));
  argv.push_back(nullptr);

  // Primary path: posix_spawn with stdout -> pipe, stdin/stderr -> NUL.
  {
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) == 0) {
      posix_spawn_file_actions_adddup2(&actions, pipeFds[1], STDOUT_FILENO);
      posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null",
                                       O_RDONLY, 0);
      posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null",
                                       O_WRONLY, 0);
      posix_spawn_file_actions_addclose(&actions, pipeFds[0]);
      posix_spawn_file_actions_addclose(&actions, pipeFds[1]);
      pid_t pid = -1;
      const int rc = posix_spawnp(&pid, argv[0], &actions, nullptr,
                                  argv.data(), environ);
      posix_spawn_file_actions_destroy(&actions);
      if (rc == 0) {
        ::close(pipeFds[1]);
        return std::make_unique<PosixProcess>(pid, pipeFds[0]);
      }
      if (rc != ENOSYS) { // real spawn failure (e.g. ENOENT): report it
        ::close(pipeFds[0]);
        ::close(pipeFds[1]);
        return nullptr;
      }
      // ENOSYS: fall through to fork+execvp below.
    }
  }

  // Fallback: fork + execvp with exec-failure pipe.
  int errFds[2];
  if (::pipe(errFds) != 0) {
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    return nullptr;
  }
  ::fcntl(errFds[1], F_SETFD, FD_CLOEXEC);
  const pid_t pid = ::fork();
  if (pid < 0) {
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    ::close(errFds[0]); ::close(errFds[1]);
    return nullptr;
  }
  if (pid == 0) {
    ::dup2(pipeFds[1], STDOUT_FILENO);
    const int devNull = ::open("/dev/null", O_WRONLY);
    if (devNull >= 0) { ::dup2(devNull, STDERR_FILENO); ::close(devNull); }
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    ::close(errFds[0]);
    ::execvp(argv[0], argv.data());
    const int e = errno;
    (void)!::write(errFds[1], &e, sizeof(e));
    _exit(127);
  }
  ::close(pipeFds[1]);
  ::close(errFds[1]);
  int childErr = 0;
  const ssize_t n = ::read(errFds[0], &childErr, sizeof(childErr));
  ::close(errFds[0]);
  if (n == static_cast<ssize_t>(sizeof(childErr))) {
    ::close(pipeFds[0]);
    int status = 0;
    ::waitpid(pid, &status, 0);
    return nullptr;
  }
  return std::make_unique<PosixProcess>(pid, pipeFds[0]);
}

} // namespace loma
