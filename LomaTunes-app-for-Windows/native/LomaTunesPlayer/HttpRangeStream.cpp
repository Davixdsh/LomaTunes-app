#include "pch.h"
#include "HttpRangeStream.h"
#include "HttpRangeProbe.h"
#include "PlayerLog.h"

#include <robuffer.h>

#include <algorithm>
#include <cstring>
#include <optional>

using namespace winrt::Windows::Foundation;
using namespace winrt::Windows::Storage::Streams;
using namespace winrt::Windows::Web::Http;
using namespace winrt::Windows::Web::Http::Headers;

namespace lomatunes {
namespace {

HttpClient MakeClient(const HttpRangeState& state) {
  HttpClient client;
  for (auto const& [name, value] : state.headers) {
    // Headers yt-dlp returns (User-Agent, Referer, Origin, ...) must reach
    // the CDN exactly as extracted; TryAppendWithoutValidation also accepts
    // values the typed header parsers would reject.
    client.DefaultRequestHeaders().TryAppendWithoutValidation(name, value);
  }
  return client;
}

winrt::hresult_error HttpError(int status) {
  // The status travels in the HRESULT facility bits so the player can tell
  // an expired URL (403/410) from a network failure. No URL/header text.
  return winrt::hresult_error(
      static_cast<winrt::hresult>(0x80070000u | static_cast<uint32_t>(status)),
      L"HTTP stream request failed");
}

void CopyInto(IBuffer const& target, uint8_t const* source, uint32_t length) {
  auto targetAccess = target.as<::Windows::Storage::Streams::IBufferByteAccess>();
  uint8_t* targetBytes = nullptr;
  winrt::check_hresult(targetAccess->Buffer(&targetBytes));
  std::memcpy(targetBytes, source, length);
  target.Length(length);
}

uint8_t const* BufferBytes(IBuffer const& buffer) {
  auto access = buffer.as<::Windows::Storage::Streams::IBufferByteAccess>();
  uint8_t* bytes = nullptr;
  winrt::check_hresult(access->Buffer(&bytes));
  return bytes;
}

}  // namespace

IAsyncAction HttpRangeStream::ProbeAsync(std::shared_ptr<HttpRangeState> state) {
  auto client = MakeClient(*state);
  HttpRequestMessage request(HttpMethod::Get(), state->uri);
  request.Headers().TryAppendWithoutValidation(L"Range", L"bytes=0-0");
  auto response = co_await client.SendRequestAsync(
      request, HttpCompletionOption::ResponseHeadersRead);
  auto status = static_cast<int>(response.StatusCode());
  state->lastHttpStatus = status;
  std::optional<uint64_t> contentLength;
  if (auto length = response.Content().Headers().ContentLength()) {
    contentLength = length.Value();
  }
  std::optional<std::wstring> contentRange;
  try {
    contentRange = std::wstring(response.Headers().Lookup(L"Content-Range"));
  } catch (...) {
    // Absent header: ResolveProbeSize decides per status.
  }
  if (auto type = response.Content().Headers().ContentType()) {
    state->contentType = type.MediaType();
  }
  response.Close();
  // 206: Content-Length is the 1-byte slice; the total is Content-Range.
  // 200: Content-Length is the total. Unknown/invalid stay explicit.
  auto resolved = http_range::ResolveProbeSize(status, contentLength, contentRange);
  player_log::Write(
      "probe status=" + std::to_string(status) +
      " partialBytes=" +
      (contentLength ? std::to_string(*contentLength) : std::string("none")) +
      " totalBytes=" +
      (resolved.known ? std::to_string(resolved.total) : std::string("unknown")) +
      " valid=" + (resolved.valid ? "true" : "false") +
      " mime=" + winrt::to_string(winrt::hstring(state->contentType)));
  if (status != 206 && status != 200) throw HttpError(status);
  if (!resolved.valid) {
    throw winrt::hresult_error(
        static_cast<winrt::hresult>(0x80070000u | 416u),
        L"HTTP probe returned an invalid Content-Range");
  }
  state->size = resolved.total;
  state->sizeKnown = resolved.known;
}

uint64_t HttpRangeStream::Size() const { return m_state->size; }

uint64_t HttpRangeStream::Position() const {
  std::lock_guard lock(m_state->mutex);
  return m_state->position;
}

winrt::hstring HttpRangeStream::ContentType() const {
  return winrt::hstring(m_state->contentType);
}

void HttpRangeStream::Seek(uint64_t position) const {
  std::lock_guard lock(m_state->mutex);
  m_state->position = m_state->sizeKnown ? std::min(position, m_state->size) : position;
}

IInputStream HttpRangeStream::GetInputStreamAt(uint64_t position) const {
  auto clone = winrt::make<HttpRangeStream>(m_state);
  clone.as<HttpRangeStream>()->Seek(position);
  return clone;
}

IRandomAccessStream HttpRangeStream::CloneStream() const {
  return winrt::make<HttpRangeStream>(m_state);
}

void HttpRangeStream::Close() const {
  std::lock_guard lock(m_state->mutex);
  m_state->closed = true;
}

IAsyncOperationWithProgress<IBuffer, uint32_t> HttpRangeStream::ReadAsync(
    IBuffer buffer, uint32_t count, InputStreamOptions) const {
  auto state = m_state;
  uint64_t start = 0;
  {
    std::lock_guard lock(state->mutex);
    if (state->closed) throw winrt::hresult_illegal_state_change();
    start = state->position;
    state->readRequests += 1;
    // Serve from the cached block when possible.
    if (count > 0 && start >= state->cacheStart &&
        start < state->cacheStart + state->cache.size()) {
      uint64_t offset = start - state->cacheStart;
      uint32_t length = static_cast<uint32_t>(std::min<uint64_t>(
          count, state->cache.size() - offset));
      if (buffer.Capacity() < length) buffer = Buffer(length);
      CopyInto(buffer, state->cache.data() + offset, length);
      state->position = start + length;
      state->cacheHits += 1;
      co_return buffer;
    }
  }
  if (count == 0 || (state->sizeKnown && start >= state->size)) {
    buffer.Length(0);
    co_return buffer;
  }
  // Fetch a block (at least 1 MiB, at most 4 MiB), return only `count`
  // bytes and cache the rest for the following small reads.
  uint64_t fetchWanted = std::clamp<uint64_t>(count, 1024u * 1024u,
                                              4u * 1024u * 1024u);
  if (state->sizeKnown) {
    fetchWanted = std::min(fetchWanted, state->size - start);
  }
  // One retry for transient failures; 403/410 mean the signed URL expired
  // and only a fresh yt-dlp extraction (JS side) can fix it.
  for (int attempt = 0; attempt < 2; ++attempt) {
    try {
      auto client = MakeClient(*state);
      HttpRequestMessage request(HttpMethod::Get(), state->uri);
      request.Headers().TryAppendWithoutValidation(
          L"Range",
          winrt::hstring(L"bytes=" + std::to_wstring(start) + L"-" +
                         std::to_wstring(start + fetchWanted - 1)));
      {
        std::lock_guard lock(state->mutex);
        state->networkRequests += 1;
      }
      auto response = co_await client.SendRequestAsync(
          request, HttpCompletionOption::ResponseHeadersRead);
      auto status = static_cast<int>(response.StatusCode());
      state->lastHttpStatus = status;
      if (status == 403 || status == 410) throw HttpError(status);
      if (status != 206 && status != 200) {
        if (attempt == 0 && status >= 500) continue;
        throw HttpError(status);
      }
      if (status == 200 && start > 0) {
        // Server ignored Range: returning bytes from offset 0 would corrupt
        // playback. yt-dlp CDNs honour Range; anything else is unsupported.
        throw winrt::hresult_not_implemented();
      }
      if (status == 206 && !state->sizeKnown) {
        try {
          auto value = std::wstring(response.Headers().Lookup(L"Content-Range"));
          uint64_t total = 0;
          bool unknown = false;
          if (http_range::ParseContentRange(value, total, unknown) && !unknown) {
            state->size = total;
            state->sizeKnown = true;
          }
        } catch (...) {
        }
      }
      auto bytes = co_await response.Content().ReadAsBufferAsync();
      uint32_t fetched = static_cast<uint32_t>(
          std::min<uint64_t>(bytes.Length(), fetchWanted));
      uint32_t length = std::min<uint32_t>(fetched, count);
      if (buffer.Capacity() < length) buffer = Buffer(length);
      CopyInto(buffer, BufferBytes(bytes), length);
      {
        std::lock_guard lock(state->mutex);
        state->cache.assign(BufferBytes(bytes), BufferBytes(bytes) + fetched);
        state->cacheStart = start;
        state->networkBytes += fetched;
        state->position = start + length;
      }
      co_return buffer;
    } catch (winrt::hresult_error const& error) {
      auto code = static_cast<uint32_t>(error.code());
      int status = (code & 0xFFFF0000u) == 0x80070000u
                       ? static_cast<int>(code & 0xFFFFu)
                       : 0;
      if (attempt == 0 && status != 403 && status != 410) continue;
      throw;
    }
  }
  buffer.Length(0);
  co_return buffer;
}

}  // namespace lomatunes
