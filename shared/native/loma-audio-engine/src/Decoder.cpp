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
  // if it contains spaces or quotes.
  std::vector<std::string> args = {config.ffmpegPath, "-v", "error",
                                   "-nostdin"};
  const bool http = isHttp(config.input);
  if (http) {
    // Pace HTTP reads at native rate (Davi 0.2.0Testing: audio
    // started, then died ~5-7 s in and the JS ladder reloaded).
    // Unpaced, FFmpeg decoded as fast as the ring drained: it
    // burst-filled the ring, blocked on the stdout pipe and stopped
    // reading the signed googlevideo socket, which then dropped /
    // throttled the connection; the ring drained into a decode
    // error. -readrate 1 (=-re) keeps the socket reading
    // continuously like a player; the 2 s initial burst preserves
    // the fast prebuffer/start and gives a jitter cushion. Local
    // files keep decoding as fast as the ring drains.
    args.insert(args.end(), {"-readrate", "1",
                             "-readrate_initial_burst", "2"});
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
    // Network errors and transient HTTP statuses reconnect too --
    // a long pause fills the ring, blocks the pipe and can idle
    // the socket past the server's timeout, so resuming must be
    // able to re-establish it. 403/410 are NOT reconnected: an
    // expired signature needs a fresh URL from the JS ladder, not
    // retries against the dead one.
    args.insert(args.end(),
                {"-reconnect", "1", "-reconnect_streamed", "1",
                 "-reconnect_on_network_error", "1",
                 "-reconnect_on_http_error", "408,429,500,502,503,504",
                 "-reconnect_delay_max", "5"});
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


std::string sanitizeFfmpegStderr(const std::string& raw) {
  std::string out;
  out.reserve(std::min<std::size_t>(raw.size(), 4096));
  for (std::size_t i = 0; i < raw.size() && out.size() < 4096;) {
    // URL: keep scheme://host only, drop path+query (signed params).
    const std::string head = lower(raw.substr(i, 8));
    const std::size_t schemeEnd = head.rfind("https://", 0) == 0 ? i + 8
                                  : head.rfind("http://", 0) == 0 ? i + 7 : 0;
    if (schemeEnd) {
      std::size_t hostEnd = schemeEnd;
      while (hostEnd < raw.size() && raw[hostEnd] != '/' &&
             raw[hostEnd] != '?' && raw[hostEnd] != ' ' &&
             raw[hostEnd] != '\'' && raw[hostEnd] != '"' &&
             raw[hostEnd] != '\n' && raw[hostEnd] != '\r')
        ++hostEnd;
      out += raw.substr(i, hostEnd - i);
      out += "/<redacted>";
      std::size_t end = hostEnd;
      while (end < raw.size() && raw[end] != ' ' && raw[end] != '\'' &&
             raw[end] != '"' && raw[end] != '\n' && raw[end] != '\r')
        ++end;
      i = end;
      continue;
    }
    const char c = raw[i++];
    out += (c == '\n' || c == '\t') ? ' '
           : (static_cast<unsigned char>(c) >= 0x20 &&
              static_cast<unsigned char>(c) < 0x7f) ? c : '?';
  }
  // Mask credential-ish key=value / key: value fragments.
  const std::string low = lower(out);
  for (const char* key : {"cookie", "authorization", "token=", "sig=",
                          "signature=", "password"}) {
    std::size_t pos = 0;
    while ((pos = low.find(key, pos)) != std::string::npos) {
      std::size_t end = pos + std::string(key).size();
      while (end < out.size() &&
             (out[end] == ' ' || out[end] == ':' || out[end] == '='))
        ++end;
      while (end < out.size() && out[end] != ' ' && out[end] != ';')
        out[end++] = '*';
      pos = end;
    }
  }
  return out;
}

std::string classifyFfmpegStage(const std::string& text, int exitCode,
                                bool remoteInput) {
  const std::string v = lower(text);
  auto has = [&](const char* needle) {
    return v.find(needle) != std::string::npos;
  };
  // AVERROR_PROTOCOL_NOT_FOUND = -1330794744 (FFERRTAG 'PROTO').
  // Which side is missing decides recovery: the PCM output '-'
  // opens through the pipe protocol, the input through
  // file/http(s). A missing output pipe is a broken payload --
  // renewing the signed URL or retrying can never fix it -- while
  // FFmpeg names the side in its own words ("Error opening
  // output -: Protocol not found" vs "Error opening input:
  // Protocol not found"), so classify from that, not from the
  // input kind alone.
  if (exitCode == -1330794744 || has("protocol not found") ||
      has("unknown protocol")) {
    if (has("error opening output") || has("[pipe @"))
      return "output-pipe-init";
    if (has("error opening input") || has("[https @") ||
        has("[http @"))
      return "input-protocol-init";
    // Bare message with no side named: a remote input implicates
    // https, a local file leaves the pipe output as the only
    // protocol that can be missing.
    return remoteInput ? "input-protocol-init" : "output-pipe-init";
  }
  // Same broken-payload family on the output side: '-f f32le'
  // with no pcm_f32le muxer in the binary, or no pcm_f32le
  // encoder to feed it ("Unknown encoder 'pcm_f32le'" / "Error
  // selecting an encoder" / "Encoder not found"). Also
  // unfixable by a fresh URL. (Not output-pipe-init: the pipe
  // may be fine.)
  if (has("requested output format") ||
      has("error initializing the muxer") ||
      has("unknown encoder") ||
      has("error selecting an encoder") ||
      has("encoder not found"))
    return "output-format-init";
  // The auto-inserted resample/format filters (aresample,
  // aformat) are output-side payload too: a binary without them
  // fails every decode the same way ("No such filter: ..." /
  // "Filter not found"), whatever URL it is handed.
  if (has("no such filter") || has("filter not found") ||
      has("error initializing complex filters"))
    return "output-filter-init";
  // Android launcher fail-closed: https without a readable CA
  // bundle is a local payload problem, not a stream problem;
  // renewing the signed URL cannot create the trust store.
  if (has("ca-bundle") || has("ca bundle"))
    return "ca-bundle";
  if (has("tls") || has("ssl") || has("certificate") ||
      has("handshake"))
    return "tls-handshake";
  if (has("http error") || has("server returned") ||
      has("connection refused") || has("connection reset") ||
      has("timed out") || has("name or service not known") ||
      has("could not resolve"))
    return "http-open";
  if (has("invalid data found") || has("moov atom not found") ||
      has("error opening input") || has("no such file"))
    return remoteInput ? "http-open" : "container-probe";
  if (has("matches no streams") || has("stream map") ||
      has("does not contain any stream"))
    return "stream-selection";
  if (has("decoder") && (has("not found") || has("error")))
    return "decoder-init";
  return "pcm-decode";
}

bool Decoder::start(const DecoderConfig& config) {
  remoteInput_ = isHttp(config.input);
  pcmTap_ = config.pcmTap;
  {
    std::lock_guard<std::mutex> lock(stderrMutex_);
    stderrTail_.clear();
    failureStage_ = "pcm-decode";
  }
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
        if (pcmTap_ && !stop_) {
          try { pcmTap_(frame, 1); } catch (...) {}
        }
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
      if (pcmTap_ && !stop_) {
        try { pcmTap_(frames.data(), frameCount); } catch (...) {}
      }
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
  {
    // stderr reader thread ends when the child exits; give it a
    // brief moment via stop() join in Deck, but snapshot now so
    // the failure event carries FFmpeg's own words.
    const std::string clean = sanitizeFfmpegStderr(process_->stderrTail());
    std::lock_guard<std::mutex> lock(stderrMutex_);
    stderrTail_ = clean;
    failureStage_ =
        classifyFfmpegStage(clean, exitCode_.load(), remoteInput_);
  }
  eof_ = true;
}

} // namespace loma
