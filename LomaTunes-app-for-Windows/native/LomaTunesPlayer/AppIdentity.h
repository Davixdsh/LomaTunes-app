#pragma once
// App identity: the SAME binary ships as LomaTunes.exe (main) and
// LomaTunesTesting.exe (LomaTunes Testing, experimental builds).
// Identity is the EXACT executable basename, case-insensitive,
// never a substring of the install path: a main install under a
// folder containing "Testing" stays main (own %LOCALAPPDATA% data
// folder, window title and AppUserModelID), and a Testing install
// in any folder stays Testing. Testing versions always end in
// "Testing"; the displayed version comes from the installed
// native-fingerprint.json, never a hardcoded literal.
#include <cwchar>
#include <cwctype>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

namespace lomatunes_identity {

// Full module path with no MAX_PATH truncation: a long install
// path used to truncate silently and misclassify the identity
// (and break every path built from it).
inline std::wstring ModulePath() {
  std::vector<wchar_t> buffer(512);
  for (;;) {
    DWORD length = GetModuleFileNameW(
        nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    if (length == 0) return {};
    if (length < buffer.size() - 1) {
      return std::wstring(buffer.data(), length);
    }
    if (buffer.size() >= 32768) return {};
    buffer.resize(buffer.size() * 2);
  }
}

inline std::wstring ExecutableBasename() {
  std::wstring path = ModulePath();
  auto slash = path.find_last_of(L"\\/");
  return slash == std::wstring::npos ? path : path.substr(slash + 1);
}

inline bool EqualsIgnoreCase(std::wstring const& a, const wchar_t* b) {
  return CompareStringOrdinal(a.c_str(), -1, b, -1, TRUE) == CSTR_EQUAL;
}

inline bool IsTesting() {
  return EqualsIgnoreCase(ExecutableBasename(), L"LomaTunesTesting.exe");
}
inline std::wstring ExecutableFileName() { return ExecutableBasename(); }
inline std::wstring DataFolderName() {
  return IsTesting() ? L"LomaTunes Testing" : L"LomaTunes";
}
inline std::wstring DisplayTitle() {
  return IsTesting() ? L"LomaTunes Testing" : L"LomaTunes";
}
inline const wchar_t* AppUserModelId() {
  return IsTesting() ? L"ThisIsLoma.LomaTunesTesting"
                     : L"ThisIsLoma.LomaTunes";
}
// Installed Testing version from native-fingerprint.json next to
// the exe (written by the installer workflow from hotupdate.json).
// Empty when absent/unparseable: callers must not invent a version.
inline std::wstring InstalledVersionDisplay() {
  std::wstring full = ModulePath();
  if (full.empty()) return {};
  size_t slash = full.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return {};
  std::wstring file = full.substr(0, slash + 1) + L"native-fingerprint.json";
  std::ifstream in(file, std::ios::binary);
  if (!in) return {};
  std::ostringstream buffer;
  buffer << in.rdbuf();
  std::string text = buffer.str();
  const std::string needle = "\"versionDisplay\"";
  size_t pos = text.find(needle);
  if (pos == std::string::npos) return {};
  pos = text.find('"', text.find(':', pos + needle.size()));
  if (pos == std::string::npos) return {};
  size_t end = text.find('"', pos + 1);
  if (end == std::string::npos) return {};
  std::string value = text.substr(pos + 1, end - pos - 1);
  // Shape check: digits.digits.digitsTesting, nothing else.
  const std::string suffix = "Testing";
  if (value.size() <= suffix.size() ||
      value.compare(value.size() - suffix.size(), suffix.size(), suffix) != 0) {
    return {};
  }
  int dots = 0;
  for (size_t i = 0; i + suffix.size() < value.size(); ++i) {
    char c = value[i];
    if (c == '.') { ++dots; continue; }
    if (c < '0' || c > '9') return {};
  }
  if (dots != 2) return {};
  return std::wstring(value.begin(), value.end());
}

// %LOCALAPPDATA% with dynamic sizing (the MAX_PATH buffers at
// every call site truncated long user-profile paths, and the
// failure then surfaced as one generic WebView2 error). Empty
// only when the variable is genuinely absent.
inline std::wstring LocalAppDataDir() {
  DWORD needed = GetEnvironmentVariableW(L"LOCALAPPDATA", nullptr, 0);
  if (needed == 0) return {};
  std::vector<wchar_t> buffer(needed + 1);
  DWORD length = GetEnvironmentVariableW(
      L"LOCALAPPDATA", buffer.data(), static_cast<DWORD>(buffer.size()));
  if (length == 0 || length >= buffer.size()) return {};
  return std::wstring(buffer.data(), length);
}

// Per-identity data root: %LOCALAPPDATA%\<DataFolderName>.
inline std::wstring DataDir() {
  std::wstring local = LocalAppDataDir();
  if (local.empty()) return {};
  return local + L"\\" + DataFolderName();
}
}  // namespace lomatunes_identity
