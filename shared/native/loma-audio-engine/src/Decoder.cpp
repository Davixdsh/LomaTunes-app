#include "Decoder.hpp"

#include <array>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <vector>

namespace loma {


namespace {
std::string lower(std::string v) {
  for (char& c : v) c = static_cast<char>(std::tolower((unsigned char)c));
  return v;
}
bool isHttp(const std::string& input) {
  const std::string v = lower(input.substr(0, 8));
  return v.rfind("http://", 0) == 0 || v.rfind("https://", 0) == 0;
}
bool headerSafe(const std::string& name, const std::string& value) {
  if (name.empty() || value.empty()) return false;
  for (char c : name)
    if (c == ':' || c == '\r' || c == '\n' || c == ' ' || c == '\t')
      return false;
  for (char c : value)
    if (c == '\r' || c == '\n') return false;
  return true;
}
} // namespace

std::vector<std::string> buildFfmpegArgs(const DecoderConfig& config) {
  // Argument vector, no shell: input is exactly one argv entry even
  // if it contains spaces or quotes. -re is not used: decode as
  // fast as the ring drains; the audio callback is the clock.
  std::vector<std::string> args = {config.ffmpegPath, "-v", "error",
                                   "-nostdin"};
  const bool http = isHttp(config.input);
  if (http) {
    std::string block;
    for (const auto& [name, value] : config.headers) {
      if (!headerSafe(name, value)) continue;
      const std::string key = lower(name);
      if (key == "host" || key == "range" || key == "accept-encoding" ||
          key == "content-length" || key == "connection")
        continue;
      if (key == "user-agent") {
        args.insert(args.end(), {"-user_agent", value});
        continue;
      }
      block += name + ": " + value + "\r\n";
    }
    if (!block.empty()) args.insert(args.end(), {"-headers", block});
    // Signed stream URLs drop connections; reconnect resumes the
    // same URL (Range is FFmpeg's own, never the caller's header).
    args.insert(args.end(), {"-reconnect", "1", "-reconnect_streamed",
                             "1", "-reconnect_delay_max", "5"});
  }
  if (std::isfinite(config.startSeconds) && config.startSeconds > 0.001) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "%.3f", config.startSeconds);
    // Input seeking: fast (container index / HTTP Range), accurate
    // to the audio frame FFmpeg lands on; position base in the
    // engine is the requested target.
    args.insert(args.end(), {"-ss", buf});
  }
  args.insert(args.end(), {"-i", config.input, "-vn", "-sn", "-dn",
                           "-map", "0:a:0", "-f", "f32le", "-ac",
                           std::to_string(kChannels), "-ar",
                           std::to_string(config.sampleRate), "-"});
  return args;
}

bool Decoder::start(const DecoderConfig& config) {
  stop_ = false;
  eof_ = false;
  failed_ = false;
  exitCode_ = kNoExitCode;
  const std::vector<std::string> args = buildFfmpegArgs(config);
  process_ = createProcess(args);
  if (!process_) {
    spawnError_ = errno;
    failed_ = true;
    eof_ = true;
    return false;
  }
  try {
    thread_ = std::thread(&Decoder::threadMain, this);
  } catch (...) {
    process_->terminate();
    process_->waitForExit(2000);
    process_.reset();
    failed_ = true;
    eof_ = true;
    return false;
  }
  return true;
}

void Decoder::stop() {
  stop_ = true;
  if (process_) process_->terminate(); // unblocks read() in thread
  if (thread_.joinable()) thread_.join();
  if (process_) {
    if (auto code = process_->waitForExit(2000)) exitCode_ = *code;
    process_.reset();
  }
}

void Decoder::threadMain() {
  constexpr std::size_t kFrameBytes = kChannels * sizeof(float);
  std::array<std::uint8_t, 65536> bytes{};
  std::array<std::uint8_t, kFrameBytes> carry{};
  std::size_t carryLen = 0;
  std::vector<float> frames(16384 * kChannels);

  for (;;) {
    const long n = process_->read(bytes.data(), bytes.size());
    if (n < 0) { // read error, distinct from EOF
      failed_ = true;
      break;
    }
    if (n == 0) break; // EOF: pipe closed
    // Reassemble stereo frames across partial reads: never split a
    // frame, carry the leftover bytes to the next read.
    std::size_t offset = 0;
    if (carryLen > 0) {
      const std::size_t need = kFrameBytes - carryLen;
      const std::size_t take = std::min<std::size_t>(need, (std::size_t)n);
      std::memcpy(carry.data() + carryLen, bytes.data(), take);
      carryLen += take;
      offset += take;
      if (carryLen == kFrameBytes) {
        float frame[kChannels];
        std::memcpy(frame, carry.data(), kFrameBytes);
        carryLen = 0;
        while (ring_.freeFrames() < 1 && !stop_)
          std::this_thread::sleep_for(std::chrono::milliseconds(1));
        if (!stop_) ring_.write(frame, 1);
      }
    }
    const std::size_t wholeBytes = ((std::size_t)n - offset) / kFrameBytes * kFrameBytes;
    const std::size_t frameCount = wholeBytes / kFrameBytes;
    if (frameCount > 0 && !stop_) {
      if (frameCount * kChannels > frames.size())
        frames.resize(frameCount * kChannels);
      std::memcpy(frames.data(), bytes.data() + offset, wholeBytes);
      std::uint64_t written = 0;
      while (written < frameCount && !stop_) {
        const std::uint64_t space = ring_.freeFrames();
        if (space == 0) { // ring full: callback is the clock
          std::this_thread::sleep_for(std::chrono::milliseconds(1));
          continue;
        }
        const std::uint64_t chunk =
            std::min<std::uint64_t>(frameCount - written, space);
        ring_.write(frames.data() + written * kChannels, chunk);
        written += chunk;
      }
    }
    const std::size_t leftover = (std::size_t)n - offset - wholeBytes;
    if (leftover > 0) {
      std::memcpy(carry.data(), bytes.data() + offset + wholeBytes, leftover);
      carryLen = leftover;
    }
    if (stop_) break;
  }
  // Verify FFmpeg's exit status; a short/empty stream with non-zero
  // exit is a decode failure, not a clean EOF.
  if (auto code = process_->waitForExit(2000)) {
    exitCode_ = *code;
    if (*code != 0 && !stop_) failed_ = true;
  } else if (!stop_) {
    failed_ = true;
    process_->terminate();
  }
  eof_ = true;
}

} // namespace loma
