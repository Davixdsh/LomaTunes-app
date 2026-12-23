#pragma once
// Structured native-player diagnostics appended to the same startup.log
// the app shell writes (%LOCALAPPDATA%\LomaTunes\logs\startup.log).
// Callers pass only stage/status/size/mime/protocol/timing fields: never
// signed URLs, header values, cookies or tokens.
#include <windows.h>
#include "AppIdentity.h"

#include <chrono>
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
  wchar_t local[MAX_PATH] = {};
  DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", local, MAX_PATH);
  if (length == 0 || length >= MAX_PATH) return L"";
  std::wstring dir = std::wstring(local) + L"\\" + lomatunes_identity::DataFolderName() + L"\\logs";
  CreateDirectoryW((std::wstring(local) + L"\\" + lomatunes_identity::DataFolderName()).c_str(), nullptr);
  CreateDirectoryW(dir.c_str(), nullptr);
  return dir + L"\\startup.log";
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

inline void Write(std::string const& line) {
  // Timestamped ring buffer: the last native stages ride back to JS
  // in the status JSON (error/video) so Diagnóstico e Logs shows
  // video-surface/adaptive/mediaFailed stages, not only startup.log
  // (Davi's 0.4.5 log had no video-surface lines at all). Callers
  // pass only stage/status/size/code fields -- never URLs, headers,
  // cookies or tokens.
  std::string stamped = std::to_string(NowMs()) + " " + line;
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
  FILE* file = nullptr;
  if (_wfopen_s(&file, path.c_str(), L"a") != 0 || !file) return;
  std::fprintf(file, "[player] %s\n", stamped.c_str());
  std::fclose(file);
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
