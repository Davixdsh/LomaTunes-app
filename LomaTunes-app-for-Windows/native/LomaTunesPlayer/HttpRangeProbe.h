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

// --- Range request parsing for the WebView2 MP4 proxy -------------
// The clip page's <video> element issues single-range GETs against
// the signed googlevideo MP4. The proxy caps every upstream request
// to one bounded chunk (never the whole file), so the request range
// is parsed and re-issued explicitly instead of forwarded verbatim.
struct RangeRequest {
  bool present = false;  // a usable single byte-range was supplied
  bool valid = true;     // false: syntactically invalid -> 416
  bool suffix = false;   // bytes=-N (last N bytes)
  uint64_t start = 0;
  uint64_t end = 0;      // inclusive, only when hasEnd
  bool hasEnd = false;
  uint64_t suffixLength = 0;
};

inline RangeRequest ParseRangeHeader(std::wstring const& raw) {
  RangeRequest result;
  std::wstring value = Trim(raw);
  if (value.empty()) return result;
  // Unknown range units and multi-range requests are ignored per
  // RFC 9110 (the proxy then serves its first chunk as a 206);
  // Chromium's media stack only ever sends one byte-range.
  if (value.size() < 6) return result;
  std::wstring unit = value.substr(0, 6);
  for (auto& c : unit) {
    if (c >= L'A' && c <= L'Z') c = static_cast<wchar_t>(c - L'A' + L'a');
  }
  if (unit != L"bytes=") return result;
  std::wstring spec = Trim(value.substr(6));
  if (spec.find(L',') != std::wstring::npos) return result;
  result.present = true;
  auto dash = spec.find(L'-');
  if (dash == std::wstring::npos ||
      spec.find(L'-', dash + 1) != std::wstring::npos) {
    result.valid = false;
    return result;
  }
  std::wstring first = Trim(spec.substr(0, dash));
  std::wstring last = Trim(spec.substr(dash + 1));
  if (first.empty() && last.empty()) {
    result.valid = false;
    return result;
  }
  if (first.empty()) {
    result.suffix = true;
    if (!ParseUint64(last, result.suffixLength) ||
        result.suffixLength == 0) {
      result.valid = false;
    }
    return result;
  }
  if (!ParseUint64(first, result.start)) {
    result.valid = false;
    return result;
  }
  if (!last.empty()) {
    result.hasEnd = true;
    if (!ParseUint64(last, result.end) || result.end < result.start) {
      result.valid = false;
    }
  }
  return result;
}

// The bounded slice actually requested upstream: at most `cap`
// bytes, whatever the page asked for. A suffix longer than the cap
// becomes the last `cap` bytes (its Content-Range still tells the
// element exactly which bytes arrived).
struct CappedRange {
  bool suffix = false;
  uint64_t start = 0;
  uint64_t end = 0;  // inclusive; unused for suffix
  uint64_t suffixLength = 0;
};

inline CappedRange CapRangeRequest(RangeRequest const& request,
                                   uint64_t cap) {
  CappedRange capped;
  if (cap == 0) cap = 1;
  if (request.present && request.suffix) {
    capped.suffix = true;
    capped.suffixLength =
        request.suffixLength < cap ? request.suffixLength : cap;
    return capped;
  }
  capped.start = request.present ? request.start : 0;
  uint64_t capEnd = capped.start > UINT64_MAX - (cap - 1)
                        ? UINT64_MAX
                        : capped.start + cap - 1;
  capped.end = capEnd;
  if (request.present && request.hasEnd && request.end < capEnd) {
    capped.end = request.end;
  }
  return capped;
}

// Exact slice for serving a local file of known size: the same
// bounded-chunk discipline as the remote proxy, but with the total
// known up front, so 200 vs 206 and unsatisfiable ranges are exact
// instead of synthesized. `status` is the HTTP status to answer;
// start/end are inclusive and only meaningful for 200/206.
struct LocalRange {
  int status = 200;
  uint64_t start = 0;
  uint64_t end = 0;  // inclusive
};

inline LocalRange ResolveLocalRange(RangeRequest const& request,
                                    uint64_t total, uint64_t cap) {
  if (cap == 0) cap = 1;
  if (!request.valid) return {416, 0, 0};
  if (total == 0) return {416, 0, 0};
  if (!request.present) {
    // No Range: 200 when the whole file fits the cap, otherwise
    // the first bounded slice as a 206 Chromium can continue from.
    if (total <= cap) return {200, 0, total - 1};
    return {206, 0, cap - 1};
  }
  if (request.suffix) {
    uint64_t take = request.suffixLength;
    if (take > total) take = total;
    if (take > cap) take = cap;
    return {206, total - take, total - 1};
  }
  if (request.start >= total) return {416, 0, 0};
  uint64_t end = total - 1;
  if (request.hasEnd && request.end < end) end = request.end;
  uint64_t capEnd = request.start > UINT64_MAX - (cap - 1)
                        ? UINT64_MAX
                        : request.start + cap - 1;
  if (end > capEnd) end = capEnd;
  return {206, request.start, end};
}

inline std::wstring FormatContentRange(uint64_t start, uint64_t end,
                                       uint64_t total, bool unknown) {
  return L"bytes " + std::to_wstring(start) + L"-" +
         std::to_wstring(end) + L"/" +
         (unknown ? std::wstring(L"*") : std::to_wstring(total));
}

inline std::wstring FormatUnsatisfiableRange(uint64_t total, bool known) {
  return L"bytes */" +
         (known ? std::to_wstring(total) : std::wstring(L"*"));
}

}  // namespace lomatunes::http_range
