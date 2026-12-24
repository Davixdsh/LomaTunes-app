// POSIX process (Linux; basis for Android): pipe + posix_spawn.
// No shell. Phase 2: posix_spawn instead of fork+exec -- safe in a
// multithreaded process (React Native app), no child-side code runs
// between fork and exec, and spawn failure (missing binary) is
// reported synchronously by posix_spawn's return value on glibc and
// bionic (Android API 28+). fork+execvp remains as ENOSYS fallback.
// Verified on Linux in this environment; Android NOT verified.
//
// Android minSdk is 24 but bionic only exposes posix_spawn from
// API 28, so on Android the spawn family is resolved with dlsym at
// runtime (absent below API 28 -> fork+execvp fallback) instead of
// linking symbols the API-24 stub libraries do not provide.
#include "Process.hpp"

#include <cerrno>
#include <csignal>
#include <cstring>
#include <thread>
#include <chrono>
#include <mutex>

#include <fcntl.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#include <spawn.h>
#ifdef __ANDROID__
#include <dlfcn.h>
#endif

extern char** environ;

#ifdef __ANDROID__
namespace {
// Function-pointer shapes for the bionic posix_spawn family. The
// types come from <spawn.h>; only the functions are API-28-gated.
using SpawnFileActionsInit = int (*)(posix_spawn_file_actions_t*);
using SpawnFileActionsDestroy = int (*)(posix_spawn_file_actions_t*);
using SpawnFileActionsAddDup2 = int (*)(posix_spawn_file_actions_t*, int, int);
using SpawnFileActionsAddOpen = int (*)(posix_spawn_file_actions_t*, int,
                                        const char*, int, mode_t);
using SpawnFileActionsAddClose = int (*)(posix_spawn_file_actions_t*, int);
using PosixSpawnP = int (*)(pid_t*, const char*,
                            const posix_spawn_file_actions_t*,
                            const posix_spawnattr_t*, char* const*,
                            char* const*);

struct SpawnApi {
  SpawnFileActionsInit init;
  SpawnFileActionsDestroy destroy;
  SpawnFileActionsAddDup2 adddup2;
  SpawnFileActionsAddOpen addopen;
  SpawnFileActionsAddClose addclose;
  PosixSpawnP spawnp;
};

const SpawnApi* spawnApi() {
  static const SpawnApi* api = []() -> const SpawnApi* {
    static SpawnApi resolved{
        reinterpret_cast<SpawnFileActionsInit>(
            dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_init")),
        reinterpret_cast<SpawnFileActionsDestroy>(
            dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_destroy")),
        reinterpret_cast<SpawnFileActionsAddDup2>(
            dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_adddup2")),
        reinterpret_cast<SpawnFileActionsAddOpen>(
            dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_addopen")),
        reinterpret_cast<SpawnFileActionsAddClose>(
            dlsym(RTLD_DEFAULT, "posix_spawn_file_actions_addclose")),
        reinterpret_cast<PosixSpawnP>(dlsym(RTLD_DEFAULT, "posix_spawnp")),
    };
    if (!resolved.init || !resolved.destroy || !resolved.adddup2 ||
        !resolved.addopen || !resolved.addclose || !resolved.spawnp)
      return nullptr; // API < 28: fork+execvp fallback below.
    return &resolved;
  }();
  return api;
}
} // namespace
#endif // __ANDROID__

namespace loma {
namespace {

class PosixProcess final : public IProcess {
 public:
  PosixProcess(pid_t pid, int readFd, int errFd)
      : pid_(pid), fd_(readFd), errFd_(errFd) {
    if (errFd_ >= 0) errThread_ = std::thread(&PosixProcess::errMain, this);
  }
  ~PosixProcess() override {
    terminate();
    waitForExit(2000);
    if (fd_ >= 0) ::close(fd_);
    if (errThread_.joinable()) errThread_.join();
    if (errFd_ >= 0) ::close(errFd_);
  }
  std::string stderrTail() override {
    std::lock_guard<std::mutex> lock(errMutex_);
    return errTail_;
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
    const pid_t r = ::waitpid(pid_, &status, WNOHANG);
    if (r == pid_) { // record reap: exit code must not be lost
      reaped_ = true;
      exitCode_ = WIFEXITED(status) ? WEXITSTATUS(status)
                                    : 128 + WTERMSIG(status);
      return false;
    }
    return r == 0;
  }

 private:
  void errMain() {
    char buf[4096];
    for (;;) {
      const ssize_t n = ::read(errFd_, buf, sizeof(buf));
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) break;
      std::lock_guard<std::mutex> lock(errMutex_);
      errTail_.append(buf, static_cast<std::size_t>(n));
      if (errTail_.size() > 32768)
        errTail_.erase(0, errTail_.size() - 32768);
    }
  }
  pid_t pid_;
  int fd_;
  int errFd_;
  std::thread errThread_;
  std::mutex errMutex_;
  std::string errTail_;
  bool reaped_ = false;
  int exitCode_ = -1;
};

} // namespace

std::unique_ptr<IProcess> createProcess(const std::vector<std::string>& args) {
  if (args.empty()) return nullptr;
  int pipeFds[2];
  int errPipe[2];
#if defined(__linux__) || defined(__ANDROID__)
  if (::pipe2(pipeFds, O_CLOEXEC) != 0) return nullptr;
  if (::pipe2(errPipe, O_CLOEXEC) != 0) {
#else
  if (::pipe(pipeFds) != 0) return nullptr;
  if (::pipe(errPipe) != 0) {
#endif
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    return nullptr;
  }
  std::vector<char*> argv;
  argv.reserve(args.size() + 1);
  for (const auto& a : args) argv.push_back(const_cast<char*>(a.c_str()));
  argv.push_back(nullptr);

  // Primary path: posix_spawn with stdout -> pipe, stdin/stderr -> NUL.
#ifdef __ANDROID__
  if (const SpawnApi* spawn = spawnApi()) {
    posix_spawn_file_actions_t actions;
    if (spawn->init(&actions) == 0) {
      spawn->adddup2(&actions, pipeFds[1], STDOUT_FILENO);
      spawn->addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
      spawn->adddup2(&actions, errPipe[1], STDERR_FILENO);
      spawn->addclose(&actions, pipeFds[0]);
      spawn->addclose(&actions, pipeFds[1]);
      spawn->addclose(&actions, errPipe[0]);
      spawn->addclose(&actions, errPipe[1]);
      pid_t pid = -1;
      const int rc =
          spawn->spawnp(&pid, argv[0], &actions, nullptr, argv.data(), environ);
      spawn->destroy(&actions);
#else
  {
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) == 0) {
      posix_spawn_file_actions_adddup2(&actions, pipeFds[1], STDOUT_FILENO);
      posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null",
                                       O_RDONLY, 0);
      posix_spawn_file_actions_adddup2(&actions, errPipe[1],
                                       STDERR_FILENO);
      posix_spawn_file_actions_addclose(&actions, pipeFds[0]);
      posix_spawn_file_actions_addclose(&actions, pipeFds[1]);
      posix_spawn_file_actions_addclose(&actions, errPipe[0]);
      posix_spawn_file_actions_addclose(&actions, errPipe[1]);
      pid_t pid = -1;
      const int rc = posix_spawnp(&pid, argv[0], &actions, nullptr,
                                  argv.data(), environ);
      posix_spawn_file_actions_destroy(&actions);
#endif
      if (rc == 0) {
        ::close(pipeFds[1]);
        ::close(errPipe[1]);
        return std::make_unique<PosixProcess>(pid, pipeFds[0], errPipe[0]);
      }
      if (rc != ENOSYS) { // real spawn failure (e.g. ENOENT): report it
        ::close(pipeFds[0]);
        ::close(pipeFds[1]);
        ::close(errPipe[0]);
        ::close(errPipe[1]);
        return nullptr;
      }
      // ENOSYS: fall through to fork+execvp below.
    }
  }

  // Fallback: fork + execvp with exec-failure pipe.
  int errFds[2];
#if defined(__linux__) || defined(__ANDROID__)
  if (::pipe2(errFds, O_CLOEXEC) != 0) {
#else
  if (::pipe(errFds) != 0) {
#endif
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    ::close(errPipe[0]); ::close(errPipe[1]);
    return nullptr;
  }
  if (::fcntl(errFds[1], F_SETFD, FD_CLOEXEC) != 0) {
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    ::close(errPipe[0]); ::close(errPipe[1]);
    ::close(errFds[0]); ::close(errFds[1]);
    return nullptr;
  }
  const pid_t pid = ::fork();
  if (pid < 0) {
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    ::close(errPipe[0]); ::close(errPipe[1]);
    ::close(errFds[0]); ::close(errFds[1]);
    return nullptr;
  }
  if (pid == 0) {
    // Async-signal-safe calls only between fork and exec.
    ::signal(SIGTERM, SIG_DFL);
    ::signal(SIGPIPE, SIG_DFL);
    const int devNull = ::open("/dev/null", O_RDONLY);
    if (devNull >= 0) { ::dup2(devNull, STDIN_FILENO); ::close(devNull); }
    ::dup2(pipeFds[1], STDOUT_FILENO);
    ::dup2(errPipe[1], STDERR_FILENO);
    ::close(pipeFds[0]); ::close(pipeFds[1]);
    ::close(errPipe[0]); ::close(errPipe[1]);
    ::close(errFds[0]);
    ::execv(argv[0], argv.data()); // absolute path, no PATH search
    const int e = errno;
    (void)!::write(errFds[1], &e, sizeof(e));
    _exit(127);
  }
  ::close(pipeFds[1]);
  ::close(errPipe[1]);
  ::close(errFds[1]);
  int childErr = 0;
  ssize_t n = 0;
  while (n < static_cast<ssize_t>(sizeof(childErr))) {
    const ssize_t r = ::read(errFds[0],
        reinterpret_cast<char*>(&childErr) + n, sizeof(childErr) - n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) break;
    n += r;
  }
  ::close(errFds[0]);
  if (n == static_cast<ssize_t>(sizeof(childErr))) {
    ::close(pipeFds[0]);
    ::close(errPipe[0]);
    int status = 0;
    ::waitpid(pid, &status, 0);
    return nullptr;
  }
  return std::make_unique<PosixProcess>(pid, pipeFds[0], errPipe[0]);
}

} // namespace loma
