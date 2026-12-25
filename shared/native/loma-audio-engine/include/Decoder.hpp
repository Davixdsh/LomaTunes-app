#pragma once
// Decoder: one FFmpeg process + one std::thread feeding a RingBuffer.
// All blocking I/O lives on this thread, never in the audio callback.
#include <atomic>
#include <functional>
#include <cstdint>
#include <memory>
#include <string>
#include <mutex>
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
  // Optional PCM tap (AutoMix analysis): invoked on the decoder
  // thread with each contiguous chunk of decoded interleaved
  // stereo f32, in order, before it is written to the ring.
  // Never invoked on the audio callback. Must not block for long
  // (it paces decoding) and must not throw back into the decoder.
  std::function<void(const float* interleaved, std::uint64_t frames)> pcmTap;
};

// Pure argv builder (unit-tested, no process spawned): argument
// vector only, never a shell string. Headers with CRLF or a colon
// in the name are dropped (header injection), hop-by-hop headers
// (Host/Range/Accept-Encoding/Content-Length/Connection) are
// dropped, User-Agent becomes -user_agent, the rest become one
// -headers block. Header/seek/reconnect flags apply to http(s)
// inputs only; local files get plain input seeking.
std::vector<std::string> buildFfmpegArgs(const DecoderConfig& config);

// Sanitized FFmpeg stderr for logs: URLs reduced to scheme://host,
// query strings, cookies and auth headers masked, control chars
// flattened, bounded. Never log raw stderr.
std::string sanitizeFfmpegStderr(const std::string& raw);
// Diagnostic stage from FFmpeg's own words + exit code:
// output-pipe-init / output-format-init / output-filter-init /
// ca-bundle / input-protocol-init / tls-handshake / http-open /
// container-probe / stream-selection / decoder-init /
// pcm-decode. The output-* and ca-bundle stages are
// broken-payload failures (pipe protocol, f32le muxer/encoder,
// resample filter or CA trust store missing): callers must not
// retry them with a fresh URL.
std::string classifyFfmpegStage(const std::string& sanitizedStderr,
                                int exitCode, bool remoteInput);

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
  // Sanitized stderr tail + classified stage, valid after failure.
  std::string stderrTail() const {
    std::lock_guard<std::mutex> lock(stderrMutex_);
    return stderrTail_;
  }
  std::string failureStage() const {
    std::lock_guard<std::mutex> lock(stderrMutex_);
    return failureStage_;
  }
  std::optional<int> exitCode() const noexcept {
    const int code = exitCode_.load(std::memory_order_acquire);
    if (code == kNoExitCode) return std::nullopt;
    return code;
  }

 private:
  void threadMain();
  static constexpr int kNoExitCode = -1000000;

  RingBuffer& ring_;
  std::function<void(const float*, std::uint64_t)> pcmTap_; // set in start()
  std::unique_ptr<IProcess> process_;
  std::thread thread_;
  std::atomic<bool> stop_{false};
  std::atomic<bool> eof_{false};
  std::atomic<bool> failed_{false};
  std::atomic<int> exitCode_{kNoExitCode};
  std::atomic<int> spawnError_{0};
  mutable std::mutex stderrMutex_;
  std::string stderrTail_;
  std::string failureStage_ = "pcm-decode";
  bool remoteInput_ = false;
};

} // namespace loma
