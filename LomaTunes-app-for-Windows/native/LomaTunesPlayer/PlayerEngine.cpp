#include "pch.h"
#include "PlayerEngine.h"
#include "HttpRangeStream.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Media.Core.h>
#include <winrt/Windows.Media.Streaming.Adaptive.h>
#include <winrt/Windows.Storage.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.Web.Http.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <sstream>

using namespace winrt::Windows::Data::Json;
using namespace winrt::Windows::Foundation;
using namespace winrt::Windows::Media;
using namespace winrt::Windows::Media::Core;
using namespace winrt::Windows::Media::Playback;
using namespace winrt::Windows::Media::Streaming::Adaptive;
using namespace winrt::Windows::Storage;
using namespace winrt::Windows::Storage::Streams;
using namespace winrt::Windows::Web::Http;

namespace lomatunes {
namespace {

std::wstring Widen(std::string const& value) {
  return winrt::to_hstring(value).c_str();
}
std::string Narrow(winrt::hstring const& value) {
  return winrt::to_string(value);
}
std::string JsonEscape(std::string const& value) {
  std::string out;
  for (char c : value) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", c);
          out += buf;
        } else {
          out += c;
        }
    }
  }
  return out;
}
bool StartsWith(std::string const& value, const char* prefix) {
  return value.rfind(prefix, 0) == 0;
}
bool Contains(std::string value, const char* needle) {
  std::transform(value.begin(), value.end(), value.begin(),
                 [](unsigned char c) { return std::tolower(c); });
  return value.find(needle) != std::string::npos;
}
int HttpStatusFrom(winrt::hresult_error const& error) {
  auto code = static_cast<uint32_t>(error.code());
  return (code & 0xFFFF0000u) == 0x80070000u
             ? static_cast<int>(code & 0xFFFFu)
             : 0;
}
std::string GetString(JsonObject const& object, const wchar_t* key) {
  return object.HasKey(key) && object.GetNamedValue(key).ValueType() ==
                                   JsonValueType::String
             ? Narrow(object.GetNamedString(key))
             : std::string{};
}
double GetNumber(JsonObject const& object, const wchar_t* key, double fallback) {
  return object.HasKey(key) && object.GetNamedValue(key).ValueType() ==
                                   JsonValueType::Number
             ? object.GetNamedNumber(key)
             : fallback;
}
bool GetBool(JsonObject const& object, const wchar_t* key, bool fallback) {
  return object.HasKey(key) && object.GetNamedValue(key).ValueType() ==
                                   JsonValueType::Boolean
             ? object.GetNamedBoolean(key)
             : fallback;
}

}  // namespace

PlayerEngine& PlayerEngine::Instance() {
  static PlayerEngine engine;
  return engine;
}

void PlayerEngine::SetCallbacks(std::function<void(std::string)> onStatus,
                                std::function<void(std::string)> onMediaButton) {
  std::lock_guard lock(m_mutex);
  m_onStatus = std::move(onStatus);
  m_onMediaButton = std::move(onMediaButton);
}

void PlayerEngine::EnsurePlayer() {
  if (m_player) return;
  m_player = MediaPlayer();
  m_player.AutoPlay(false);
  // We drive SystemMediaTransportControls ourselves so next/previous reach
  // the shared JS queue instead of a native playlist we do not use.
  m_player.CommandManager().IsEnabled(false);
  auto session = m_player.PlaybackSession();
  m_opened = m_player.MediaOpened(winrt::auto_revoke, [this](auto&&, auto&&) {
    {
      std::lock_guard lock(m_mutex);
      m_loaded = true;
      m_error.clear();
      m_errorCode.clear();
      m_httpStatus = 0;
      if (m_pendingPositionMs >= 0) {
        m_player.PlaybackSession().Position(
            std::chrono::milliseconds(static_cast<int64_t>(m_pendingPositionMs)));
        m_pendingPositionMs = -1;
      }
      if (m_shouldPlay) m_player.Play();
    }
    UpdateTransportControls();
    EmitStatus();
  });
  m_ended = m_player.MediaEnded(winrt::auto_revoke, [this](auto&&, auto&&) {
    UpdateTransportControls();
    EmitStatus(true);
  });
  m_failed = m_player.MediaFailed(
      winrt::auto_revoke,
      [this](MediaPlayer const&, MediaPlayerFailedEventArgs const& args) {
        int http = 0;
        auto extended = static_cast<uint32_t>(args.ExtendedErrorCode());
        if ((extended & 0xFFFF0000u) == 0x80070000u) {
          http = static_cast<int>(extended & 0xFFFFu);
        }
        // ErrorMessage can embed the signed URL: never forward it.
        Fail(http == 403 || http == 410 ? "STREAM_URL_EXPIRED"
                                        : "PLAYER_LOAD_ERROR",
             "O player nativo nao conseguiu reproduzir a fonte.", http);
      });
  m_stateChanged = session.PlaybackStateChanged(
      winrt::auto_revoke, [this](auto&&, auto&&) {
        UpdateTransportControls();
        EmitStatus();
      });
  m_positionChanged = session.PositionChanged(
      winrt::auto_revoke, [this](auto&&, auto&&) {
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                       std::chrono::steady_clock::now().time_since_epoch())
                       .count();
        if (now - m_lastEmitMs >= 250) {
          m_lastEmitMs = now;
          EmitStatus();
        }
      });
  m_durationChanged = session.NaturalDurationChanged(
      winrt::auto_revoke, [this](auto&&, auto&&) { EmitStatus(); });
  m_seekCompleted = session.SeekCompleted(
      winrt::auto_revoke, [this](auto&&, auto&&) { EmitStatus(); });
  auto controls = m_player.SystemMediaTransportControls();
  controls.IsEnabled(true);
  controls.IsPlayEnabled(true);
  controls.IsPauseEnabled(true);
  controls.IsNextEnabled(true);
  controls.IsPreviousEnabled(true);
  controls.IsStopEnabled(true);
  m_buttonPressed = controls.ButtonPressed(
      winrt::auto_revoke,
      [this](SystemMediaTransportControls const&,
             SystemMediaTransportControlsButtonPressedEventArgs const& args) {
        const char* button = nullptr;
        switch (args.Button()) {
          case SystemMediaTransportControlsButton::Play: Play(); return;
          case SystemMediaTransportControlsButton::Pause: Pause(); return;
          case SystemMediaTransportControlsButton::Stop: Stop(); return;
          case SystemMediaTransportControlsButton::Next: button = "next"; break;
          case SystemMediaTransportControlsButton::Previous:
            button = "previous";
            break;
          default: return;
        }
        std::function<void(std::string)> callback;
        {
          std::lock_guard lock(m_mutex);
          callback = m_onMediaButton;
        }
        if (callback) callback(std::string{"{\"button\":\""} + button + "\"}");
      });
}

void PlayerEngine::ApplyMetadata(std::wstring const& title,
                                 std::wstring const& artist,
                                 std::wstring const& album,
                                 std::wstring const& artworkUrl) {
  EnsurePlayer();
  auto updater = m_player.SystemMediaTransportControls().DisplayUpdater();
  updater.Type(MediaPlaybackType::Music);
  auto music = updater.MusicProperties();
  music.Title(title);
  music.Artist(artist);
  music.AlbumTitle(album);
  if (artworkUrl.rfind(L"http", 0) == 0) {
    try {
      updater.Thumbnail(RandomAccessStreamReference::CreateFromUri(
          Uri(artworkUrl)));
    } catch (...) {
      // Artwork is cosmetic; a bad thumbnail URI must not break playback.
    }
  }
  updater.Update();
}

void PlayerEngine::UpdateTransportControls() {
  if (!m_player) return;
  auto state = m_player.PlaybackSession().PlaybackState();
  auto controls = m_player.SystemMediaTransportControls();
  controls.PlaybackStatus(
      state == MediaPlaybackState::Playing
          ? MediaPlaybackStatus::Playing
          : state == MediaPlaybackState::Paused
                ? MediaPlaybackStatus::Paused
                : state == MediaPlaybackState::Opening ||
                          state == MediaPlaybackState::Buffering
                      ? MediaPlaybackStatus::Changing
                      : MediaPlaybackStatus::Stopped);
}

void PlayerEngine::Fail(std::string code, std::string message, int httpStatus) {
  {
    std::lock_guard lock(m_mutex);
    m_loaded = false;
    m_errorCode = std::move(code);
    m_error = std::move(message);
    m_httpStatus = httpStatus;
  }
  UpdateTransportControls();
  EmitStatus();
}

void PlayerEngine::EmitStatus(bool didJustFinish) {
  std::function<void(std::string)> callback;
  {
    std::lock_guard lock(m_mutex);
    callback = m_onStatus;
  }
  if (callback) callback(StatusJson(didJustFinish));
}

std::string PlayerEngine::StatusJson(bool didJustFinish) {
  EnsurePlayer();
  auto session = m_player.PlaybackSession();
  auto state = session.PlaybackState();
  bool loaded;
  std::string error, code, mediaType;
  int http;
  {
    std::lock_guard lock(m_mutex);
    loaded = m_loaded;
    error = m_error;
    code = m_errorCode;
    http = m_httpStatus;
    mediaType = m_mediaType;
  }
  auto positionMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                        session.Position())
                        .count();
  auto durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                        session.NaturalDuration())
                        .count();
  std::ostringstream out;
  out << "{\"isLoaded\":" << (loaded ? "true" : "false")
      << ",\"isPlaying\":" << (state == MediaPlaybackState::Playing ? "true" : "false")
      << ",\"isBuffering\":"
      << (state == MediaPlaybackState::Buffering ||
                  state == MediaPlaybackState::Opening
              ? "true"
              : "false")
      << ",\"positionMillis\":" << positionMs
      << ",\"durationMillis\":" << durationMs
      << ",\"playableDurationMillis\":" << durationMs
      << ",\"rate\":" << session.PlaybackRate()
      << ",\"volume\":" << m_player.Volume()
      << ",\"isMuted\":" << (m_player.IsMuted() ? "true" : "false")
      << ",\"didJustFinish\":" << (didJustFinish ? "true" : "false")
      << ",\"mediaType\":\"" << mediaType << "\""
      << ",\"videoWidth\":" << session.NaturalVideoWidth()
      << ",\"videoHeight\":" << session.NaturalVideoHeight()
      << ",\"httpStatus\":" << http;
  if (!error.empty()) {
    out << ",\"error\":\"" << JsonEscape(error) << "\""
        << ",\"errorCode\":\"" << JsonEscape(code) << "\"";
  } else {
    out << ",\"error\":null,\"errorCode\":null";
  }
  out << "}";
  return out.str();
}

IAsyncOperation<winrt::hstring> PlayerEngine::LoadAsync(std::string requestJson) {
  EnsurePlayer();
  JsonObject request;
  try {
    request = JsonObject::Parse(winrt::to_hstring(requestJson));
  } catch (...) {
    Fail("PLAYER_INVALID_REQUEST", "Requisicao de reproducao invalida.");
    co_return winrt::to_hstring(StatusJson());
  }
  auto uriText = GetString(request, L"uri");
  auto mediaType = GetString(request, L"mediaType");
  if (mediaType.empty()) mediaType = "audio";
  bool shouldPlay = GetBool(request, L"shouldPlay", true);
  double positionMs = GetNumber(request, L"positionMs", -1);
  uint64_t generation;
  {
    std::lock_guard lock(m_mutex);
    // Same source already loaded (e.g. audio->video toggle landing on the
    // same stream): seek in place, no reload, no position jump.
    if (m_loaded && m_uri == uriText && !uriText.empty()) {
      m_mediaType = mediaType;
      m_shouldPlay = shouldPlay;
      generation = m_generation;
      if (positionMs >= 0) {
        m_player.PlaybackSession().Position(
            std::chrono::milliseconds(static_cast<int64_t>(positionMs)));
      }
      if (shouldPlay) m_player.Play(); else m_player.Pause();
      co_return winrt::to_hstring(StatusJson());
    }
    generation = ++m_generation;
    m_uri = uriText;
    m_mediaType = mediaType;
    m_shouldPlay = shouldPlay;
    m_pendingPositionMs = positionMs;
    m_loaded = false;
    m_error.clear();
    m_errorCode.clear();
    m_httpStatus = 0;
  }
  if (uriText.empty()) {
    Fail("STREAM_INVALID_MEDIA_URL", "A extracao nao retornou URL de midia.");
    co_return winrt::to_hstring(StatusJson());
  }
  m_player.Volume(std::clamp(GetNumber(request, L"volume", m_player.Volume()),
                             0.0, 1.0));
  m_player.IsMuted(GetBool(request, L"muted", m_player.IsMuted()));
  m_player.PlaybackSession().PlaybackRate(
      std::clamp(GetNumber(request, L"rate", 1.0), 0.25, 4.0));
  ApplyMetadata(Widen(GetString(request, L"title")),
                Widen(GetString(request, L"artist")),
                Widen(GetString(request, L"album")),
                Widen(GetString(request, L"artworkUrl")));

  std::vector<std::pair<std::wstring, std::wstring>> headers;
  if (request.HasKey(L"headers") &&
      request.GetNamedValue(L"headers").ValueType() == JsonValueType::Object) {
    for (auto const& pair : request.GetNamedObject(L"headers")) {
      if (pair.Value().ValueType() == JsonValueType::String) {
        headers.emplace_back(pair.Key().c_str(),
                             pair.Value().GetString().c_str());
      }
    }
  }
  auto mime = GetString(request, L"mimeType");
  auto protocol = GetString(request, L"protocol");
  auto ext = GetString(request, L"ext");
  bool adaptive = Contains(protocol, "m3u8") || Contains(mime, "mpegurl") ||
                  Contains(uriText, ".m3u8") || Contains(mime, "dash+xml") ||
                  Contains(uriText, ".mpd");
  try {
    MediaSource source{nullptr};
    if (StartsWith(uriText, "file://") || StartsWith(uriText, "file:")) {
      auto path = Uri(Widen(uriText)).Path();
      auto file = co_await StorageFile::GetFileFromPathAsync(path);
      source = MediaSource::CreateFromStorageFile(file);
    } else if (adaptive) {
      // HLS/DASH: AdaptiveMediaSource takes an HttpClient, so yt-dlp headers
      // ride on manifest and segment requests.
      HttpClient client;
      for (auto const& [name, value] : headers) {
        client.DefaultRequestHeaders().TryAppendWithoutValidation(name, value);
      }
      auto result = co_await AdaptiveMediaSource::CreateFromUriAsync(
          Uri(Widen(uriText)), client);
      if (result.Status() != AdaptiveMediaSourceCreationStatus::Success) {
        Fail("PLAYER_LOAD_ERROR",
             "Nao foi possivel abrir o stream adaptativo (HLS/DASH).");
        co_return winrt::to_hstring(StatusJson());
      }
      source = MediaSource::CreateFromAdaptiveMediaSource(result.MediaSource());
    } else if (!headers.empty()) {
      // Progressive with headers: ranged HTTP stream (see HttpRangeStream).
      auto state = std::make_shared<HttpRangeState>();
      state->uri = Uri(Widen(uriText));
      state->headers = headers;
      state->contentType = Widen(mime);
      co_await HttpRangeStream::ProbeAsync(state);
      if (state->contentType.empty()) state->contentType = Widen(mime);
      auto stream = winrt::make<HttpRangeStream>(state);
      source = MediaSource::CreateFromStream(
          stream, winrt::hstring(state->contentType));
    } else {
      source = MediaSource::CreateFromUri(Uri(Widen(uriText)));
    }
    {
      std::lock_guard lock(m_mutex);
      if (generation != m_generation) co_return winrt::to_hstring(StatusJson());  // superseded
      m_source = source;
    }
    m_player.Source(source);
    EmitStatus();
    co_return winrt::to_hstring(StatusJson());
  } catch (winrt::hresult_error const& error) {
    int http = HttpStatusFrom(error);
    Fail(http == 403 || http == 410 ? "STREAM_URL_EXPIRED"
                                    : "PLAYER_LOAD_ERROR",
         http == 403 || http == 410
             ? "A URL temporaria expirou; extraia novamente."
             : "Falha de rede ao abrir a fonte de midia.",
         http);
    co_return winrt::to_hstring(StatusJson());
  } catch (...) {
    Fail("PLAYER_LOAD_ERROR", "Falha ao abrir a fonte de midia.");
    co_return winrt::to_hstring(StatusJson());
  }
}

std::string PlayerEngine::Play() {
  EnsurePlayer();
  { std::lock_guard lock(m_mutex); m_shouldPlay = true; }
  m_player.Play();
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::Pause() {
  EnsurePlayer();
  { std::lock_guard lock(m_mutex); m_shouldPlay = false; }
  m_player.Pause();
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::Stop() {
  EnsurePlayer();
  { std::lock_guard lock(m_mutex); m_shouldPlay = false; }
  m_player.Pause();
  m_player.PlaybackSession().Position(std::chrono::milliseconds(0));
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::Unload() {
  EnsurePlayer();
  {
    std::lock_guard lock(m_mutex);
    ++m_generation;
    m_loaded = false;
    m_shouldPlay = false;
    m_uri.clear();
    m_pendingPositionMs = -1;
  }
  m_player.Pause();
  m_player.Source(nullptr);
  if (m_source) {
    m_source.Close();
    m_source = nullptr;
  }
  UpdateTransportControls();
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SeekTo(double positionMs) {
  EnsurePlayer();
  auto duration = std::chrono::duration_cast<std::chrono::milliseconds>(
                      m_player.PlaybackSession().NaturalDuration())
                      .count();
  double clamped = std::max(0.0, positionMs);
  if (duration > 0) clamped = std::min(clamped, static_cast<double>(duration));
  m_player.PlaybackSession().Position(
      std::chrono::milliseconds(static_cast<int64_t>(clamped)));
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetVolume(double volume) {
  EnsurePlayer();
  m_player.Volume(std::clamp(volume, 0.0, 1.0));
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetMuted(bool muted) {
  EnsurePlayer();
  m_player.IsMuted(muted);
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetRate(double rate) {
  EnsurePlayer();
  m_player.PlaybackSession().PlaybackRate(std::clamp(rate, 0.25, 4.0));
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetMetadata(std::string metadataJson) {
  try {
    auto metadata = JsonObject::Parse(winrt::to_hstring(metadataJson));
    ApplyMetadata(Widen(GetString(metadata, L"title")),
                  Widen(GetString(metadata, L"artist")),
                  Widen(GetString(metadata, L"album")),
                  Widen(GetString(metadata, L"artworkUrl")));
  } catch (...) {
    // Metadata must never break playback.
  }
  return StatusJson();
}

winrt::Microsoft::UI::Composition::CompositionSurfaceBrush
PlayerEngine::CreateBrush(
    winrt::Microsoft::UI::Composition::Compositor const& compositor) {
  EnsurePlayer();
  // LIMITATION (Fase 5 build): Windows.Media.Playback.MediaPlayer.GetSurface
  // only accepts a Windows.UI.Composition.Compositor, while RNW Fabric
  // visuals live in Microsoft.UI.Composition. There is no supported direct
  // conversion; video surface interop (MediaEngine swapchain or XAML
  // MediaPlayerElement hosting) is pending validation on Windows.
  // Audio playback is unaffected.
  auto brush = compositor.CreateSurfaceBrush();
  brush.Stretch(winrt::Microsoft::UI::Composition::CompositionStretch::Uniform);
  return brush;
}

}  // namespace lomatunes
