#pragma once
// CommandLineToArgvW quoting, platform-independent so it is unit
// tested on Linux even though ProcessWindows.cpp only builds on MSVC.
#include <string>
namespace loma {
inline std::wstring quoteWindowsArg(const std::wstring& arg) {
  if (!arg.empty() && arg.find_first_of(L" \t\"") == std::wstring::npos)
    return arg;
  std::wstring out = L"\"";
  std::size_t backslashes = 0;
  for (wchar_t c : arg) {
    if (c == L'\\') { ++backslashes; continue; }
    if (c == L'"') out.append(backslashes * 2 + 1, L'\\');
    else out.append(backslashes, L'\\');
    backslashes = 0;
    out += c;
  }
  out.append(backslashes * 2, L'\\');
  out += L'"';
  return out;
}
} // namespace loma
