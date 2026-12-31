#pragma once
// Seekable HTTP stream for progressive yt-dlp URLs.
//
// MediaSource::CreateFromUri has no way to attach the HTTP headers yt-dlp
// returns. AdaptiveMediaSource accepts an HttpClient (HLS/DASH), but a
// progressive MP4/M4A does not, so this IRandomAccessStream issues ranged
// GETs through Windows.Web.Http with exactly those headers. The URL and
// header values are held in memory only and are never logged.
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.Web.Http.h>
#include <winrt/Windows.Web.Http.Headers.h>

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace lomatunes {

struct HttpRangeState {
  winrt::Windows::Foundation::Uri uri{nullptr};
  std::vector<std::pair<std::wstring, std::wstring>> headers;
  uint64_t size = 0;
  bool sizeKnown = false;
  std::wstring contentType;
  // One fetched block is cached and served in slices: Media Foundation
  // issues many small reads, and a ranged GET (new HttpClient, TLS) per
  // read was needless network/CPU work.
  std::vector<uint8_t> cache;
  uint64_t cacheStart = 0;
  uint64_t readRequests = 0;
  uint64_t networkRequests = 0;
  uint64_t networkBytes = 0;
  uint64_t cacheHits = 0;
  std::mutex mutex;
  int lastHttpStatus = 0;
  uint64_t generation = 0;
  // Explicit engine cancellation (supersede/unload/load timeout). Clone
  // Close() does not set this: Media Foundation clones streams and closing
  // one clone must not kill reads serving the playing clone.
  std::atomic<bool> cancelled{false};
  void Cancel() { cancelled.store(true); }
};

// IRandomAccessStreamWithContentType is its own IID: listing
// IRandomAccessStream + IContentTypeProvider separately does
// NOT expose it, and Media Foundation's byte-stream wrapper
// queries for the combined interface (the one file streams
// from OpenReadAsync carry). Without it the open failed with
// E_NOINTERFACE (0x80004002) on Davi's machine while the
// probe had already succeeded (0.4.133Testing log).
struct HttpRangeStream
    : winrt::implements<
          HttpRangeStream,
          winrt::Windows::Storage::Streams::
              IRandomAccessStreamWithContentType,
          winrt::Windows::Storage::Streams::IRandomAccessStream,
          winrt::Windows::Storage::Streams::IContentTypeProvider,
          winrt::Windows::Storage::Streams::IInputStream,
          winrt::Windows::Storage::Streams::IOutputStream,
          winrt::Windows::Foundation::IClosable> {
  explicit HttpRangeStream(std::shared_ptr<HttpRangeState> state,
                           uint64_t position = 0)
      : m_state(std::move(state)), m_position(position) {}

  // Probes size/content-type with a 1-byte ranged GET. Throws
  // winrt::hresult_error carrying the HTTP status in the message code path
  // (callers classify 403/410 as an expired URL) without exposing the URL.
  static winrt::Windows::Foundation::IAsyncAction ProbeAsync(
      std::shared_ptr<HttpRangeState> state);

  uint64_t Size() const;
  void Size(uint64_t) const { throw winrt::hresult_not_implemented(); }
  uint64_t Position() const;
  bool CanRead() const { return true; }
  bool CanWrite() const { return false; }
  winrt::hstring ContentType() const;
  void Seek(uint64_t position) const;
  winrt::Windows::Storage::Streams::IInputStream GetInputStreamAt(
      uint64_t position) const;
  winrt::Windows::Storage::Streams::IOutputStream GetOutputStreamAt(
      uint64_t) const {
    throw winrt::hresult_not_implemented();
  }
  winrt::Windows::Storage::Streams::IRandomAccessStream CloneStream() const;
  winrt::Windows::Foundation::IAsyncOperationWithProgress<
      winrt::Windows::Storage::Streams::IBuffer, uint32_t>
  ReadAsync(winrt::Windows::Storage::Streams::IBuffer buffer, uint32_t count,
            winrt::Windows::Storage::Streams::InputStreamOptions options) const;
  winrt::Windows::Foundation::IAsyncOperationWithProgress<uint32_t, uint32_t>
  WriteAsync(winrt::Windows::Storage::Streams::IBuffer) const {
    throw winrt::hresult_not_implemented();
  }
  winrt::Windows::Foundation::IAsyncOperation<bool> FlushAsync() const {
    throw winrt::hresult_not_implemented();
  }
  void Close() const;

 private:
  std::shared_ptr<HttpRangeState> m_state;
  // Position/closed belong to this stream instance, not the shared cache:
  // Media Foundation clones streams for probing/seeking, and a clone seek
  // must not move the reader that is actually playing.
  mutable std::atomic<uint64_t> m_position;
  mutable std::atomic<bool> m_closed{false};
};

}  // namespace lomatunes
