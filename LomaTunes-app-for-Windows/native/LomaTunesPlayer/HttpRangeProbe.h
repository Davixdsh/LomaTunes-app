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
#include <utility>
#include <vector>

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


// --- WebView2 clip proxy/source pure decisions -------------------
// Header-only and WinRT-free so the Node suite compiles and
// exercises them directly (same contract as the range helpers).

inline std::string LowerAsciiCopy(std::string value) {
  for (auto& c : value)
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  return value;
}

// Remote clip sources are proxied, and only *.googlevideo.com is
// intercepted: any other https origin would load unproxied in the
// page (no allowlisted headers, CORS-blocked) or, worse, be an
// arbitrary origin the extraction never vetted. http:// is never
// a clip source. Empty is its own classification so the caller
// can report STREAM_INVALID_MEDIA_URL instead of a format error.
enum class RemoteSourceKind { kEmpty, kGoogleVideoHttps, kRejected };
inline RemoteSourceKind ClassifyRemoteSource(std::string const& uri) {
  if (uri.empty()) return RemoteSourceKind::kEmpty;
  for (unsigned char c : uri)
    if (c <= 0x20 || c == 0x7f) return RemoteSourceKind::kRejected;
  std::string lower = LowerAsciiCopy(uri);
  if (lower.rfind("https://", 0) != 0) return RemoteSourceKind::kRejected;
  std::string authority = lower.substr(8);
  auto slash = authority.find_first_of("/?#");
  if (slash != std::string::npos) authority = authority.substr(0, slash);
  // No userinfo, no explicit port: the signed CDN URL has neither,
  // and both are classic host-spoofing shapes. No backslash or
  // percent either: Chromium's URL parser treats '\' as '/' in
  // special schemes, so https://evil\.googlevideo.com/ would
  // classify here as googlevideo but load host "evil" in the
  // page, and a percent-encoded host is never the signed shape.
  if (authority.empty() || authority.find('@') != std::string::npos ||
      authority.find(':') != std::string::npos ||
      authority.find('\\') != std::string::npos ||
      authority.find('%') != std::string::npos)
    return RemoteSourceKind::kRejected;
  if (authority == "googlevideo.com") return RemoteSourceKind::kGoogleVideoHttps;
  const std::string suffix = ".googlevideo.com";
  if (authority.size() > suffix.size() &&
      authority.compare(authority.size() - suffix.size(), suffix.size(),
                        suffix) == 0)
    return RemoteSourceKind::kGoogleVideoHttps;
  return RemoteSourceKind::kRejected;
}

// Allowlisted clip headers, sanitized once: only User-Agent /
// Referer / Origin survive, names canonicalized, duplicates
// collapsed (last wins, so TryAppendWithoutValidation never
// combines two values into one comma-joined header), CR/LF and
// other controls stripped from values (a value must never break
// the synthesized response header block or smuggle a header),
// empty values dropped.
inline std::vector<std::pair<std::wstring, std::wstring>> SanitizeWebHeaders(
    std::vector<std::pair<std::wstring, std::wstring>> const& headers) {
  std::vector<std::pair<std::wstring, std::wstring>> out;
  for (auto const& header : headers) {
    std::wstring name;
    for (wchar_t c : header.first)
      name += (c >= L'A' && c <= L'Z') ? static_cast<wchar_t>(c - L'A' + L'a') : c;
    std::wstring canonical;
    if (name == L"user-agent") canonical = L"User-Agent";
    else if (name == L"referer") canonical = L"Referer";
    else if (name == L"origin") canonical = L"Origin";
    else continue;
    std::wstring value;
    for (wchar_t c : header.second)
      if (c > 0x1f && c != 0x7f) value += c;
    value = Trim(value);
    if (value.empty()) continue;
    bool replaced = false;
    for (auto& existing : out) {
      if (existing.first == canonical) {
        existing.second = value;
        replaced = true;
      }
    }
    if (!replaced) out.emplace_back(canonical, value);
  }
  return out;
}

// HEAD answers headers only, but the length must still be honest:
// an error status carries no body length (forwarding the upstream
// Content-Length on a 403 made Chromium wait for bytes that never
// come), and a 206 without a parseable Content-Range is not a
// slice at all. Success lengths pass through (for 206 the upstream
// Content-Length already is the slice length).
inline uint64_t HeadContentLength(int status,
                                  std::optional<uint64_t> contentLength,
                                  bool hasContentRange) {
  if (status == 200) return contentLength.value_or(0);
  if (status == 206 && hasContentRange) return contentLength.value_or(0);
  return 0;
}

// Validate/truncate an upstream 206 slice against what was asked.
// Returns bytes to serve from rangeStart, or 0 to fail (502):
// - start must match the request (suffix: end must be the last
//   byte when the total is known);
// - an over-long slice (upstream ignored the cap or the requested
//   end) is truncated to the cap / requested end and the caller
//   rewrites Content-Range to the served slice -- serving it whole
//   broke the bounded-chunk contract, failing it broke playback
//   for a recoverable upstream quirk;
// - Content-Length, when present, bounds the slice too (a shorter
//   CL truncates; zero CL with a nonzero slice is invalid).
inline uint64_t Validate206Slice(uint64_t rangeStart, uint64_t rangeEnd,
                                 uint64_t total, bool totalUnknown,
                                 bool suffix, uint64_t requestedStart,
                                 bool hasRequestedEnd, uint64_t requestedEnd,
                                 uint64_t cap,
                                 std::optional<uint64_t> contentLength) {
  if (rangeEnd < rangeStart || cap == 0) return 0;
  if (!totalUnknown && (total == 0 || rangeEnd >= total)) return 0;
  if (suffix) {
    if (!totalUnknown && rangeEnd != total - 1) return 0;
  } else if (rangeStart != requestedStart) {
    return 0;
  }
  uint64_t serve = rangeEnd - rangeStart + 1;
  if (!suffix && hasRequestedEnd) {
    if (requestedEnd < rangeStart) return 0;
    uint64_t wanted = requestedEnd - rangeStart + 1;
    if (serve > wanted) serve = wanted;
  }
  if (serve > cap) serve = cap;
  if (contentLength) {
    if (*contentLength == 0) return 0;
    if (serve > *contentLength) serve = *contentLength;
  }
  return serve;
}

}  // namespace lomatunes::http_range
