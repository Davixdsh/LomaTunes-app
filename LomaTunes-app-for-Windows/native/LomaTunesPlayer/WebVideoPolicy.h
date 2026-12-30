#pragma once
// Pure policy decisions for the WebView2 videoclip surface and the
// main window (no WinRT/Windows types, so the Node test suite can
// compile and exercise them directly, like HttpRangeProbe.h and
// WebVideoStatusLatch.h).
//
// Everything here exists because the mechanism it replaces was
// implicit in the engine/window code and failed silently: commands
// dropped before page-ready, a one-shot reveal, no per-stage
// watchdog, a 4 MiB first proxy slice, unvalidated redirect/media
// bodies, locale-dependent JSON numbers, and an F11 dedupe that
// could not tell a duplicate report of one press from a fast
// second press. The decisions are pure; the WinRT code only
// executes them.
#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace lomatunes::web_video {

// --- resizeMode ---------------------------------------------------
// The Fabric prop is a free string (codegen); only the three
// expo-av modes are meaningful. Anything else is contain, never
// forwarded verbatim into the page.
inline std::string NormalizeResizeMode(std::string const& mode) {
  if (mode == "cover" || mode == "stretch") return mode;
  return "contain";
}

// --- numeric sanitization / JSON ---------------------------------
inline double FiniteClamp(double value, double low, double high,
                          double fallback) {
  if (!std::isfinite(value)) return fallback;
  return std::clamp(value, low, high);
}

// Generation stamped on a page/JS message, as a double. Casting
// a negative, NaN or huge double straight to uint64_t is UB; the
// clamp bounds it to exactly-representable integers first.
inline uint64_t ClampGeneration(double value) {
  return static_cast<uint64_t>(
      FiniteClamp(value, 0, 9007199254740991.0, 0));
}

// Locale-independent JSON number. std::to_string(double) follows
// the C locale decimal point; under a comma-decimal locale the
// hand-built load JSON was invalid and the command never reached
// the page (the load parked to timeout). std::to_chars is always
// '.'-decimal. Non-finite input becomes the fallback, never the
// invalid JSON tokens NaN/Infinity.
inline std::string FormatJsonNumber(double value, double fallback) {
  if (!std::isfinite(value)) value = fallback;
  if (!std::isfinite(value)) value = 0;
  char buffer[64];
  auto result = std::to_chars(buffer, buffer + sizeof(buffer), value);
  if (result.ec != std::errc()) return "0";
  return std::string(buffer, result.ptr);
}

// JSON string escaping that also repairs invalid UTF-8: a title
// with a truncated multi-byte sequence made PostWebMessageAsJson
// throw, and the load command was lost without a trace. Invalid
// bytes become U+FFFD; valid sequences pass through unchanged.
inline std::string JsonEscapeUtf8(std::string const& value) {
  std::string out;
  out.reserve(value.size() + 8);
  auto hex4 = [&out](unsigned code) {
    static const char* digits = "0123456789abcdef";
    out += "\\u";
    out += digits[(code >> 12) & 15];
    out += digits[(code >> 8) & 15];
    out += digits[(code >> 4) & 15];
    out += digits[code & 15];
  };
  for (size_t i = 0; i < value.size();) {
    unsigned char c = static_cast<unsigned char>(value[i]);
    switch (c) {
      case '"': out += "\\\""; ++i; continue;
      case '\\': out += "\\\\"; ++i; continue;
      case '\n': out += "\\n"; ++i; continue;
      case '\r': out += "\\r"; ++i; continue;
      case '\t': out += "\\t"; ++i; continue;
      case '\b': out += "\\b"; ++i; continue;
      case '\f': out += "\\f"; ++i; continue;
      default: break;
    }
    if (c < 0x20) {
      hex4(c);
      ++i;
      continue;
    }
    if (c < 0x80) {
      out += static_cast<char>(c);
      ++i;
      continue;
    }
    size_t length = (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3
                    : (c & 0xF8) == 0xF0 ? 4 : 0;
    bool valid = length != 0 && i + length <= value.size();
    uint32_t codePoint = length == 2 ? (c & 0x1F)
                         : length == 3 ? (c & 0x0F)
                         : length == 4 ? (c & 0x07) : 0;
    if (valid) {
      for (size_t k = 1; k < length; ++k) {
        unsigned char const next =
            static_cast<unsigned char>(value[i + k]);
        if ((next & 0xC0) != 0x80) {
          valid = false;
          break;
        }
        codePoint = (codePoint << 6) | (next & 0x3F);
      }
    }
    // Reject every invalid sequence, not only bad lead bytes:
    // overlong forms (E0 80.., F0 80..), UTF-8-encoded
    // surrogates (ED A0..) and code points past U+10FFFF
    // (F4 90..) used to pass through verbatim and make
    // PostWebMessageAsJson throw on the whole command.
    if (valid) {
      uint32_t const minimum = length == 2 ? 0x80
                               : length == 3 ? 0x800 : 0x10000;
      valid = codePoint >= minimum && codePoint <= 0x10FFFF &&
              !(codePoint >= 0xD800 && codePoint <= 0xDFFF);
    }
    if (!valid) {
      hex4(0xFFFD);
      ++i;
      continue;
    }
    out.append(value, i, length);
    i += length;
  }
  return out;
}

// --- first-frame validation ---------------------------------------
// A presented frame with no video dimensions is a black/grey
// surface, not a clip: it must never latch firstFrameReady or
// reveal. readyState >= 2 is current data for the position.
inline bool FirstFrameValid(int64_t width, int64_t height,
                            int readyState) {
  return width > 0 && height > 0 && readyState >= 2;
}

// --- command queue -------------------------------------------------
// Commands issued while the core/page is not ready (pause/seek/
// volume during the flip) used to be dropped, diverging native
// state from the page. Policy per command type:
// - play/pause/stop: transport intent, latest wins, but a stop
//   also drops a queued seek (position resets);
// - seek/volume/muted/rate/resizeMode/cursor: latest value wins;
// - unload: terminal for its generation, clears everything
//   queued for older generations and is itself queued when the
//   page is not ready (a lost unload was ghost audio);
// - load: handled by the engine's pending-load slot, never here;
//   a queued command for an older generation than the newest
//   load/unload is stale and dropped at drain time.
enum class CommandKind {
  kPlay,
  kPause,
  kStop,
  kSeek,
  kVolume,
  kMuted,
  kRate,
  kResizeMode,
  kCursor,
  kUnload,
  // The load command itself: PostCommand must never flush
  // queued transport ahead of it (a pause queued during the
  // flip belongs after the load it was issued for).
  kLoad,
  kOther,
};

struct QueuedCommand {
  CommandKind kind = CommandKind::kOther;
  uint64_t generation = 0;
  std::string json;
};

inline bool IsTransport(CommandKind kind) {
  return kind == CommandKind::kPlay || kind == CommandKind::kPause ||
         kind == CommandKind::kStop;
}
inline bool IsCoalescible(CommandKind kind) {
  return IsTransport(kind) || kind == CommandKind::kSeek ||
         kind == CommandKind::kVolume || kind == CommandKind::kMuted ||
         kind == CommandKind::kRate ||
         kind == CommandKind::kResizeMode ||
         kind == CommandKind::kCursor;
}

struct CommandQueue {
  std::vector<QueuedCommand> entries;
  static constexpr size_t kMaxEntries = 32;

  void Push(QueuedCommand command) {
    if (command.kind == CommandKind::kUnload) {
      entries.erase(
          std::remove_if(entries.begin(), entries.end(),
                         [&](QueuedCommand const& entry) {
                           return entry.generation <= command.generation;
                         }),
          entries.end());
    } else if (IsCoalescible(command.kind)) {
      entries.erase(
          std::remove_if(entries.begin(), entries.end(),
                         [&](QueuedCommand const& entry) {
                           if (entry.generation != command.generation) {
                             return false;
                           }
                           if (IsTransport(command.kind)) {
                             return IsTransport(entry.kind) ||
                                    (command.kind == CommandKind::kStop &&
                                     entry.kind == CommandKind::kSeek);
                           }
                           return entry.kind == command.kind;
                         }),
          entries.end());
    }
    entries.push_back(std::move(command));
    // Bounded: a command flood before page-ready must not grow
    // without limit. Oldest non-terminal entries go first; an
    // unload is never evicted by newer chatter.
    while (entries.size() > kMaxEntries) {
      auto victim = std::find_if(
          entries.begin(), entries.end(), [](QueuedCommand const& entry) {
            return entry.kind != CommandKind::kUnload;
          });
      if (victim == entries.end()) break;
      entries.erase(victim);
    }
  }

  // Drop everything for generations older than `generation`
  // (a newer load superseded them); returns what remains.
  std::vector<QueuedCommand> DrainForGeneration(uint64_t generation) {
    std::vector<QueuedCommand> out;
    for (auto& entry : entries) {
      if (entry.generation >= generation ||
          entry.kind == CommandKind::kUnload) {
        out.push_back(std::move(entry));
      }
    }
    entries.clear();
    return out;
  }

  void Clear() { entries.clear(); }
  bool Empty() const { return entries.empty(); }
};

// --- per-stage watchdog --------------------------------------------
// The load wait (10s page + 20s media) and the JS guard bound the
// flip, but nothing bounded the stages inside a settled/playing
// clip: an initial seek whose seeked never fired, a loaded clip
// with no first frame, or a decoder stall with playing=true all
// parked forever. One evaluation over stage timestamps; the
// engine's 1s timer executes the verdict. All times are steady
// milliseconds; 0 means "stage not entered".
struct WatchdogInput {
  bool active = false;
  bool pageReady = false;
  bool loaded = false;
  bool firstFrameReady = false;
  bool playingIntent = false;  // shouldPlay / optimistic playing
  bool buffering = false;
  bool ended = false;
  int64_t nowMs = 0;
  int64_t attachMs = 0;       // core attached / navigation issued
  int64_t loadPostedMs = 0;   // load command delivered to the page
  // Initial seek actually issued (at loadedmetadata), not
  // settled. Never the load-post time: slow buffering before
  // metadata is the media budget's to judge, not the seek's.
  int64_t seekStartedMs = 0;
  int64_t loadedMs = 0;       // canplay settle
  int64_t lastProgressMs = 0; // position last advanced while playing
  bool handshakeRetryUsed = false;
};

enum class WatchdogAction {
  kNone,
  kRetryHandshake,   // navigate the local page once more
  kFailHandshake,
  kFailSeekTimeout,
  kFailFirstFrameTimeout,
  kFailStalled,
};

inline WatchdogAction EvaluateWatchdog(WatchdogInput const& in) {
  constexpr int64_t kHandshakeMs = 10000;
  constexpr int64_t kSeekMs = 8000;
  constexpr int64_t kFirstFrameMs = 12000;
  constexpr int64_t kStallMs = 15000;
  if (!in.pageReady && in.attachMs > 0 &&
      in.nowMs - in.attachMs > kHandshakeMs) {
    return in.handshakeRetryUsed ? WatchdogAction::kFailHandshake
                                  : WatchdogAction::kRetryHandshake;
  }
  if (!in.active || in.ended) return WatchdogAction::kNone;
  if (in.seekStartedMs > 0 && !in.loaded &&
      in.nowMs - in.seekStartedMs > kSeekMs) {
    return WatchdogAction::kFailSeekTimeout;
  }
  if (in.loaded && !in.firstFrameReady && in.loadedMs > 0 &&
      in.nowMs - in.loadedMs > kFirstFrameMs) {
    return WatchdogAction::kFailFirstFrameTimeout;
  }
  // Stall: playing intent, buffering, and the position has not
  // advanced. A paused clip is never stalled; a playing clip
  // whose position advances is never stalled either, however
  // long the buffering flag flickers.
  if (in.loaded && in.playingIntent && in.buffering &&
      in.lastProgressMs > 0 &&
      in.nowMs - in.lastProgressMs > kStallMs) {
    return WatchdogAction::kFailStalled;
  }
  return WatchdogAction::kNone;
}

// --- process-failure recovery budget -------------------------------
// One recovery navigation per renderer death, never two
// concurrent, and a bounded number per window so a crash loop
// settles as an error (audio) instead of navigating forever.
inline bool RecoveryAllowed(int recoveriesInWindow, bool inProgress) {
  return !inProgress && recoveriesInWindow < 3;
}

// --- proxy media validation ----------------------------------------
// First slice smaller: the first byte reached Chromium only
// after a whole 4 MiB slice downloaded, delaying the first
// frame on a slow CDN and sometimes blowing the media phase.
// The opening slice (range start 0, where the moov/first frame
// lives) is capped at 1 MiB; continuation slices keep 4 MiB.
inline uint64_t ProxySliceCap(uint64_t rangeStart, bool suffix) {
  constexpr uint64_t kFirstSlice = 1ull * 1024ull * 1024ull;
  constexpr uint64_t kSlice = 4ull * 1024ull * 1024ull;
  return (!suffix && rangeStart == 0) ? kFirstSlice : kSlice;
}

// A 200/206 body is media only when its declared type is the
// media type of the side being proxied or a generic binary type.
// An HTML/JSON error page forwarded as media made the element
// fail opaquely. The check is per side (Davi's 0.4.85Testing log,
// 2026-12-29): googlevideo serves the DASH audio side as
// audio/mp4, which the old video-only allowlist rejected, and
// the proxy converted every audio segment to 502 while the
// extraction itself had succeeded. The video side stays
// video/mp4-only and the audio side audio/mp4 (AAC) only --
// webm/opus/vp9 error or alternate-codec bodies stay rejected.
inline std::string NormalizedContentType(std::string const& contentType) {
  std::string lower;
  for (char c : contentType) {
    if (c == ';') break;
    if (c != ' ' && c != '\t') {
      lower += (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a')
                                      : c;
    }
  }
  return lower;
}

inline bool AcceptableMediaContentType(std::string const& contentType,
                                       std::string const& kind) {
  std::string const lower = NormalizedContentType(contentType);
  if (lower.empty() || lower == "application/octet-stream" ||
      lower == "binary/octet-stream" || lower == "text/plain") {
    return true;
  }
  if (kind == "dash-audio") {
    return lower == "audio/mp4" || lower == "audio/aac" ||
           lower == "audio/x-m4a";
  }
  // dash-video and the muxed progressive MP4: H.264 in MP4 only.
  return lower == "video/mp4";
}

inline bool AcceptableMediaContentType(std::string const& contentType) {
  return AcceptableMediaContentType(contentType, "mp4");
}

// MP4 body sniff for slices that start at offset 0: bytes 4..8
// are the ftyp box type. Anything else (HTML error page, JSON)
// is not the clip, whatever the headers claimed.
inline bool LooksLikeMp4Start(const uint8_t* data, size_t size) {
  return data != nullptr && size >= 12 && data[4] == 'f' &&
         data[5] == 't' && data[6] == 'y' && data[7] == 'p';
}

// --- WebView2 runtime version --------------------------------------
inline bool ParseVersionQuad(std::string const& text, int out[4]) {
  out[0] = out[1] = out[2] = out[3] = 0;
  size_t begin = 0;
  for (int part = 0; part < 4; ++part) {
    if (begin > text.size()) return part > 0;
    size_t dot = text.find('.', begin);
    std::string piece = text.substr(
        begin, dot == std::string::npos ? std::string::npos : dot - begin);
    if (piece.empty()) return false;
    int value = 0;
    for (char c : piece) {
      if (c < '0' || c > '9') return false;
      value = value * 10 + (c - '0');
      if (value > 100000) return false;
    }
    out[part] = value;
    if (dot == std::string::npos) return true;
    begin = dot + 1;
  }
  return true;
}

inline bool VersionAtLeast(std::string const& version, int major,
                           int minor) {
  int quad[4];
  if (!ParseVersionQuad(version, quad)) return false;
  return quad[0] > major || (quad[0] == major && quad[1] >= minor);
}

// --- log rotation ----------------------------------------------------
inline bool ShouldRotateLog(uint64_t sizeBytes) {
  constexpr uint64_t kMaxLogBytes = 2ull * 1024ull * 1024ull;
  return sizeBytes >= kMaxLogBytes;
}

// One log line, bounded and single-line: embedded CR/LF (a page
// error name, a path) must not forge extra log lines.
inline std::string SanitizeLogLine(std::string line) {
  constexpr size_t kMaxLine = 2048;
  for (auto& c : line) {
    if (c == '\r' || c == '\n') c = ' ';
  }
  if (line.size() > kMaxLine) line.resize(kMaxLine);
  return line;
}

// --- fullscreen key dedupe -------------------------------------------
// The same physical press is reported by up to three own-window
// paths (thread hook, subclass, WebView2 page). Dedupe only a
// report from a DIFFERENT source than the last accepted press of
// the same key inside the window: a repeat from the same source
// is a real second press, however fast, and must toggle again.
struct FullscreenKeyDedupe {
  bool valid = false;
  bool released = false;
  bool escape = false;
  int source = -1;
  int64_t tickMs = 0;
  static constexpr int64_t kWindowMs = 150;

  // True when this report is a new press to queue.
  bool Accept(bool isEscape, int reportSource, int64_t nowMs) {
    if (valid && escape == isEscape && source != reportSource &&
        nowMs - tickMs >= 0 && nowMs - tickMs < kWindowMs) {
      // A different-source report inside the window is a
      // duplicate of the accepted press -- including after
      // Release turned the mark into a tombstone (below): a
      // late duplicate keydown can arrive after the key-up,
      // and accepting it toggled twice for one tap. Only a
      // same-source report is a fast second tap.
      return false;
    }
    valid = true;
    released = false;
    escape = isEscape;
    source = reportSource;
    tickMs = nowMs;
    return true;
  }
  void Invalidate() {
    valid = false;
    released = false;
  }
  // The key came back up. The mark becomes a tombstone instead
  // of clearing: it keeps the accepted press's key, source and
  // tick until the window expires, so a same-source fast second
  // tap queues at once while a late duplicate report of the
  // first press from another source, arriving after the key-up
  // but inside the window, is still deduped. (Clearing here let
  // that duplicate toggle a second time; the price is a legit
  // second tap reported by a different source inside 150 ms of
  // the first, which reads as that duplicate and is dropped.)
  void Release(bool isEscape) {
    if (valid && escape == isEscape) released = true;
  }
};

}  // namespace lomatunes::web_video
