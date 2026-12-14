#include "pch.h"
#include "HttpRangeStream.h"

#include <robuffer.h>

#include <algorithm>
#include <cstring>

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

void CopyInto(IBuffer const& target, IBuffer const& source, uint32_t length) {
  auto targetAccess = target.as<::Windows::Storage::Streams::IBufferByteAccess>();
  auto sourceAccess = source.as<::Windows::Storage::Streams::IBufferByteAccess>();
  uint8_t* targetBytes = nullptr;
  uint8_t* sourceBytes = nullptr;
  winrt::check_hresult(targetAccess->Buffer(&targetBytes));
  winrt::check_hresult(sourceAccess->Buffer(&sourceBytes));
  std::memcpy(targetBytes, sourceBytes, length);
  target.Length(length);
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
  if (status != 206 && status != 200) throw HttpError(status);
  if (auto length = response.Content().Headers().ContentLength()) {
    state->size = length.Value();
  }
  if (state->size == 0) {
    // Parse "bytes 0-0/<total>" from Content-Range manually: the WinRT
    // header collection has no typed Range/ContentRange accessors.
    try {
      auto value = std::wstring(response.Headers().Lookup(L"Content-Range"));
      auto slash = value.rfind(L'/');
      if (slash != std::wstring::npos && slash + 1 < value.size() &&
          value[slash + 1] != L'*') {
        state->size = std::stoull(value.substr(slash + 1));
      }
    } catch (...) {
    }
  }
  if (auto type = response.Content().Headers().ContentType()) {
    state->contentType = type.MediaType();
  }
  response.Close();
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
  m_state->position = std::min(position, m_state->size);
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
  }
  if (count == 0 || (state->size > 0 && start >= state->size)) {
    buffer.Length(0);
    co_return buffer;
  }
  // Cap each ranged GET; Media Foundation simply calls ReadAsync again.
  uint32_t wanted = std::min<uint32_t>(count, 4u * 1024u * 1024u);
  if (state->size > 0) {
    wanted = static_cast<uint32_t>(
        std::min<uint64_t>(wanted, state->size - start));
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
                         std::to_wstring(start + wanted - 1)));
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
      auto bytes = co_await response.Content().ReadAsBufferAsync();
      uint32_t length = std::min<uint32_t>(bytes.Length(), wanted);
      if (buffer.Capacity() < length) buffer = Buffer(length);
      CopyInto(buffer, bytes, length);
      {
        std::lock_guard lock(state->mutex);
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
