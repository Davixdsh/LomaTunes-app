#pragma once
// Structured native-player diagnostics appended to the same startup.log
// the app shell writes (%LOCALAPPDATA%\LomaTunes\logs\startup.log).
// Callers pass only stage/status/size/mime/protocol/timing fields: never
// signed URLs, header values, cookies or tokens.
//
// Bounded by construction: one rotated generation (startup.log.1)
// at 2 MiB, each line sanitized to a single bounded line, and
// Write is noexcept -- a logging failure (full disk, long path,
// allocation) must never crash the player it is diagnosing.
#include <windows.h>
#include "AppIdentity.h"
#include "NativeClipPolicy.h"

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <mutex>
#include <string>

namespace lomatunes::player_log {

inline std::mutex& Mutex() {
  static std::mutex mutex;
  return mutex;
}

// Serializes only the file append. Kept separate from the ring mutex so
// a slow disk never blocks RecentLines() (StatusJson on the JS-facing
// path) or another thread that only needs the ring.
inline std::mutex& FileMutex() {
  static std::mutex mutex;
  return mutex;
}

inline std::wstring LogPath() {
  std::wstring base = lomatunes_identity::DataDir();
  if (base.empty()) return L"";
  CreateDirectoryW(base.c_str(), nullptr);
  std::wstring dir = base + L"\\logs";
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\startup.log";
}

// Bytes appended since the last size check, so rotation does not
// stat the file on every line. Guarded by FileMutex.
inline uint64_t& BytesSinceCheck() {
  static uint64_t bytes = 0;
  return bytes;
}

inline void RotateIfNeeded(std::wstring const& path) {
  // Caller holds FileMutex.
  WIN32_FILE_ATTRIBUTE_DATA data{};
  if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard,
                            &data)) {
    return;
  }
  uint64_t size = (static_cast<uint64_t>(data.nFileSizeHigh) << 32) |
                  data.nFileSizeLow;
  if (!native_clip::ShouldRotateLog(size)) return;
  // One previous generation is kept; replace it atomically-ish.
  // If the move fails (another instance holds the file), keep
  // appending rather than losing the log or crashing.
  MoveFileExW(path.c_str(), (path + L".1").c_str(),
              MOVEFILE_REPLACE_EXISTING);
}

inline int64_t NowMs() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

// Process CPU time (user+kernel) so load logs can separate native decode
// work from waiting on network/extraction.
inline int64_t ProcessCpuMs() {
  FILETIME creation{}, exit{}, kernel{}, user{};
  if (!GetProcessTimes(GetCurrentProcess(), &creation, &exit, &kernel,
                       &user)) {
    return -1;
  }
  auto toMs = [](FILETIME const& ft) {
    ULARGE_INTEGER value{};
    value.LowPart = ft.dwLowDateTime;
    value.HighPart = ft.dwHighDateTime;
    return static_cast<int64_t>(value.QuadPart / 10000);  // 100ns -> ms
  };
  return toMs(kernel) + toMs(user);
}

inline std::deque<std::string>& Recent() {
  static std::deque<std::string> recent;
  return recent;
}

inline void Write(std::string const& line) noexcept {
  try {
    // Timestamped ring buffer: the last native stages ride back to JS
    // in the status JSON (error/video) so Diagnostico e Logs shows
    // video-surface stages, not only startup.log. Callers pass only
    // stage/status/size/code fields -- never URLs, headers, cookies
    // or tokens. Sanitized: one bounded line, no forged lines.
    std::string stamped = native_clip::SanitizeLogLine(
        std::to_string(NowMs()) + " " + line);
    {
      std::lock_guard lock(Mutex());
      auto& recent = Recent();
      recent.push_back(stamped);
      while (recent.size() > 80) recent.pop_front();
    }
    // File append outside the ring mutex: fopen/fprintf/fclose on a
    // busy disk must not stall StatusJson/RecentLines or the media
    // threads. FileMutex only keeps concurrent appends from
    // interleaving partial lines.
    std::wstring path = LogPath();
    if (path.empty()) return;
    std::lock_guard fileLock(FileMutex());
    if (BytesSinceCheck() > 256 * 1024) {
      BytesSinceCheck() = 0;
      RotateIfNeeded(path);
    }
    FILE* file = nullptr;
    if (_wfopen_s(&file, path.c_str(), L"a") != 0 || !file) return;
    int written = std::fprintf(file, "[player] %s\n", stamped.c_str());
    if (written > 0) BytesSinceCheck() += static_cast<uint64_t>(written);
    std::fclose(file);
  } catch (...) {
    // Diagnostics never take the player down.
  }
}

inline std::string RecentLines() {
  std::deque<std::string> snapshot;
  {
    std::lock_guard lock(Mutex());
    snapshot = Recent();
  }
  std::string joined;
  for (auto const& line : snapshot) {
    if (!joined.empty()) joined += " | ";
    joined += line;
  }
  return joined;
}

}  // namespace lomatunes::player_log
