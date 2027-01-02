#include "pch.h"
#include "HttpRangeStream.h"
#include "HttpRangeProbe.h"
#include "PlayerLog.h"

#include <robuffer.h>

#include <algorithm>
#include <cstring>
#include <chrono>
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

// Content-Range is a content header: in Windows.Web.Http it
// lives on HttpContentHeaderCollection
// (response.Content().Headers()), not on the response header
// collection. Reading it from response.Headers() returned
// nothing and made valid 206 slices look invalid.
std::optional<std::wstring> LookupContentRange(
    HttpResponseMessage const& response) {
  try {
    auto raw = std::wstring(
        response.Content().Headers().Lookup(L"Content-Range"));
    if (!raw.empty()) return raw;
  } catch (...) {
  }
  try {
    auto typed = response.Content().Headers().ContentRange();
    if (typed) return std::wstring(typed.ToString());
  } catch (...) {
  }
  return std::nullopt;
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


constexpr int64_t kHttpTimeoutMs = 15000;

winrt::hresult_error HttpTimeoutError() {
  return winrt::hresult_error(
      static_cast<winrt::hresult>(0x80070000u | 408u),
      L"HTTP stream request timed out");
}

IAsyncOperationWithProgress<HttpResponseMessage, HttpProgress>
HttpResponseTimer(int64_t delayMs) {
  (co_await winrt::get_cancellation_token()).enable_propagation();
  co_await winrt::resume_after(std::chrono::milliseconds(delayMs));
  co_return nullptr;
}

// Windows.Web.Http has no Timeout property: race the operation against a
// timer and Cancel() the loser. Cancellation is cooperative, but the
// caller is released at the deadline instead of hanging indefinitely.
IAsyncOperationWithProgress<HttpResponseMessage, HttpProgress>
SendWithTimeout(HttpClient client, HttpRequestMessage request,
                std::shared_ptr<HttpRangeState> state) {
  if (state->cancelled.load()) throw winrt::hresult_canceled();
  auto operation = client.SendRequestAsync(
      request, HttpCompletionOption::ResponseHeadersRead);
  auto timer = HttpResponseTimer(kHttpTimeoutMs);
  try {
    auto response = co_await winrt::when_any(operation, timer);
    bool timedOut = timer.Status() == AsyncStatus::Completed;
    operation.Cancel();
    timer.Cancel();
    if (state->cancelled.load()) throw winrt::hresult_canceled();
    if (timedOut) throw HttpTimeoutError();
    co_return response;
  } catch (...) {
    operation.Cancel();
    timer.Cancel();
    throw;
  }
}

IAsyncOperationWithProgress<IBuffer, uint32_t> BufferTimer(int64_t delayMs) {
  (co_await winrt::get_cancellation_token()).enable_propagation();
  co_await winrt::resume_after(std::chrono::milliseconds(delayMs));
  co_return nullptr;
}

IAsyncOperationWithProgress<IBuffer, uint32_t> ReadChunkWithTimeout(
    IInputStream input, Buffer chunk, uint32_t wanted,
    std::shared_ptr<HttpRangeState> state) {
  if (state->cancelled.load()) throw winrt::hresult_canceled();
  auto operation = input.ReadAsync(chunk, wanted, InputStreamOptions::Partial);
  auto timer = BufferTimer(kHttpTimeoutMs);
  try {
    auto read = co_await winrt::when_any(operation, timer);
    bool timedOut = timer.Status() == AsyncStatus::Completed;
    operation.Cancel();
    timer.Cancel();
    if (state->cancelled.load()) throw winrt::hresult_canceled();
    if (timedOut) throw HttpTimeoutError();
    co_return read;
  } catch (...) {
    operation.Cancel();
    timer.Cancel();
    throw;
  }
}
}  // namespace

IAsyncAction HttpRangeStream::ProbeAsync(std::shared_ptr<HttpRangeState> state) {
  auto client = MakeClient(*state);
  HttpRequestMessage request(HttpMethod::Get(), state->uri);
  request.Headers().TryAppendWithoutValidation(L"Range", L"bytes=0-0");
  auto probeStartedMs = player_log::NowMs();
  player_log::Write("probe_begin generation=" +
                    std::to_string(state->generation));
  HttpResponseMessage response{nullptr};
  try {
    response = co_await SendWithTimeout(client, request, state);
  } catch (...) {
    player_log::Write("probe_end generation=" +
                      std::to_string(state->generation) +
                      " outcome=error elapsedMs=" +
                      std::to_string(player_log::NowMs() - probeStartedMs));
    throw;
  }
  auto status = static_cast<int>(response.StatusCode());
  state->lastHttpStatus = status;
  std::optional<uint64_t> contentLength;
  if (auto length = response.Content().Headers().ContentLength()) {
    contentLength = length.Value();
  }
  // Absent header: ResolveProbeSize decides per status.
  std::optional<std::wstring> contentRange = LookupContentRange(response);
  if (auto type = response.Content().Headers().ContentType()) {
    state->contentType = type.MediaType();
  }
  response.Close();
  // 206: Content-Length is the 1-byte slice; the total is Content-Range.
  // 200: Content-Length is the total. Unknown/invalid stay explicit.
  auto resolved = http_range::ResolveProbeSize(status, contentLength, contentRange);
  player_log::Write(
      "probe_end generation=" + std::to_string(state->generation) +
      " elapsedMs=" + std::to_string(player_log::NowMs() - probeStartedMs) +
      " status=" + std::to_string(status) +
      " partialBytes=" +
      (contentLength ? std::to_string(*contentLength) : std::string("none")) +
      " totalBytes=" +
      (resolved.known ? std::to_string(resolved.total) : std::string("unknown")) +
      " crPresent=" + std::string(contentRange ? "1" : "0") +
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

uint64_t HttpRangeStream::Position() const { return m_position.load(); }

winrt::hstring HttpRangeStream::ContentType() const {
  return winrt::hstring(m_state->contentType);
}

void HttpRangeStream::Seek(uint64_t position) const {
  m_position.store(m_state->sizeKnown ? std::min(position, m_state->size)
                                      : position);
}

IInputStream HttpRangeStream::GetInputStreamAt(uint64_t position) const {
  return winrt::make<HttpRangeStream>(m_state, position);
}

IRandomAccessStream HttpRangeStream::CloneStream() const {
  return winrt::make<HttpRangeStream>(m_state, m_position.load());
}

void HttpRangeStream::Close() const { m_closed.store(true); }

IAsyncOperationWithProgress<IBuffer, uint32_t> HttpRangeStream::ReadAsync(
    IBuffer buffer, uint32_t count, InputStreamOptions options) const {
  // Hold a strong reference across co_await: MF may Close and
  // release its reference while a read is in flight.
  auto self = const_cast<HttpRangeStream*>(this)->get_strong();
  auto state = m_state;
  if (m_closed.load()) throw winrt::hresult_illegal_state_change();
  // Without Partial the contract is fill count or EOF; the
  // block cache below returns short reads at block edges,
  // which a byte-stream adapter may read as EOF mid-file.
  if (options != InputStreamOptions::Partial && count > 0 &&
      !(state->sizeKnown && m_position.load() >= state->size)) {
    if (buffer.Capacity() < count) buffer = Buffer(count);
    uint32_t filled = 0;
    while (filled < count) {
      Buffer chunk(count - filled);
      auto read = co_await ReadAsync(chunk, count - filled,
                                     InputStreamOptions::Partial);
      if (read.Length() == 0) break;
      auto const* bytes = BufferBytes(read);
      auto targetAccess =
          buffer.as<::Windows::Storage::Streams::IBufferByteAccess>();
      uint8_t* targetBytes = nullptr;
      winrt::check_hresult(targetAccess->Buffer(&targetBytes));
      std::memcpy(targetBytes + filled, bytes, read.Length());
      filled += read.Length();
    }
    buffer.Length(filled);
    co_return buffer;
  }
  uint64_t start = m_position.load();
  {
    std::lock_guard lock(state->mutex);
    state->readRequests += 1;
    // Serve from the cached block when possible.
    if (count > 0 && start >= state->cacheStart &&
        start < state->cacheStart + state->cache.size()) {
      uint64_t offset = start - state->cacheStart;
      uint32_t length = static_cast<uint32_t>(std::min<uint64_t>(
          count, state->cache.size() - offset));
      if (buffer.Capacity() < length) buffer = Buffer(length);
      CopyInto(buffer, state->cache.data() + offset, length);
      m_position.store(start + length);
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
      auto response = co_await SendWithTimeout(client, request, state);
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
      uint64_t responseBytes = fetchWanted;
      if (status == 206) {
        // The returned slice must start exactly where we asked; accepting
        // a different range would silently corrupt the media timeline.
        uint64_t rangeStart = 0, rangeEnd = 0, total = 0;
        bool unknown = false;
        auto contentRange = LookupContentRange(response);
        bool parsed =
            contentRange &&
            http_range::ParseContentRangeFull(
                *contentRange, rangeStart, rangeEnd, total, unknown);
        if (!parsed || rangeStart != start || rangeEnd < rangeStart) {
          // No URL/header values: presence and parsed numbers only.
          player_log::Write(
              "range_slice_rejected crPresent=" +
              std::string(contentRange ? "1" : "0") +
              " crParsed=" + (parsed ? "1" : "0") +
              " crStart=" + std::to_string(rangeStart) +
              " crEnd=" + std::to_string(rangeEnd) +
              " crTotal=" +
              (unknown ? std::string("*") : std::to_string(total)) +
              " reqStart=" + std::to_string(start) +
              " reqEnd=" + std::to_string(start + fetchWanted - 1));
          throw winrt::hresult_error(
              static_cast<winrt::hresult>(0x80070000u | 416u),
              L"HTTP range response did not match the request");
        }
        responseBytes = std::min<uint64_t>(fetchWanted, rangeEnd - rangeStart + 1);
        if (!unknown) {
          std::lock_guard lock(state->mutex);
          state->size = total;
          state->sizeKnown = true;
        }
      }
      // Read at most the requested block. ReadAsBufferAsync would download
      // the whole file when a server answers 200/ignores the range end,
      // which is exactly the CPU/memory spike this stream exists to avoid.
      auto input = co_await response.Content().ReadAsInputStreamAsync();
      std::vector<uint8_t> fetchedBytes;
      fetchedBytes.reserve(static_cast<size_t>(responseBytes));
      while (fetchedBytes.size() < responseBytes) {
        uint32_t chunkWanted = static_cast<uint32_t>(std::min<uint64_t>(
            responseBytes - fetchedBytes.size(), 256u * 1024u));
        Buffer chunk(chunkWanted);
        auto read = co_await ReadChunkWithTimeout(
            input, chunk, chunkWanted, state);
        if (read.Length() == 0) break;
        auto const* bytes = BufferBytes(read);
        fetchedBytes.insert(fetchedBytes.end(), bytes, bytes + read.Length());
      }
      input.Close();
      uint32_t fetched = static_cast<uint32_t>(fetchedBytes.size());
      uint32_t length = std::min<uint32_t>(fetched, count);
      if (buffer.Capacity() < length) buffer = Buffer(length);
      if (length) CopyInto(buffer, fetchedBytes.data(), length);
      else buffer.Length(0);
      {
        std::lock_guard lock(state->mutex);
        state->cache = fetchedBytes;
        state->cacheStart = start;
        state->networkBytes += fetched;
      }
      // A seek during the network read wins over this read's advance.
      uint64_t expected = start;
      m_position.compare_exchange_strong(expected, start + length);
      co_return buffer;
    } catch (winrt::hresult_error const& error) {
      auto code = static_cast<uint32_t>(error.code());
      int status = (code & 0xFFFF0000u) == 0x80070000u
                       ? static_cast<int>(code & 0xFFFFu)
                       : 0;
      if (state->cancelled.load()) throw;
      if (attempt == 0 && status != 403 && status != 410 && status != 408) continue;
      throw;
    }
  }
  buffer.Length(0);
  co_return buffer;
}

}  // namespace lomatunes
