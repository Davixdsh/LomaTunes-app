#pragma once
// Platform process abstraction: runs FFmpeg with an argument vector,
// NO shell, no string concatenation of user input.
// Implementations: platform/posix (Linux, verified here),
// platform/windows (CreateProcessW, written, NOT compile-verified
// in this environment), platform/android (POSIX exec of the bundled
// FFmpeg, NOT verified - no NDK here).
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace loma {

class IProcess {
 public:
  virtual ~IProcess() = default;
  // >0 bytes read, 0 = EOF (pipe closed), -1 = read error.
  // A short read is NOT EOF; callers loop. Blocking: decoder thread only.
  virtual long read(std::uint8_t* dst, std::size_t maxBytes) = 0;
  virtual void terminate() = 0; // ask/kill; safe to call twice
  // Exit code if the process ended within timeout, else nullopt.
  virtual std::optional<int> waitForExit(int timeoutMs) = 0;
  virtual bool running() = 0;
};

// Returns nullptr on spawn failure (missing binary, fork/exec error).
std::unique_ptr<IProcess> createProcess(const std::vector<std::string>& args);

} // namespace loma
