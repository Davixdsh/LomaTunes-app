#pragma once
// App identity: the SAME binary ships as LomaTunes.exe (main) and
// LomaTunesTesting.exe (LomaTunes Testing, experimental builds).
// Identity derives from the executable name so the Testing app is
// fully isolated: own %LOCALAPPDATA% data folder, window title and
// AppUserModelID, never touching the main app's data. Testing
// versions always end in "Testing" (e.g. 0.1.0Testing).
#include <string>
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

namespace lomatunes_identity {
inline bool IsTesting() {
  wchar_t path[MAX_PATH]{};
  if (!GetModuleFileNameW(nullptr, path, MAX_PATH)) return false;
  std::wstring name(path);
  return name.find(L"Testing") != std::wstring::npos;
}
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
}  // namespace lomatunes_identity
