#pragma once
// Pure probe-size resolution for HttpRangeStream (no WinRT types, so the
// Node test suite can compile and exercise it directly).
//
// The probe requests `Range: bytes=0-0`. On a 206 response Content-Length
// is the size of the returned slice (1 byte), NOT the media size; the
// total lives in Content-Range: `bytes 0-0/<total>`. Treating the slice
// as the total made Media Foundation see a 1-byte stream, which never
// opened (cover art only, player spinning). On 200, Content-Length is
// the total. Unknown (`*` or absent) and invalid headers are explicit.
#include <cstdint>
#include <optional>
#include <string>

namespace lomatunes::http_range {

struct ProbeSize {
  uint64_t total = 0;
  bool known = false;  // total is meaningful
  bool valid = false;  // headers were well-formed
};

inline bool ParseUint64(std::wstring const& text, uint64_t& out) {
  if (text.empty()) return false;
  uint64_t value = 0;
  for (wchar_t c : text) {
    if (c < L'0' || c > L'9') return false;
    uint64_t digit = static_cast<uint64_t>(c - L'0');
    if (value > (UINT64_MAX - digit) / 10) return false;
    value = value * 10 + digit;
  }
  out = value;
  return true;
}

inline std::wstring Trim(std::wstring const& text) {
  size_t begin = text.find_first_not_of(L" \t");
  if (begin == std::wstring::npos) return L"";
  size_t end = text.find_last_not_of(L" \t");
  return text.substr(begin, end - begin + 1);
}

// Parses `bytes <start>-<end>/<total|*>`. Returns false when malformed.
// On success, `unknown` is true for `*`; otherwise total is set and must
// exceed `end` (a total that does not cover the slice is invalid).
inline bool ParseContentRangeFull(std::wstring const& raw, uint64_t& start,
                                  uint64_t& end, uint64_t& total,
                                  bool& unknown) {
  unknown = false;
  start = 0;
  end = 0;
  total = 0;
  std::wstring value = Trim(raw);
  if (value.rfind(L"bytes ", 0) != 0) return false;
  value = Trim(value.substr(6));
  auto dash = value.find(L'-');
  auto slash = value.rfind(L'/');
  if (dash == std::wstring::npos || slash == std::wstring::npos ||
      slash <= dash) {
    return false;
  }
  if (!ParseUint64(Trim(value.substr(0, dash)), start) ||
      !ParseUint64(Trim(value.substr(dash + 1, slash - dash - 1)), end) ||
      end < start) {
    return false;
  }
  std::wstring totalText = Trim(value.substr(slash + 1));
  if (totalText == L"*") {
    unknown = true;
    return true;
  }
  if (!ParseUint64(totalText, total) || total == 0 || total <= end) {
    return false;
  }
  return true;
}

inline bool ParseContentRange(std::wstring const& raw, uint64_t& total,
                              bool& unknown) {
  uint64_t start = 0, end = 0;
  return ParseContentRangeFull(raw, start, end, total, unknown);
}

inline ProbeSize ResolveProbeSize(
    int status, std::optional<uint64_t> contentLength,
    std::optional<std::wstring> contentRange) {
  if (status == 206) {
    // Partial content: only Content-Range carries the total. A missing
    // or malformed header is invalid, never "size = slice length".
    if (!contentRange.has_value()) return {0, false, false};
    uint64_t total = 0;
    bool unknown = false;
    if (!ParseContentRange(*contentRange, total, unknown)) {
      return {0, false, false};
    }
    if (unknown) return {0, false, true};
    return {total, true, true};
  }
  if (status == 200) {
    if (contentLength.has_value() && *contentLength > 0) {
      return {*contentLength, true, true};
    }
    return {0, false, true};  // chunked/unknown length: explicit unknown
  }
  return {0, false, false};
}

}  // namespace lomatunes::http_range
