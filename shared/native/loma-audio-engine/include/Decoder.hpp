#pragma once
// Decoder: one FFmpeg process + one std::thread feeding a RingBuffer.
// All blocking I/O lives on this thread, never in the audio callback.
#include <atomic>
#include <cstdint>
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "Process.hpp"
#include "RingBuffer.hpp"

namespace loma {

struct DecoderConfig {
  std::string ffmpegPath = "ffmpeg";
  std::string input; // file path or stream URL; passed as one argv entry
  std::uint32_t sampleRate = kSampleRate;
  // HTTP headers (stream inputs only, never logged) and the input
  // seek offset. Sanitized by buildFfmpegArgs().
  std::vector<std::pair<std::string, std::string>> headers;
  double startSeconds = 0.0;
};

// Pure argv builder (unit-tested, no process spawned): argument
// vector only, never a shell string. Headers with CRLF or a colon
// in the name are dropped (header injection), hop-by-hop headers
// (Host/Range/Accept-Encoding/Content-Length/Connection) are
// dropped, User-Agent becomes -user_agent, the rest become one
// -headers block. Header/seek/reconnect flags apply to http(s)
// inputs only; local files get plain input seeking.
std::vector<std::string> buildFfmpegArgs(const DecoderConfig& config);

class Decoder {
 public:
  explicit Decoder(RingBuffer& ring) : ring_(ring) {}
  ~Decoder() { stop(); }
  Decoder(const Decoder&) = delete;
  Decoder& operator=(const Decoder&) = delete;

  bool start(const DecoderConfig& config); // false: spawn/thread failure
  void stop(); // terminate process (unblocks read), join thread; bounded
  bool eof() const noexcept { return eof_.load(std::memory_order_acquire); }
  bool failed() const noexcept { return failed_.load(std::memory_order_acquire); }
  // errno from a failed spawn (0 = spawned fine / unknown).
  int spawnError() const noexcept { return spawnError_.load(std::memory_order_acquire); }
  std::optional<int> exitCode() const noexcept {
    const int code = exitCode_.load(std::memory_order_acquire);
    if (code == kNoExitCode) return std::nullopt;
    return code;
  }

 private:
  void threadMain();
  static constexpr int kNoExitCode = -1000000;

  RingBuffer& ring_;
  std::unique_ptr<IProcess> process_;
  std::thread thread_;
  std::atomic<bool> stop_{false};
  std::atomic<bool> eof_{false};
  std::atomic<bool> failed_{false};
  std::atomic<int> exitCode_{kNoExitCode};
  std::atomic<int> spawnError_{0};
};

} // namespace loma
