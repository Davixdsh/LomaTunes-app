#include "pch.h"
#include "PlayerEngine.h"
#include "HttpRangeStream.h"
#include "NativeClipEngine.h"
#include "AudioEngineFacade.h"
#include "AppIdentity.h"
#include "PlayerLog.h"

#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Media.Core.h>
#include <winrt/Windows.Media.Streaming.Adaptive.h>
#include <winrt/Windows.Storage.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.Web.Http.h>

#include <algorithm>
#include <chrono>
#include <vector>
#include <cmath>
#include <cwctype>
#include <sstream>
#include <thread>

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
// SMTC app credit, normalized at the one native boundary every
// metadata path crosses (load, clip flip, setMetadata and the
// prepared-next promotion on transition completion). The JS load
// request already formats these lines, but prepareNext captures
// the RAW artist/album, so after a Crossfade promotion
// the flyout lost Davi's "· on LomaTunes" marking beside the
// artist (and the album credit). Idempotent: lines JS already
// formatted pass through unchanged.
std::wstring TrimWide(std::wstring value) {
  auto const isSpace = [](wchar_t c) { return std::iswspace(c) != 0; };
  value.erase(value.begin(),
              std::find_if_not(value.begin(), value.end(), isSpace));
  value.erase(std::find_if_not(value.rbegin(), value.rend(), isSpace).base(),
              value.end());
  return value;
}
bool EndsWithCredit(std::wstring const& value, std::wstring const& credit,
                    std::wstring* baseOut = nullptr,
                    bool* hadBulletOut = nullptr) {
  // True when value already ends with the credit, in either
  // bullet spelling JS has ever produced -- "· <credit>"
  // (U+00B7, the current artist marking) or "• <credit>"
  // (U+2022, the older marking / the album line) -- any case,
  // flexible spacing around the bullet, or when the credit is
  // the whole line (empty head, e.g. just "on LomaTunes").
  // Recognizing only U+2022 made the native boundary append a
  // second "· on LomaTunes" to the line JS had already marked
  // with U+00B7. On a match, baseOut receives the line with the
  // credit and its bullet stripped, so callers can re-emit the
  // one exact spelling instead of passing a legacy variant
  // through.
  std::wstring lower = value;
  std::transform(lower.begin(), lower.end(), lower.begin(),
                 [](wchar_t c) { return std::towlower(c); });
  std::wstring suffix = credit;
  std::transform(suffix.begin(), suffix.end(), suffix.begin(),
                 [](wchar_t c) { return std::towlower(c); });
  if (lower.size() < suffix.size() ||
      lower.compare(lower.size() - suffix.size(), suffix.size(), suffix) != 0)
    return false;
  std::wstring head =
      TrimWide(value.substr(0, value.size() - suffix.size()));
  if (head.empty()) {
    if (baseOut) *baseOut = L"";
    if (hadBulletOut) *hadBulletOut = false;
    return true;
  }
  if (head.back() != L'\u00b7' && head.back() != L'\u2022') return false;
  if (baseOut) *baseOut = TrimWide(head.substr(0, head.size() - 1));
  if (hadBulletOut) *hadBulletOut = true;
  return true;
}
std::wstring SmtcTitle(std::wstring const& title) {
  std::wstring trimmed = TrimWide(title);
  // Never let Windows fall back to the exe name in the flyout.
  return trimmed.empty() ? L"LomaTunes" : trimmed;
}
std::wstring SmtcArtistLine(std::wstring const& artist) {
  std::wstring trimmed = TrimWide(artist);
  if (trimmed.empty()) return L"on LomaTunes";
  // Strip every trailing credit (a line doubled by the old
  // U+2022-only check included), then emit exactly one in the
  // exact "· on LomaTunes" spelling Davi asked for.
  bool hadBullet = false;
  std::wstring base;
  while (EndsWithCredit(trimmed, L"on LomaTunes", &base, &hadBullet)) {
    if (base.empty()) return hadBullet ? L"\u00b7 on LomaTunes"
                                        : L"on LomaTunes";
    trimmed = base;
  }
  return trimmed + L" \u00b7 on LomaTunes";
}
std::wstring SmtcAlbumLine(std::wstring const& album) {
  std::wstring trimmed = TrimWide(album);
  if (trimmed.empty()) return L"LomaTunes";
  bool hadBullet = false;
  std::wstring base;
  while (EndsWithCredit(trimmed, L"LomaTunes", &base, &hadBullet)) {
    if (base.empty()) return L"LomaTunes";
    trimmed = base;
  }
  return trimmed + L" \u2022 LomaTunes";
}
int HttpStatusFrom(winrt::hresult_error const& error) {
  auto code = static_cast<uint32_t>(error.code());
  return (code & 0xFFFF0000u) == 0x80070000u
             ? static_cast<int>(code & 0xFFFFu)
             : 0;
}
IAsyncOperation<AdaptiveMediaSourceCreationResult> AdaptiveTimer(int timeoutMs) {
  (co_await winrt::get_cancellation_token()).enable_propagation();
  co_await winrt::resume_after(std::chrono::milliseconds(timeoutMs));
  co_return nullptr;
}

IAsyncOperation<AdaptiveMediaSourceCreationResult> CreateAdaptiveWithTimeout(
    Uri uri, HttpClient client, int timeoutMs) {
  auto operation = AdaptiveMediaSource::CreateFromUriAsync(uri, client);
  auto timer = AdaptiveTimer(timeoutMs);
  try {
    auto result = co_await winrt::when_any(operation, timer);
    bool timedOut = timer.Status() == AsyncStatus::Completed;
    operation.Cancel();
    timer.Cancel();
    if (timedOut) {
      throw winrt::hresult_error(
          static_cast<winrt::hresult>(0x80070000u | 408u),
          L"Adaptive stream creation timed out");
    }
    co_return result;
  } catch (...) {
    operation.Cancel();
    timer.Cancel();
    throw;
  }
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
// Transition commands outside the Testing identity: the audio
// engine does not exist there, and MediaPlayer/video must stay
// untouched. Status-shaped JSON, transition object included.
std::string TransitionUnavailableJson() {
  std::ostringstream out;
  out << "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false"
      << ",\"mediaType\":\"audio\",\"audioEngine\":true"
      << ",\"transition\":"
      << AudioEngineFacade::Instance().Status().transitionJson
      << ",\"error\":\"Motor de audio indisponivel neste build.\""
      << ",\"errorCode\":\"AUDIO_ENGINE_UNAVAILABLE\""
      << ",\"diagnostic\":{\"engine\":\"loma-audio-engine\""
      << ",\"stage\":\"identity\",\"code\":\"AUDIO_ENGINE_UNAVAILABLE\""
      << ",\"nativeCode\":0,\"generation\":0}}";
  return out.str();
}

}  // namespace

PlayerEngine& PlayerEngine::Instance() {
  static PlayerEngine engine;
  return engine;
}

void PlayerEngine::SetCallbacks(std::function<void(std::string)> onStatus,
                                std::function<void(std::string)> onMediaButton,
                                std::function<void(std::string)> onTransition) {
  {
    std::lock_guard lock(m_mutex);
    m_onStatus = std::move(onStatus);
    m_onMediaButton = std::move(onMediaButton);
    m_onTransition = std::move(onTransition);
  }
  NativeClipEngine::Instance().SetStatusCallback(
      [this](bool ended) { OnClipStatus(ended); });
  AudioEngineFacade::Instance().SetStatusCallback([this](bool ended) {
    // During a clip the facade is the clip's audio leg:
    // NativeClipEngine owns sync/status then.
    if (ClipActive()) {
      NativeClipEngine::Instance().OnAudioStatus(ended);
      return;
    }
    if (!AudioEngineActive()) return;
    if (ended) {
      std::lock_guard lock(m_mutex);
      if (m_endedGeneration == m_generation) return;
      m_endedGeneration = m_generation;
      m_shouldPlay = false;
    }
    UpdateTransportControls();
    EmitStatus(ended);
  });
  AudioEngineFacade::Instance().SetTransitionCallback(
      [this](std::string transitionJson) {
        // On completion the prepared track is already sounding:
        // SMTC must name it, not the outgoing track. Metadata
        // was captured by PrepareNext; failure here must never
        // break playback or swallow the JS event.
        try {
          auto transition =
              JsonObject::Parse(winrt::to_hstring(transitionJson));
          if (GetString(transition, L"event") ==
              "transitionCompleted") {
            std::wstring title, artist, album, artwork;
            {
              std::lock_guard lock(m_mutex);
              title = m_nextTitle;
              artist = m_nextArtist;
              album = m_nextAlbum;
              artwork = m_nextArtworkUrl;
              m_nextTitle.clear();
              m_nextArtist.clear();
              m_nextAlbum.clear();
              m_nextArtworkUrl.clear();
              m_shouldPlay = true;
            }
            if (!title.empty() || !artist.empty())
              ApplyMetadata(title, artist, album, artwork);
            UpdateTransportControls();
          }
        } catch (...) {
        }
        std::function<void(std::string)> cb;
        {
          std::lock_guard lock(m_mutex);
          cb = m_onTransition;
        }
        if (cb) cb(std::move(transitionJson));
      });
}

bool PlayerEngine::ClipActive() {
  std::lock_guard lock(m_mutex);
  return m_clipActive;
}

bool PlayerEngine::AudioEngineActive() {
  std::lock_guard lock(m_mutex);
  return m_audioEngineActive;
}

// Testing identity with no engine track loaded: audio commands
// must not reach MediaPlayer (disabled/inaccessible for audio).
// Idle is not a failure: flipping to the videoclip unloads the
// engine on purpose, and reporting that as an error made JS
// treat the clip load as failed (audio restored over a grey
// surface). A retained real load failure still reports through
// EngineStatusJson with its diagnostic (see StatusJson).
std::string PlayerEngine::EngineNotLoadedJson() {
  // Generation 0, always: idle owns no load. Stamping the
  // current client generation let this residue pass the JS
  // dispatch guard as the current track (isLoaded:false, no
  // error) and downgrade the session -- after a flip to the
  // clip, that is the clip being told it un-loaded. The JS
  // adapter discards generation 0; a command caller still gets
  // this truthful idle shape as its return value.
  std::ostringstream out;
  out << "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false"
      << ",\"generation\":0"
      << ",\"mediaType\":\"audio\",\"audioEngine\":true"
      << ",\"transition\":"
      << AudioEngineFacade::Instance().Status().transitionJson
      << ",\"error\":null,\"errorCode\":null,\"diagnostic\":null}";
  return out.str();
}

std::string PlayerEngine::EngineStatusJson(bool didJustFinish) {
  auto engine = AudioEngineFacade::Instance().Status();
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    generation = m_clientGeneration ? m_clientGeneration : m_generation;
  }
  std::ostringstream out;
  out << "{\"isLoaded\":" << (engine.loaded ? "true" : "false")
      << ",\"firstFrameReady\":false"
      << ",\"isPlaying\":" << (engine.playing ? "true" : "false")
      << ",\"isLoading\":" << (engine.buffering && !engine.loaded ? "true" : "false")
      << ",\"generation\":" << generation
      << ",\"isBuffering\":" << (engine.buffering ? "true" : "false")
      << ",\"positionMillis\":" << static_cast<int64_t>(engine.positionMs)
      << ",\"durationMillis\":" << static_cast<int64_t>(engine.durationMs)
      << ",\"playableDurationMillis\":" << static_cast<int64_t>(engine.playableMs)
      << ",\"rate\":1"
      << ",\"volume\":" << engine.volume
      << ",\"isMuted\":" << (engine.muted ? "true" : "false")
      << ",\"didJustFinish\":" << (didJustFinish ? "true" : "false")
      << ",\"mediaType\":\"audio\""
      << ",\"videoWidth\":0,\"videoHeight\":0,\"httpStatus\":0"
      << ",\"audioEngine\":true"
      << ",\"transition\":" << engine.transitionJson;
  if (!engine.error.empty()) {
    out << ",\"diagnostic\":{\"engine\":\"loma-audio-engine\""
        << ",\"stage\":\"" << JsonEscape(engine.stage) << "\""
        << ",\"code\":\"" << JsonEscape(engine.errorCode) << "\""
        << ",\"nativeCode\":" << engine.nativeCode
        << ",\"nativeHr\":" << engine.nativeHr
        << ",\"message\":\"" << JsonEscape(engine.message) << "\""
        << ",\"generation\":" << generation << "}"
        << ",\"nativeLog\":\"" << JsonEscape(player_log::RecentLines()) << "\""
        << ",\"error\":\"" << JsonEscape(engine.error) << "\""
        << ",\"errorCode\":\"" << JsonEscape(engine.errorCode) << "\""
        << ",\"nativeError\":-1,\"nativeHr\":" << engine.nativeHr
        << ",\"adaptiveStatus\":-1"
        << ",\"lastFailureLog\":\"\"";
  } else {
    // No diagnostic shell on a healthy sample: stamping
    // {code:"",message:""} on every status made JS read each
    // loaded-not-yet-playing sample as a clip failure and
    // reload the audio in a ~0.4s loop (0.4.41, code:"").
    out << ",\"diagnostic\":null"
        << ",\"error\":null,\"errorCode\":null";
  }
  out << "}";
  return out.str();
}

void PlayerEngine::OnClipStatus(bool ended) {
  if (!ClipActive()) return;
  if (ended) {
    std::lock_guard lock(m_mutex);
    if (m_endedGeneration == m_generation) return;
    m_endedGeneration = m_generation;
    m_shouldPlay = false;
  }
  UpdateTransportControls();
  EmitStatus(ended);
}

std::string PlayerEngine::ClipStatusJson(bool didJustFinish) {
  auto web = NativeClipEngine::Instance().State();
  uint64_t generation = 0;
  {
    std::lock_guard lock(m_mutex);
    generation = m_clientGeneration ? m_clientGeneration : m_generation;
  }
  std::ostringstream out;
  out << "{\"isLoaded\":" << (web.loaded ? "true" : "false")
      << ",\"firstFrameReady\":" << (web.firstFrameReady ? "true" : "false")
      << ",\"isPlaying\":" << (web.playing ? "true" : "false")
      << ",\"isLoading\":" << (web.buffering && !web.loaded ? "true" : "false")
      << ",\"generation\":" << generation
      << ",\"isBuffering\":" << (web.buffering ? "true" : "false")
      << ",\"positionMillis\":" << static_cast<int64_t>(web.positionMs)
      << ",\"durationMillis\":" << static_cast<int64_t>(web.durationMs)
      << ",\"playableDurationMillis\":" << static_cast<int64_t>(web.durationMs)
      << ",\"rate\":" << web.rate
      << ",\"volume\":" << web.volume
      << ",\"isMuted\":" << (web.muted ? "true" : "false")
      << ",\"didJustFinish\":" << (didJustFinish ? "true" : "false")
      << ",\"mediaType\":\"video\""
      << ",\"videoWidth\":" << web.width
      << ",\"videoHeight\":" << web.height
      << ",\"httpStatus\":" << web.httpStatus
      << ",\"schemaVersion\":" << web.schemaVersion
      << ",\"surfaceMounted\":" << (web.surfaceMounted ? "true" : "false")
      << ",\"coreReady\":" << (web.coreReady ? "true" : "false")
      << ",\"pageReady\":" << (web.pageReady ? "true" : "false")
      << ",\"surfaceVisible\":" << (web.surfaceVisible ? "true" : "false")
      << ",\"mouseActivityMs\":" << web.lastMouseActivityMs
      << ",\"pointerDownMs\":" << web.pointerDownMs
      << ",\"pointerDownX\":"
      << static_cast<int64_t>(web.pointerDownX)
      << ",\"pointerDownY\":"
      << static_cast<int64_t>(web.pointerDownY)
      << ",\"presentedFrames\":" << web.presentedFrames
      << ",\"presentedMediaTimeMs\":"
      << static_cast<int64_t>(web.presentedMediaTimeMs)
      << ",\"clipRoute\":\"" << web.clipRoute << "\""
      << ",\"audioUnavailable\":"
      << (web.audioUnavailable ? "true" : "false")
      << ",\"driftMs\":" << static_cast<int64_t>(web.driftMs)
      << ",\"seekGeneration\":" << web.seekGeneration
      << ",\"seekPending\":" << (web.seekPending ? "true" : "false")
      << ",\"cursorHidden\":" << (web.cursorHidden ? "true" : "false")
      << ",\"nativeLog\":\"" << JsonEscape(player_log::RecentLines()) << "\"";
  if (!web.error.empty()) {
    out << ",\"error\":\"" << JsonEscape(web.error) << "\""
        << ",\"errorCode\":\"" << JsonEscape(web.errorCode) << "\""
        << ",\"nativeError\":-1,\"nativeHr\":0"
        << ",\"adaptiveStatus\":-1"
        << ",\"lastFailureLog\":\"\"";
  } else {
    out << ",\"error\":null,\"errorCode\":null";
  }
  out << "}";
  return out.str();
}

namespace {
// COM identity is the IUnknown pointer: the same MediaSource can be seen
// through IMediaPlaybackSource in events and as MediaSource in our state.
bool SameSource(winrt::Windows::Media::Playback::IMediaPlaybackSource const& a,
                MediaSource const& b) {
  if (!a || !b) return false;
  return winrt::get_abi(a.as<winrt::Windows::Foundation::IUnknown>()) ==
         winrt::get_abi(b.as<winrt::Windows::Foundation::IUnknown>());
}
}  // namespace

bool PlayerEngine::IsCurrentSource() {
  if (!m_player) return false;
  auto current = m_player.Source();
  std::lock_guard lock(m_mutex);
  return SameSource(current, m_pendingSource) ||
         SameSource(current, m_loadedSource);
}

void PlayerEngine::EnsurePlayer() {
  std::lock_guard playerLock(m_playerMutex);
  if (m_player) return;
  m_player = MediaPlayer();
  m_player.AutoPlay(false);
  // We drive SystemMediaTransportControls ourselves so next/previous reach
  // the shared JS queue instead of a native playlist we do not use.
  m_player.CommandManager().IsEnabled(false);
  auto session = m_player.PlaybackSession();
  m_opened = m_player.MediaOpened(winrt::auto_revoke, [this](MediaPlayer const& sender, auto&&) {
    if (lomatunes_identity::IsTesting()) {
      // MediaPlayer is the SMTC controls object only in Testing;
      // audio is LomaAudioEngine-only and video is the native clip. A
      // source opening here must never start sounding.
      try { m_player.Pause(); } catch (...) {}
      try { m_player.Source(nullptr); } catch (...) {}
      player_log::Write("mediaOpened ignored testing-identity");
      return;
    }
    auto openedSource = sender.Source();
    int64_t elapsedMs = 0;
    uint64_t generation = 0;
    double pendingPositionMs = -1;
    bool shouldPlay = false;
    {
      std::lock_guard lock(m_mutex);
      generation = m_pendingGeneration;
      if (generation != m_generation || !m_pendingSource ||
          !SameSource(openedSource, m_pendingSource)) {
        return;  // superseded source: never confirm a newer load
      }
      m_loaded = true;
      m_loadedGeneration = generation;
      m_loadedSource = m_pendingSource;
      elapsedMs = player_log::NowMs() - m_loadStartedMs;
      m_error.clear();
      m_errorCode.clear();
      m_httpStatus = 0;
      m_nativeError = -1;
      m_nativeHr = 0;
      m_adaptiveStatus = -1;
      m_fallbackPending = false;
      pendingPositionMs = m_pendingPositionMs;
      m_pendingPositionMs = -1;
      shouldPlay = m_shouldPlay;
    }
    // Outside the lock: Play/Position can raise state events synchronously.
    if (pendingPositionMs >= 0) {
      m_player.PlaybackSession().Position(
          std::chrono::milliseconds(static_cast<int64_t>(pendingPositionMs)));
    }
    if (shouldPlay) m_player.Play();
    player_log::Write("mediaOpened generation=" + std::to_string(generation) +
                      " natural=" +
                      std::to_string(static_cast<int64_t>(
                          m_player.PlaybackSession().NaturalVideoWidth())) +
                      "x" +
                      std::to_string(static_cast<int64_t>(
                          m_player.PlaybackSession().NaturalVideoHeight())) +
                      " elapsedMs=" + std::to_string(elapsedMs) +
                      " cpuMs=" +
                      std::to_string(player_log::ProcessCpuMs() - m_loadCpuMs));
    m_loadCv.notify_all();
    UpdateTransportControls();
    EmitStatus();
  });
  m_ended = m_player.MediaEnded(winrt::auto_revoke, [this](auto&&, auto&&) {
    if (!IsCurrentSource()) return;
    {
      // HLS/DVR can fire MediaEnded at open (live edge) or after a
      // seek past a not-yet-known duration. A finish far from the
      // real end is spurious: never report it, or JS advances the
      // queue to the next song instead of showing the clip.
      auto session = m_player.PlaybackSession();
      auto durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            session.NaturalDuration()).count();
      auto positionMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            session.Position()).count();
      if (durationMs > 0 && positionMs < durationMs - 3000) {
        player_log::Write("mediaEnded ignored spurious positionMs=" +
                          std::to_string(positionMs) + " durationMs=" +
                          std::to_string(durationMs));
        return;
      }
    }
    {
      std::lock_guard lock(m_mutex);
      m_endedGeneration = m_generation;
      m_shouldPlay = false;
    }
    UpdateTransportControls();
    EmitStatus(true);
  });
  m_failed = m_player.MediaFailed(
      winrt::auto_revoke,
      [this](MediaPlayer const& sender, MediaPlayerFailedEventArgs const& args) {
        auto failedSource = sender.Source();
        int http = 0;
        auto extended = static_cast<uint32_t>(args.ExtendedErrorCode());
        if ((extended & 0xFFFF0000u) == 0x80070000u) {
          http = static_cast<int>(extended & 0xFFFFu);
        }
        // ErrorMessage can embed the signed URL: never forward it.
        uint64_t generation = 0;
        bool stale = false;
        {
          std::lock_guard lock(m_mutex);
          stale = !m_pendingSource ||
                  !SameSource(failedSource, m_pendingSource);
          generation = m_pendingGeneration;
          if (!stale) {
            m_nativeError = static_cast<int>(args.Error());
            m_nativeHr = static_cast<int64_t>(extended);
          }
        }
        if (stale) {
          // A superseded source failing late must not fail the track
          // that replaced it -- but log it, or a real failure that
          // raced a flip looks like it never happened.
          player_log::Write(
              "mediaFailed ignored stale-source error=" +
              std::to_string(static_cast<int>(args.Error())) +
              " hr=" + std::to_string(static_cast<int64_t>(extended)) +
              " httpStatus=" + std::to_string(http));
          return;
        }
        // Natural size + adaptive bitrates prove which variant was
        // decoding when it failed (e.g. an undecodable 1440p VP9
        // start vs the capped AVC variant). No URL/headers logged.
        int64_t naturalWidth = 0;
        int64_t naturalHeight = 0;
        uint32_t downloadBitrate = 0;
        uint32_t playbackBitrate = 0;
        try {
          auto session = sender.PlaybackSession();
          naturalWidth = static_cast<int64_t>(session.NaturalVideoWidth());
          naturalHeight = static_cast<int64_t>(session.NaturalVideoHeight());
        } catch (...) {}
        try {
          AdaptiveMediaSource adaptive{nullptr};
          {
            std::lock_guard lock(m_mutex);
            adaptive = m_adaptiveSource;
          }
          if (adaptive) {
            downloadBitrate = adaptive.CurrentDownloadBitrate();
            playbackBitrate = adaptive.CurrentPlaybackBitrate();
          }
        } catch (...) {}
        player_log::Write(
            "mediaFailed generation=" + std::to_string(generation) +
            " error=" + std::to_string(static_cast<int>(args.Error())) +
            " hr=" + std::to_string(static_cast<int64_t>(extended)) +
            " httpStatus=" + std::to_string(http) +
            " natural=" + std::to_string(naturalWidth) + "x" +
            std::to_string(naturalHeight) +
            " downloadBitrate=" + std::to_string(downloadBitrate) +
            " playbackBitrate=" + std::to_string(playbackBitrate) +
            " elapsedMs=" +
            std::to_string(player_log::NowMs() - m_loadStartedMs));
      Fail(http == 403 || http == 410 ? "STREAM_URL_EXPIRED"
                                        : "PLAYER_LOAD_ERROR",
             "O player nativo nao conseguiu reproduzir a fonte.", http,
             generation);
      });
  m_stateChanged = session.PlaybackStateChanged(
      winrt::auto_revoke, [this](auto&&, auto&&) {
        if (!IsCurrentSource()) return;
        if (m_player.PlaybackSession().PlaybackState() ==
            MediaPlaybackState::Playing) {
          bool first = false;
          uint64_t generation = 0;
          {
            std::lock_guard lock(m_mutex);
            first = m_loaded && !m_firstPlayingLogged;
            if (first) m_firstPlayingLogged = true;
            generation = m_loadedGeneration;
          }
          if (first) {
            player_log::Write(
                "firstPlaying generation=" + std::to_string(generation) +
                " elapsedMs=" +
                std::to_string(player_log::NowMs() - m_loadStartedMs) +
                " cpuMs=" +
                std::to_string(player_log::ProcessCpuMs() - m_loadCpuMs) +
                " statusEmits=" + std::to_string(m_statusEmitCount) +
                " positionEvents=" + std::to_string(m_positionEventCount));
          }
        }
        UpdateTransportControls();
        EmitStatus();
      });
  m_positionChanged = session.PositionChanged(
      winrt::auto_revoke, [this](auto&&, auto&&) {
        if (!IsCurrentSource()) return;
        m_positionEventCount += 1;
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                       std::chrono::steady_clock::now().time_since_epoch())
                       .count();
        // 50ms position samples keep the karaoke/progress anchor fresh
        // (Davi's request); the SMTC flyout timeline does not need that
        // rate, so it updates at most once a second (0.5.3 CPU).
        if (now - m_lastTransportMs >= 1000) {
          m_lastTransportMs = now;
          UpdateTransportControls();  // flyout timeline follows position
        }
        if (now - m_lastEmitMs >= 50) {
          m_lastEmitMs = now;
          EmitStatus();
        }
      });
  m_durationChanged = session.NaturalDurationChanged(
      winrt::auto_revoke, [this](auto&&, auto&&) {
        if (IsCurrentSource()) EmitStatus();
      });
  m_seekCompleted = session.SeekCompleted(
      winrt::auto_revoke, [this](auto&&, auto&&) {
        if (IsCurrentSource()) EmitStatus();
      });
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
  music.Title(SmtcTitle(title));
  music.Artist(SmtcArtistLine(artist));
  music.AlbumTitle(SmtcAlbumLine(album));
  if (artworkUrl.rfind(L"http", 0) == 0) {
    try {
      updater.Thumbnail(RandomAccessStreamReference::CreateFromUri(
          Uri(artworkUrl)));
    } catch (...) {
      // Artwork is cosmetic; a bad thumbnail URI must not break playback.
    }
  } else {
    // No cover for this track: never keep the previous song's thumbnail.
    updater.Thumbnail(nullptr);
  }
  updater.Update();
}

void PlayerEngine::UpdateTransportControls() {
  if (!m_player) return;
  if (ClipActive()) {
    // Clip mode: SMTC mirrors the native clip clock; buttons still
    // route through Play/Pause/Stop below, which delegate.
    auto web = NativeClipEngine::Instance().State();
    auto controls = m_player.SystemMediaTransportControls();
    if (web.durationMs > 0) {
      SystemMediaTransportControlsTimelineProperties timeline;
      timeline.StartTime(std::chrono::milliseconds(0));
      timeline.EndTime(
          std::chrono::milliseconds(static_cast<int64_t>(web.durationMs)));
      timeline.MinSeekTime(std::chrono::milliseconds(0));
      timeline.MaxSeekTime(
          std::chrono::milliseconds(static_cast<int64_t>(web.durationMs)));
      timeline.Position(
          std::chrono::milliseconds(static_cast<int64_t>(web.positionMs)));
      controls.UpdateTimelineProperties(timeline);
    }
    auto const webStatus = web.playing ? MediaPlaybackStatus::Playing
                           : web.loaded ? MediaPlaybackStatus::Paused
                                        : MediaPlaybackStatus::Changing;
    if (static_cast<int>(webStatus) != m_lastTransportStatus) {
      m_lastTransportStatus = static_cast<int>(webStatus);
      controls.PlaybackStatus(webStatus);
    }
    return;
  }
  if (AudioEngineActive()) {
    // SMTC mirrors the LomaAudioEngine clock through the same
    // MediaPlayer controls object (no source attached): flyout
    // metadata/timeline/buttons keep working, buttons route back
    // through Play/Pause/Stop below.
    auto engine = AudioEngineFacade::Instance().Status();
    auto controls = m_player.SystemMediaTransportControls();
    if (engine.durationMs > 0) {
      SystemMediaTransportControlsTimelineProperties timeline;
      timeline.StartTime(std::chrono::milliseconds(0));
      timeline.EndTime(
          std::chrono::milliseconds(static_cast<int64_t>(engine.durationMs)));
      timeline.MinSeekTime(std::chrono::milliseconds(0));
      timeline.MaxSeekTime(
          std::chrono::milliseconds(static_cast<int64_t>(engine.durationMs)));
      timeline.Position(
          std::chrono::milliseconds(static_cast<int64_t>(engine.positionMs)));
      controls.UpdateTimelineProperties(timeline);
    }
    auto const engineStatus = engine.playing ? MediaPlaybackStatus::Playing
                              : engine.loaded ? MediaPlaybackStatus::Paused
                                              : MediaPlaybackStatus::Changing;
    if (static_cast<int>(engineStatus) != m_lastTransportStatus) {
      m_lastTransportStatus = static_cast<int>(engineStatus);
      controls.PlaybackStatus(engineStatus);
    }
    return;
  }
  auto session = m_player.PlaybackSession();
  auto state = session.PlaybackState();
  auto controls = m_player.SystemMediaTransportControls();
  // Timeline for the volume flyout progress: position/duration of the
  // current track. Only meaningful once a source is loaded.
  auto duration = session.NaturalDuration();
  if (duration.count() > 0) {
    SystemMediaTransportControlsTimelineProperties timeline;
    timeline.StartTime(std::chrono::milliseconds(0));
    timeline.EndTime(duration);
    timeline.MinSeekTime(std::chrono::milliseconds(0));
    timeline.MaxSeekTime(duration);
    timeline.Position(session.Position());
    controls.UpdateTimelineProperties(timeline);
  }
  auto const transportStatus =
      state == MediaPlaybackState::Playing
          ? MediaPlaybackStatus::Playing
          : state == MediaPlaybackState::Paused
                ? MediaPlaybackStatus::Paused
                : state == MediaPlaybackState::Opening ||
                          state == MediaPlaybackState::Buffering
                      ? MediaPlaybackStatus::Changing
                      : MediaPlaybackStatus::Stopped;
  // Status only on change: UpdateTransportControls also runs for
  // the 1s timeline, and re-sending the same PlaybackStatus is a
  // needless SMTC round-trip every second.
  if (static_cast<int>(transportStatus) != m_lastTransportStatus) {
    m_lastTransportStatus = static_cast<int>(transportStatus);
    controls.PlaybackStatus(transportStatus);
  }
}

void PlayerEngine::Fail(std::string code, std::string message, int httpStatus,
                        uint64_t generation) {
  // Snapshot before m_mutex: RecentLines takes the log ring mutex,
  // and callers log the failure stage right before Fail(), so the
  // snapshot carries mediaFailed/adaptiveFailed/loadException even
  // after the ring rolls over. Discarded if this Fail is stale.
  std::string failureLog = player_log::RecentLines();
  {
    std::lock_guard lock(m_mutex);
    if (generation != 0 && generation != m_generation) return;  // stale
    m_loaded = false;
    m_loadedSource = nullptr;
    m_errorCode = std::move(code);
    m_error = std::move(message);
    m_httpStatus = httpStatus;
    m_lastFailureLog = std::move(failureLog);
  }
  m_loadCv.notify_all();
  UpdateTransportControls();
  bool suppress = false;
  {
    std::lock_guard lock(m_mutex);
    suppress = m_fallbackPending && generation == m_generation;
  }
  if (!suppress) EmitStatus();
}

void PlayerEngine::EmitStatus(bool didJustFinish) {
  auto status = StatusJson(didJustFinish);
  std::function<void(std::string)> callback;
  {
    std::lock_guard lock(m_mutex);
    // Play/Pause/Seek commands and the corresponding MediaPlayer events can
    // describe the exact same state. Do not bridge/render duplicates.
    if (!didJustFinish && status == m_lastEmittedStatus) return;
    m_lastEmittedStatus = status;
    m_statusEmitCount += 1;
    callback = m_onStatus;
  }
  if (callback) callback(std::move(status));
}

std::string PlayerEngine::StatusJson(bool didJustFinish) {
  EnsurePlayer();
  if (ClipActive()) return ClipStatusJson(didJustFinish);
  if (AudioEngineActive()) return EngineStatusJson(didJustFinish);
  if (lomatunes_identity::IsTesting()) {
    // No engine track: report the engine state (a retained load
    // failure keeps its diagnostic), never the MediaPlayer
    // session, which is disabled for audio in Testing.
    if (!AudioEngineFacade::Instance().Status().error.empty())
      return EngineStatusJson(didJustFinish);
    return EngineNotLoadedJson();
  }
  auto session = m_player.PlaybackSession();
  auto state = session.PlaybackState();
  bool loaded;
  std::string error, code, mediaType, lastFailureLog;
  int http;
  int nativeError = -1;
  int64_t nativeHr = 0;
  int adaptiveStatus = -1;
  uint64_t generation = 0;
  bool pending = false;
  {
    std::lock_guard lock(m_mutex);
    loaded = m_loaded && m_loadedGeneration == m_generation;
    // A failed first transport attempt is not a user-visible failure while
    // the fallback attempt is still loading.
    error = m_fallbackPending ? std::string{} : m_error;
    code = m_fallbackPending ? std::string{} : m_errorCode;
    http = m_fallbackPending ? 0 : m_httpStatus;
    if (!error.empty()) {
      nativeError = m_nativeError;
      nativeHr = m_nativeHr;
      adaptiveStatus = m_adaptiveStatus;
      lastFailureLog = m_lastFailureLog;
    }
    mediaType = m_mediaType;
    generation = m_clientGeneration ? m_clientGeneration : m_generation;
    pending = !m_uri.empty() && m_pendingGeneration == m_generation &&
              m_pendingSource != nullptr;
  }
  // Position/duration from a superseded source must never leak into the
  // loading state of the next track.
  auto positionMs = loaded
      ? std::chrono::duration_cast<std::chrono::milliseconds>(
            session.Position()).count()
      : 0;
  auto durationMs = loaded
      ? std::chrono::duration_cast<std::chrono::milliseconds>(
            session.NaturalDuration()).count()
      : 0;
  std::ostringstream out;
  bool loading = !loaded && error.empty() && pending;
  out << "{\"isLoaded\":" << (loaded ? "true" : "false")
      << ",\"isPlaying\":"
      << (loaded && state == MediaPlaybackState::Playing ? "true" : "false")
      << ",\"isLoading\":" << (loading ? "true" : "false")
      << ",\"generation\":" << generation
      << ",\"isBuffering\":"
      << ((loaded || pending) &&
                  (state == MediaPlaybackState::Buffering ||
                   state == MediaPlaybackState::Opening)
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
  if (!error.empty() || mediaType == "video") {
    out << ",\"nativeLog\":\"" << JsonEscape(player_log::RecentLines())
        << "\"";
  }
  if (!error.empty()) {
    out << ",\"error\":\"" << JsonEscape(error) << "\""
        << ",\"errorCode\":\"" << JsonEscape(code) << "\""
        << ",\"nativeError\":" << nativeError
        << ",\"nativeHr\":" << nativeHr
        << ",\"adaptiveStatus\":" << adaptiveStatus
        << ",\"lastFailureLog\":\"" << JsonEscape(lastFailureLog) << "\"";
  } else {
    out << ",\"error\":null,\"errorCode\":null";
  }
  out << "}";
  return out.str();
}

IAsyncOperation<winrt::hstring> PlayerEngine::LoadAsync(
    std::string requestJson, uint64_t opSequence) {
  // One load at a time on the single MediaPlayer. A superseded
  // load is cancelled by generation and returns from its wait;
  // this bounded wait prevents detached retry threads from
  // concurrently setting/closing sources (0.5.6 incident).
  bool expectedBusy = false;
  // Atomic (not mutex): coroutine continuations may resume on a
  // different thread, where unlocking a std::mutex is UB.
  struct LoadBusyGuard {
    std::atomic<bool>& busy;
    bool armed = false;
    ~LoadBusyGuard() { if (armed) busy = false; }
  };
  LoadBusyGuard loadGuard{m_loadBusy};
  // Generation claimed at entry, before any wait: this load's
  // identity for its whole life. Branches below assign it
  // instead of bumping again -- a queued load that bumped
  // after acquiring busy resurrected itself over an unload /
  // newer load that had already superseded it (ghost clip).
  // A stale opSequence (worker thread started after a later
  // load/unload already claimed) never touches state at all.
  uint64_t entryGeneration = 0;
  uint64_t previousGeneration = 0;
  bool staleOp = false;
  {
    std::lock_guard<std::mutex> lock(m_mutex);
    staleOp = opSequence != 0 && opSequence < m_latestOpSequence;
    if (!staleOp) {
      if (opSequence != 0) m_latestOpSequence = opSequence;
      previousGeneration = m_generation;
      entryGeneration = ++m_generation;
    }
  }
  if (staleOp) {
    player_log::Write("load_rejected reason=stale-op-sequence");
    co_return winrt::to_hstring(StatusJson());
  }
  // Cancel incumbent before waiting, else it runs to timeout:
  // generation bump wakes MediaPlayer waits, CancelPendingLoad
  // wakes a parked native clip load (it has its own wait).
  m_loadCv.notify_all();
  NativeClipEngine::Instance().CancelPendingLoad();
  bool acquired = false;
  for (int i = 0; i < 300; ++i) {
    expectedBusy = false;
    if (m_loadBusy.compare_exchange_strong(expectedBusy, true)) {
      acquired = true;
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  if (!acquired) {
    player_log::Write("load_rejected reason=busy");
    co_return winrt::hstring(
        L"{\"error\":\"PLAYER_BUSY\",\"errorMessage\":\"Player ocupado.\"}");
  }
  loadGuard.armed = true;
  {
    // Superseded/unloaded while queued: return the current
    // (newer) status without touching player or state.
    bool supersededQueued = false;
    {
      std::lock_guard<std::mutex> lock(m_mutex);
      supersededQueued = entryGeneration != m_generation;
    }
    if (supersededQueued) {
      player_log::Write("load_cancelled reason=superseded-while-queued");
      co_return winrt::to_hstring(StatusJson());
    }
  }
  // Revalidation for every branch below: the queue check above
  // is not enough, because a newer load/unload claims a fresh
  // generation while this branch parses/builds its request --
  // and Unload does not wait for the busy guard. Each branch
  // re-checks entryGeneration before mutating shared state or
  // starting its native load, so a superseded branch never
  // clobbers the newer operation's state or sounds as a ghost.
  auto const supersededEntry = [this, entryGeneration] {
    std::lock_guard lock(m_mutex);
    return entryGeneration != m_generation;
  };
  EnsurePlayer();
  JsonObject request;
  try {
    request = JsonObject::Parse(winrt::to_hstring(requestJson));
  } catch (...) {
    Fail("PLAYER_INVALID_REQUEST", "Requisicao de reproducao invalida.", 0,
         entryGeneration);
    co_return winrt::to_hstring(StatusJson());
  }
  auto uriText = GetString(request, L"uri");
  auto mediaType = GetString(request, L"mediaType");
  if (mediaType.empty()) mediaType = "audio";
  bool shouldPlay = GetBool(request, L"shouldPlay", true);
  double positionMs = GetNumber(request, L"positionMs", -1);
  auto clientGeneration = static_cast<uint64_t>(
      std::max(0.0, GetNumber(request, L"generation", 0)));

  if (mediaType != "video" &&
      (lomatunes_identity::IsTesting() ||
       GetBool(request, L"audioEngine", false))) {
    // Anything that is not the native clip is audio: in Testing
    // it goes to LomaAudioEngine even if mediaType is missing or
    // unexpected, so no load shape reaches MediaPlayer audio.
    // LomaAudioEngine is the ONLY audio mechanism in Testing
    // (Davi override): MediaPlayer audio below is inaccessible in
    // the Testing identity, there is no fallback, and failures
    // surface with structured diagnostics. In the main app the
    // engine stays unavailable and MediaPlayer is untouched.
    if (!lomatunes_identity::IsTesting()) {
      std::ostringstream out;
      out << "{\"isLoaded\":false,\"isPlaying\":false,\"isLoading\":false"
          << ",\"generation\":" << clientGeneration
          << ",\"mediaType\":\"audio\",\"audioEngine\":true"
          << ",\"error\":\"Motor de audio indisponivel neste build.\""
          << ",\"errorCode\":\"AUDIO_ENGINE_UNAVAILABLE\""
          << ",\"diagnostic\":{\"engine\":\"loma-audio-engine\""
          << ",\"stage\":\"identity\",\"code\":\"AUDIO_ENGINE_UNAVAILABLE\""
          << ",\"nativeCode\":0,\"generation\":" << clientGeneration
          << "}}";
      co_return winrt::to_hstring(out.str());
    }
    if (supersededEntry()) {
      player_log::Write("load_cancelled reason=superseded-engine-branch");
      co_return winrt::to_hstring(StatusJson());
    }
    if (ClipActive()) {
      NativeClipEngine::Instance().Unload();
    }
    try { m_player.Pause(); } catch (...) {}
    try { m_player.Source(nullptr); } catch (...) {}
    AudioEngineLoadRequest engineRequest;
    engineRequest.trackId = GetString(request, L"trackId");
    if (engineRequest.trackId.empty())
      engineRequest.trackId = GetString(request, L"id");
    engineRequest.uri = uriText;
    engineRequest.positionMs = positionMs >= 0 ? positionMs : 0;
    engineRequest.durationMs =
        std::max(0.0, GetNumber(request, L"durationMs", 0));
    engineRequest.volume = std::clamp(
        GetNumber(request, L"volume", m_player.Volume()), 0.0, 1.0);
    engineRequest.muted = GetBool(request, L"muted", m_player.IsMuted());
    engineRequest.shouldPlay = shouldPlay;
    engineRequest.generation = clientGeneration;
    if (request.HasKey(L"headers") &&
        request.GetNamedValue(L"headers").ValueType() ==
            JsonValueType::Object) {
      for (auto const& pair : request.GetNamedObject(L"headers")) {
        if (pair.Value().ValueType() == JsonValueType::String) {
          engineRequest.headers.emplace_back(
              Narrow(pair.Key()),
              Narrow(pair.Value().GetString()));
        }
      }
    }
    {
      bool supersededState = false;
      {
        std::lock_guard lock(m_mutex);
        // Superseded while building the engine request: the
        // newer operation owns state; mutate nothing.
        supersededState = entryGeneration != m_generation;
        if (!supersededState) {
          m_clientGeneration = clientGeneration;
          m_mediaType = mediaType;
          m_shouldPlay = shouldPlay;
          m_uri = uriText;
          m_loaded = false;
          m_loadedSource = nullptr;
          m_pendingSource = nullptr;
          m_endedGeneration = 0;
          m_clipActive = false;
          m_audioEngineActive = true;
          m_error.clear();
          m_errorCode.clear();
          m_lastEmittedStatus.clear();
        }
      }
      if (supersededState) {
        player_log::Write("load_cancelled reason=superseded-engine-state");
        co_return winrt::to_hstring(StatusJson());
      }
    }
    m_player.Volume(engineRequest.volume);
    m_player.IsMuted(engineRequest.muted);
    ApplyMetadata(Widen(GetString(request, L"title")),
                  Widen(GetString(request, L"artist")),
                  Widen(GetString(request, L"album")),
                  Widen(GetString(request, L"artworkUrl")));
    if (supersededEntry()) {
      player_log::Write("load_cancelled reason=superseded-before-engine-load");
      co_return winrt::to_hstring(StatusJson());
    }
    // Blocking bounded prebuffer on this load worker thread.
    auto engineStatus = AudioEngineFacade::Instance().Load(engineRequest);
    {
      bool supersededEngine = false;
      {
        std::lock_guard lock(m_mutex);
        supersededEngine = entryGeneration != m_generation;
      }
      if (supersededEngine) {
        // The engine really loaded this track while a newer
        // load/unload superseded it (unload does not wait for
        // the busy guard): stop it, or it plays as a ghost
        // behind the newer operation. A queued newer load
        // loads its own source after this returns.
        AudioEngineFacade::Instance().Unload();
        co_return winrt::to_hstring(StatusJson());
      }
    }
    if (!engineStatus.error.empty()) {
      {
        std::lock_guard lock(m_mutex);
        if (entryGeneration == m_generation) {
          m_audioEngineActive = false;
          m_loaded = false;
          m_error = engineStatus.error;
          m_errorCode = engineStatus.errorCode;
        }
      }
      // Return the engine status (with AUDIO_ENGINE_* code and
      // diagnostic) so JS surfaces the real failure; there is no
      // fallback player in Testing. Outside m_mutex:
      // EngineStatusJson takes it.
      co_return winrt::to_hstring(EngineStatusJson());
    }
    {
      std::lock_guard lock(m_mutex);
      if (entryGeneration == m_generation) m_loaded = true;
    }
    UpdateTransportControls();
    EmitStatus();
    co_return winrt::to_hstring(EngineStatusJson());
  }
  if (mediaType == "video") {
    // Clip, Davi's design: image on the native
    // MediaPlayerElement (muted), audio on LomaAudioEngine,
    // synchronised by NativeClipEngine. One attempt, bounded
    // wait, error status on failure so JS restores studio
    // audio. The SMTC MediaPlayer is paused/detached first.
    if (supersededEntry()) {
      player_log::Write("load_cancelled reason=superseded-video-branch");
      co_return winrt::to_hstring(StatusJson());
    }
    std::vector<std::pair<std::wstring, std::wstring>> clipHeaders;
    if (request.HasKey(L"headers") &&
        request.GetNamedValue(L"headers").ValueType() ==
            JsonValueType::Object) {
      for (auto const& pair : request.GetNamedObject(L"headers")) {
        if (pair.Value().ValueType() == JsonValueType::String) {
          std::wstring name(pair.Key().c_str());
          std::wstring lower = name;
          std::transform(lower.begin(), lower.end(), lower.begin(),
                         [](wchar_t c) { return std::towlower(c); });
          if (lower == L"user-agent" || lower == L"referer" ||
              lower == L"origin") {
            clipHeaders.emplace_back(name, pair.Value().GetString().c_str());
          }
        }
      }
    }
    // Separate AVC/AAC signed sides (137 image / 140 audio).
    // The extraction still builds a local MPD for identity;
    // the native route consumes the sides directly, no join.
    // Headers per side, allowlisted; never logged.
    std::string dashVideoUri = GetString(request, L"dashVideoUrl");
    std::string dashAudioUri = GetString(request, L"dashAudioUrl");
    auto parseSideHeaders = [&request](const wchar_t* key) {
      std::vector<std::pair<std::wstring, std::wstring>> sideHeaders;
      if (request.HasKey(key) &&
          request.GetNamedValue(key).ValueType() ==
              JsonValueType::Object) {
        for (auto const& pair : request.GetNamedObject(key)) {
          if (pair.Value().ValueType() == JsonValueType::String) {
            std::wstring name(pair.Key().c_str());
            std::wstring lower = name;
            std::transform(lower.begin(), lower.end(), lower.begin(),
                           [](wchar_t c) { return std::towlower(c); });
            if (lower == L"user-agent" || lower == L"referer" ||
                lower == L"origin") {
              sideHeaders.emplace_back(
                  name, pair.Value().GetString().c_str());
            }
          }
        }
      }
      return sideHeaders;
    };
    auto dashVideoHeaders = parseSideHeaders(L"dashVideoHeaders");
    auto dashAudioHeaders = parseSideHeaders(L"dashAudioHeaders");
    bool const dashClip = !dashVideoUri.empty() && !dashAudioUri.empty();
    auto clipMime = GetString(request, L"mimeType");
    auto clipProtocol = GetString(request, L"protocol");
    auto clipExt = GetString(request, L"ext");
    std::transform(clipExt.begin(), clipExt.end(), clipExt.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    if (!clipExt.empty() && clipExt.front() == '.') clipExt.erase(0, 1);
    // H.264 MP4 only for the Windows clip image leg: a WebM/
    // other container, a known non-MP4 extension, or known
    // non-AVC codecs are rejected here with a specific code
    // instead of a Media Foundation decode failure later.
    // Unknown metadata is allowed through: signed googlevideo
    // MP4 URLs carry no extension.
    std::string clipPath = uriText.substr(0, uriText.find_first_of("?#"));
    std::transform(clipPath.begin(), clipPath.end(), clipPath.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    auto const pathEnds = [&clipPath](const char* suffix) {
      std::string tail(suffix);
      return clipPath.size() >= tail.size() &&
             clipPath.compare(clipPath.size() - tail.size(), tail.size(),
                             tail) == 0;
    };
    // HLS/remote manifests stay rejected; separate sides are
    // approved only as the extraction's own 137/140 pair.
    bool const incompatibleVideo =
        Contains(clipProtocol, "m3u8") || Contains(clipProtocol, "hls") ||
        (!dashClip && (Contains(clipProtocol, "dash") ||
                       Contains(clipMime, "dash+xml") ||
                       pathEnds(".mpd") ||
                       (!clipExt.empty() && clipExt != "mp4"))) ||
        Contains(clipMime, "mpegurl") || Contains(clipMime, "webm") ||
        pathEnds(".m3u8") || pathEnds(".webm") ||
        pathEnds(".mkv") || pathEnds(".mov") || pathEnds(".avi") ||
        (Contains(clipMime, "codecs") && !Contains(clipMime, "avc1") &&
         !Contains(clipMime, "avc3")) ||
        Contains(clipMime, "opus") || Contains(clipMime, "vorbis");
    // Flip to clip: the audio engine must not sound under
    // video. Unload it BEFORE the state block below clears
    // m_audioEngineActive: checking AudioEngineActive() after
    // that clear was dead code, so the facade kept playing
    // under the clip as a ghost. A newer load queues behind
    // this load's busy guard, so this cannot unload its track.
    if (supersededEntry()) {
      player_log::Write("load_cancelled reason=superseded-video-state");
      co_return winrt::to_hstring(StatusJson());
    }
    if (AudioEngineActive()) {
      AudioEngineFacade::Instance().Unload();
      std::lock_guard lock(m_mutex);
      if (entryGeneration == m_generation) m_audioEngineActive = false;
    }
    {
      bool supersededState = false;
      {
        std::lock_guard lock(m_mutex);
        // Superseded while validating the clip request: the
        // newer operation owns state; mutate nothing.
        supersededState = entryGeneration != m_generation;
        if (!supersededState) {
          m_clientGeneration = clientGeneration;
          m_mediaType = mediaType;
          m_shouldPlay = shouldPlay;
          m_uri = uriText;
          m_loaded = false;
          m_loadedSource = nullptr;
          m_pendingSource = nullptr;
          m_endedGeneration = 0;
          m_clipActive = true;
          m_audioEngineActive = false;
          m_error.clear();
          m_errorCode.clear();
          m_lastEmittedStatus.clear();
        }
      }
      if (supersededState) {
        player_log::Write("load_cancelled reason=superseded-video-state");
        co_return winrt::to_hstring(StatusJson());
      }
    }
    try { m_player.Pause(); } catch (...) {}
    try { m_player.Source(nullptr); } catch (...) {}
    ApplyMetadata(Widen(GetString(request, L"title")),
                  Widen(GetString(request, L"artist")),
                  Widen(GetString(request, L"album")),
                  Widen(GetString(request, L"artworkUrl")));
    double clipVolume = std::clamp(
        GetNumber(request, L"volume", m_player.Volume()), 0.0, 1.0);
    bool clipMuted = GetBool(request, L"muted", m_player.IsMuted());
    double clipRate =
        std::clamp(GetNumber(request, L"rate", 1.0), 0.25, 4.0);
    m_player.Volume(clipVolume);
    m_player.IsMuted(clipMuted);
    if (supersededEntry()) {
      // No ReportError/native Load from a superseded branch:
      // either would clobber the newer operation's clip state.
      player_log::Write("load_cancelled reason=superseded-before-clip-load");
      co_return winrt::to_hstring(StatusJson());
    }
    if (uriText.empty()) {
      NativeClipEngine::Instance().ReportError(
          "STREAM_INVALID_MEDIA_URL",
          "A extracao nao retornou URL de midia.");
      co_return winrt::to_hstring(ClipStatusJson());
    }
    if (incompatibleVideo) {
      player_log::Write("nativeclip load rejected code="
                        "STREAM_INCOMPATIBLE_FORMAT");
      NativeClipEngine::Instance().ReportError(
          "STREAM_INCOMPATIBLE_FORMAT",
          "O videoclipe precisa ser MP4 progressivo no Windows.");
      co_return winrt::to_hstring(ClipStatusJson());
    }
    NativeClipLoadRequest clipRequest;
    // DASH pair: 137 image / 140 audio. Progressive/local:
    // the same file feeds both legs (image muted native,
    // audio decoded by LomaAudioEngine).
    clipRequest.videoUri = dashClip ? dashVideoUri : uriText;
    clipRequest.audioUri = dashClip ? dashAudioUri : uriText;
    clipRequest.videoHeaders =
        dashClip ? dashVideoHeaders : clipHeaders;
    clipRequest.audioHeaders =
        dashClip ? dashAudioHeaders : clipHeaders;
    clipRequest.trackId = GetString(request, L"trackId");
    clipRequest.positionMs = positionMs >= 0 ? positionMs : 0;
    clipRequest.durationMs =
        std::max(0.0, GetNumber(request, L"durationMs", 0));
    clipRequest.volume = clipVolume;
    clipRequest.muted = clipMuted;
    clipRequest.shouldPlay = shouldPlay;
    clipRequest.rate = clipRate;
    clipRequest.generation = clientGeneration;
    auto web = NativeClipEngine::Instance().Load(
        std::move(clipRequest));
    {
      bool supersededWeb = false;
      {
        std::lock_guard lock(m_mutex);
        supersededWeb = entryGeneration != m_generation;
        if (!supersededWeb) m_loaded = web.loaded;
      }
      if (supersededWeb) {
        // Superseded/unloaded during the clip load: the newer
        // operation owns state and status; emit nothing ghost.
        // Unload the clip too -- it may have completed after the
        // superseding unload already ran, and a queued newer
        // load loads its own source after this returns.
        NativeClipEngine::Instance().Unload();
        co_return winrt::to_hstring(StatusJson());
      }
      std::lock_guard lock(m_mutex);
      if (!web.error.empty() && entryGeneration == m_generation) {
        m_error = web.error;
        m_errorCode = web.errorCode;
        m_httpStatus = web.httpStatus;
      }
    }
    UpdateTransportControls();
    EmitStatus();
    co_return winrt::to_hstring(ClipStatusJson());
  }
  // Audio load: any clip still on the native surface stops, so
  // flip-back never leaves two clocks running.
  if (supersededEntry()) {
    player_log::Write("load_cancelled reason=superseded-audio-branch");
    co_return winrt::to_hstring(StatusJson());
  }
  if (ClipActive()) {
    NativeClipEngine::Instance().Unload();
    std::lock_guard lock(m_mutex);
    if (entryGeneration == m_generation) m_clipActive = false;
  }
  if (AudioEngineActive()) {
    AudioEngineFacade::Instance().Unload();
    std::lock_guard lock(m_mutex);
    if (entryGeneration == m_generation) m_audioEngineActive = false;
  }
  uint64_t generation = entryGeneration;
  bool sameLoadedSource = false;
  bool supersededState = false;
  AdaptiveMediaSource supersededAdaptive{nullptr};
  {
    std::lock_guard lock(m_mutex);
    // Superseded while stopping the other engines: the newer
    // operation owns state; mutate nothing below.
    supersededState = entryGeneration != m_generation;
    // Same source already loaded (e.g. audio->video toggle landing on the
    // same stream): seek in place, no reload, no position jump. Do the
    // MediaPlayer calls after releasing m_mutex: Play/Position can raise
    // events synchronously, and StatusJson also takes m_mutex.
    sameLoadedSource = !supersededState && m_loaded &&
                       m_loadedGeneration == previousGeneration &&
                       m_loadedSource && m_uri == uriText && !uriText.empty();
    if (supersededState) {
      // No mutation: generation stays entryGeneration only so
      // the log line below names this cancelled load.
    } else if (sameLoadedSource) {
      m_mediaType = mediaType;
      m_shouldPlay = shouldPlay;
      m_clientGeneration = clientGeneration;
      generation = entryGeneration;
      m_loadedGeneration = entryGeneration;
      if (m_endedGeneration == previousGeneration)
        m_endedGeneration = entryGeneration;
    } else {
      generation = entryGeneration;
      m_pendingGeneration = generation;
      m_clientGeneration = clientGeneration;
      m_loadStartedMs = player_log::NowMs();
      m_loadCpuMs = player_log::ProcessCpuMs();
      m_firstPlayingLogged = false;
      if (m_rangeState) m_rangeState->Cancel();
      m_rangeState.reset();
      supersededAdaptive = m_adaptiveSource;
      m_adaptiveSource = nullptr;
      m_uri = uriText;
      m_mediaType = mediaType;
      m_shouldPlay = shouldPlay;
      m_pendingPositionMs = positionMs;
      m_loaded = false;
      m_endedGeneration = 0;
      m_pendingSource = nullptr;
      m_loadedSource = nullptr;
      m_lastEmittedStatus.clear();
      m_error.clear();
      m_errorCode.clear();
      m_httpStatus = 0;
      m_nativeError = -1;
      m_nativeHr = 0;
      m_adaptiveStatus = -1;
      m_lastFailureLog.clear();
      m_downloadFailureCount = 0;
    }
  }
  if (supersededState) {
    player_log::Write("load_cancelled reason=superseded-audio-state");
    co_return winrt::to_hstring(StatusJson());
  }
  if (supersededAdaptive) {
    m_downloadFailed.revoke();
    supersededAdaptive.Close();
  }
  m_loadCv.notify_all();
  player_log::Write("load_begin generation=" + std::to_string(generation) +
                    " mediaType=" + mediaType +
                    " sameSource=" + (sameLoadedSource ? "true" : "false"));
  if (sameLoadedSource) {
    if (supersededEntry()) {
      player_log::Write("load_cancelled reason=superseded-same-source");
      co_return winrt::to_hstring(StatusJson());
    }
    // Same stream, new presentation (audio<->video toggle, retry): the
    // SMTC flyout must still get this load's title/artist/album/cover.
    ApplyMetadata(Widen(GetString(request, L"title")),
                  Widen(GetString(request, L"artist")),
                  Widen(GetString(request, L"album")),
                  Widen(GetString(request, L"artworkUrl")));
    if (positionMs >= 0) {
      m_player.PlaybackSession().Position(
          std::chrono::milliseconds(static_cast<int64_t>(positionMs)));
      auto durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            m_player.PlaybackSession().NaturalDuration())
                            .count();
      if (durationMs <= 0 || positionMs < durationMs - 350) {
        std::lock_guard lock(m_mutex);
        if (m_endedGeneration == generation) m_endedGeneration = 0;
      }
    }
    bool ended = false;
    {
      std::lock_guard lock(m_mutex);
      ended = m_endedGeneration == generation;
      if (ended) m_shouldPlay = false;
    }
    if (shouldPlay && !ended) m_player.Play(); else m_player.Pause();
    EmitStatus(ended && shouldPlay);  // re-report the end, never restart
    co_return winrt::to_hstring(StatusJson(ended && shouldPlay));
  }
  if (uriText.empty()) {
    Fail("STREAM_INVALID_MEDIA_URL", "A extracao nao retornou URL de midia.", 0, generation);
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
  bool adaptive = Contains(protocol, "m3u8") || Contains(protocol, "hls") ||
                  Contains(protocol, "dash") || Contains(mime, "mpegurl") ||
                  Contains(uriText, ".m3u8") || Contains(mime, "dash+xml") ||
                  Contains(uriText, ".mpd");
  bool windowsPath = uriText.size() >= 3 &&
      std::isalpha(static_cast<unsigned char>(uriText[0])) &&
      uriText[1] == ':' && (uriText[2] == '\\' || uriText[2] == '/');
  bool localFile = StartsWith(uriText, "file://") ||
                   StartsWith(uriText, "file:") || windowsPath ||
                   StartsWith(uriText, "\\\\");
  // Progressive HTTP has two transports, tried in this order:
  // 1. MediaSource::CreateFromUri — Media Foundation's own HTTP source,
  //    the closest equivalent to Android's ExoPlayer path (range,
  //    redirects, fragmented MP4 and buffering handled by the platform).
  //    Signed googlevideo URLs do not need the yt-dlp headers.
  // 2. HttpRangeStream with the exact yt-dlp headers, for sources that
  //    reject the platform request (403/format) or need Referer/UA.
  // The custom stream was previously the ONLY path and had never been
  // proven with real playback; a failure there meant no music at all.
  std::vector<std::string> modes;
  if (localFile || adaptive || headers.empty()) {
    modes.push_back("primary");
  } else {
    modes.push_back("direct-uri");
    modes.push_back("range-headers");
  }
  auto resetForFallback = [&]() {
    AdaptiveMediaSource staleAdaptive{nullptr};
    {
      std::lock_guard lock(m_mutex);
      if (generation != m_generation) return;
      if (m_rangeState) m_rangeState->Cancel();
      m_rangeState.reset();
      staleAdaptive = m_adaptiveSource;
      m_adaptiveSource = nullptr;
      m_pendingSource = nullptr;
      m_loadedSource = nullptr;
      m_loaded = false;
      m_pendingPositionMs = positionMs;
      m_error.clear();
      m_errorCode.clear();
      m_httpStatus = 0;
      // The next attempt must not inherit attempt 1's native detail.
      m_nativeError = -1;
      m_nativeHr = 0;
      m_adaptiveStatus = -1;
      m_lastEmittedStatus.clear();
    }
    m_downloadFailed.revoke();
    try { m_player.Pause(); } catch (...) {}
    try { m_player.Source(nullptr); } catch (...) {}
    if (staleAdaptive) staleAdaptive.Close();
  };
  for (size_t attempt = 0; attempt < modes.size(); ++attempt) {
    const std::string mode = modes[attempt];
    const bool lastAttempt = attempt + 1 == modes.size();
    // Revalidate before each attempt creates/sets a native
    // source: a fallback attempt must not resurrect a load a
    // newer operation already superseded.
    if (supersededEntry()) {
      player_log::Write("load_cancelled reason=superseded-before-attempt");
      co_return winrt::to_hstring(StatusJson());
    }
    {
      std::lock_guard lock(m_mutex);
      if (generation == m_generation) m_fallbackPending = !lastAttempt;
    }
    try {
      MediaSource source{nullptr};
      if (localFile) {
        auto path = windowsPath || StartsWith(uriText, "\\\\")
            ? Widen(uriText)
            : std::wstring(Uri(Widen(uriText)).Path());
        // file:///C:/... yields /C:/...; StorageFile wants C:\\...
        if (path.size() >= 3 && path[0] == L'/' && path[2] == L':') {
          path.erase(path.begin());
        }
        auto file = co_await StorageFile::GetFileFromPathAsync(path);
        source = MediaSource::CreateFromStorageFile(file);
      } else if (adaptive) {
        // HLS/DASH: AdaptiveMediaSource takes an HttpClient, so yt-dlp
        // headers ride on manifest and segment requests.
        HttpClient client;
        for (auto const& [name, value] : headers) {
          client.DefaultRequestHeaders().TryAppendWithoutValidation(name, value);
        }
        auto result = co_await CreateAdaptiveWithTimeout(
            Uri(Widen(uriText)), client,
            mediaType == "video" ? 8000 : 15000);
        if (result.Status() != AdaptiveMediaSourceCreationStatus::Success) {
          player_log::Write(
              "adaptiveFailed generation=" + std::to_string(generation) +
              " status=" + std::to_string(static_cast<int>(result.Status())) +
              " hr=" + std::to_string(static_cast<int64_t>(
                           static_cast<uint32_t>(result.ExtendedError()))));
          {
            std::lock_guard lock(m_mutex);
            if (generation == m_generation) {
              m_adaptiveStatus = static_cast<int>(result.Status());
              m_nativeHr = static_cast<int64_t>(
                  static_cast<uint32_t>(result.ExtendedError()));
            }
          }
          Fail("PLAYER_LOAD_ERROR",
               "Nao foi possivel abrir o stream adaptativo (HLS/DASH).", 0,
               generation);
          co_return winrt::to_hstring(StatusJson());
        }
        {
          // DesiredLiveOffset only for a genuinely live/DVR
          // manifest: opening at the live edge makes MediaPlayer
          // report MediaEnded immediately and the queue skips to
          // the next song, so a large offset opens at the start of
          // the DVR window and the pending aligned position is
          // applied on MediaOpened. On a VOD clip manifest (Davi
          // 0.5.3: HLS bitrates fine, then a 30s load timeout) the
          // 24h offset is meaningless and can stall the open
          // waiting for a live edge that does not exist, so it is
          // gated on IsLive() and the value is logged either way.
          bool isLive = false;
          try {
            isLive = result.MediaSource().IsLive();
          } catch (...) {}
          player_log::Write(
              "adaptiveLive generation=" + std::to_string(generation) +
              " isLive=" + (isLive ? "1" : "0"));
          if (isLive) {
            try {
              result.MediaSource().DesiredLiveOffset(std::chrono::hours(24));
            } catch (winrt::hresult_error const& error) {
              player_log::Write("adaptiveSetterFailed name=DesiredLiveOffset hr=" +
                                std::to_string(static_cast<int64_t>(error.code())));
            } catch (...) {
              player_log::Write("adaptiveSetterFailed name=DesiredLiveOffset unknown");
            }
          }
          // Segment/manifest download failures are otherwise
          // invisible until the load timeout: log the safe shape
          // only (resource type, HTTP status, extended error).
          // Never the resource URI, headers or signed query.
          try {
            m_downloadFailed.revoke();
            uint64_t const downloadGeneration = generation;
            m_downloadFailed = result.MediaSource().DownloadFailed(
                winrt::auto_revoke,
                [this, downloadGeneration](
                    AdaptiveMediaSource const&,
                    AdaptiveMediaSourceDownloadFailedEventArgs const& args) {
                  int httpStatus = 0;
                  try {
                    if (auto response = args.HttpResponseMessage()) {
                      httpStatus =
                          static_cast<int>(response.StatusCode());
                    }
                  } catch (...) {}
                  int resourceType = -1;
                  int64_t extendedError = 0;
                  try {
                    resourceType =
                        static_cast<int>(args.ResourceType());
                    extendedError = static_cast<int64_t>(
                        static_cast<uint32_t>(args.ExtendedError()));
                  } catch (...) {}
                  int const failures = ++m_downloadFailureCount;
                  if (failures <= 3) {
                    player_log::Write(
                        "adaptiveDownloadFailed generation=" +
                        std::to_string(downloadGeneration) +
                        " count=" + std::to_string(failures) +
                        " resourceType=" + std::to_string(resourceType) +
                        " httpStatus=" + std::to_string(httpStatus) +
                        " hr=" + std::to_string(extendedError));
                  }
                  // Fail fast on a burst: 0.5.6 logged repeated
                  // MF_E_INVALID_STREAM_DATA then burned ~50s CPU
                  // before timeout, and JS retried twice more.
                  if (failures == 3) {
                    Fail("PLAYER_LOAD_ERROR",
                         "O stream de video falhou ao baixar segmentos.",
                         httpStatus, downloadGeneration);
                  }
                });
          } catch (...) {
            player_log::Write("adaptiveDownloadFailed subscribe failed");
          }
          // Bitrate selection, from the manifest's own list.
          // InitialBitrate must be one of AvailableBitrates: Davi's
          // 0.5.1 log proved a round 1400000 (not in
          // 191880,643977,798755,2513631,5160587) throws E_INVALIDARG
          // (-2147024809), so no initial variant was pinned and the
          // source could start on the highest (1440p, likely VP9/AV1)
          // variant -- mediaFailed error=4 (SourceNotSupported)
          // hr=3222091467 (MF_E_INVALID_STREAM_DATA) 6.1s later.
          // Cap adaptation below the VP9 720p variant: measured on a
          // real clip manifest, AVC runs 480p=1.35Mbps / 720p=2.56Mbps
          // while VP9 720p is 2.24Mbps, so a 2.5Mbps cap still allowed
          // adaptation onto VP9 -- gray surface on PCs without the VP9
          // extension, audio running. 1.4Mbps keeps the clip on the
          // AVC 480p variant (image over resolution) until a muxed AVC
          // MP4 is available from another client.
          // Choose the highest available bitrate at or below the cap
          // as the exact InitialBitrate; if every variant is above
          // the cap, take the lowest variant and raise the cap to it
          // (a cap below every variant leaves nothing playable).
          // DesiredMaxBitrate is set before InitialBitrate so the
          // initial variant is never above the cap in effect.
          {
            constexpr uint32_t kBitrateCap = 1400000;
            std::vector<uint32_t> available;
            std::string bitrates;
            try {
              for (auto bitrate : result.MediaSource().AvailableBitrates()) {
                available.push_back(bitrate);
                if (!bitrates.empty()) bitrates += ",";
                bitrates += std::to_string(bitrate);
              }
            } catch (...) {}
            uint32_t chosen = 0;
            for (uint32_t bitrate : available) {
              if (bitrate <= kBitrateCap && bitrate > chosen) {
                chosen = bitrate;
              }
            }
            if (chosen == 0 && !available.empty()) {
              chosen = *std::min_element(available.begin(), available.end());
            }
            uint32_t const effectiveCap =
                chosen > kBitrateCap ? chosen : kBitrateCap;
            if (chosen > 0) {
              try {
                result.MediaSource().DesiredMaxBitrate(effectiveCap);
              } catch (winrt::hresult_error const& error) {
                player_log::Write(
                    "adaptiveSetterFailed name=DesiredMaxBitrate value=" +
                    std::to_string(effectiveCap) + " hr=" +
                    std::to_string(static_cast<int64_t>(error.code())));
              } catch (...) {
                player_log::Write(
                    "adaptiveSetterFailed name=DesiredMaxBitrate unknown");
              }
              try {
                result.MediaSource().InitialBitrate(chosen);
              } catch (winrt::hresult_error const& error) {
                player_log::Write(
                    "adaptiveSetterFailed name=InitialBitrate value=" +
                    std::to_string(chosen) + " hr=" +
                    std::to_string(static_cast<int64_t>(error.code())));
              } catch (...) {
                player_log::Write(
                    "adaptiveSetterFailed name=InitialBitrate unknown");
              }
            }
            player_log::Write("adaptiveBitrates generation=" +
                              std::to_string(generation) + " available=" +
                              bitrates + " cap=" +
                              std::to_string(effectiveCap) + " initial=" +
                              std::to_string(chosen));
          }
          std::lock_guard lock(m_mutex);
          if (generation == m_generation) m_adaptiveSource = result.MediaSource();
        }
        source = MediaSource::CreateFromAdaptiveMediaSource(result.MediaSource());
      } else if (mode == "range-headers") {
        auto state = std::make_shared<HttpRangeState>();
        state->uri = Uri(Widen(uriText));
        state->headers = headers;
        state->contentType = Widen(mime);
        state->generation = generation;
        co_await HttpRangeStream::ProbeAsync(state);
        {
          std::lock_guard lock(m_mutex);
          if (generation == m_generation) m_rangeState = state;
        }
        // A generic CDN type must not replace yt-dlp's known media MIME.
        if (!mime.empty() && (state->contentType.empty() ||
            state->contentType == L"application/octet-stream" ||
            state->contentType == L"binary/octet-stream")) {
          state->contentType = Widen(mime);
        }
        auto stream = winrt::make<HttpRangeStream>(state);
        source = MediaSource::CreateFromStream(
            stream, winrt::hstring(state->contentType));
      } else {
        source = MediaSource::CreateFromUri(Uri(Widen(uriText)));
      }
      bool superseded = false;
      {
        std::lock_guard lock(m_mutex);
        superseded = generation != m_generation;
        if (!superseded) {
          m_source = source;
          m_pendingSource = source;
          m_pendingGeneration = generation;
        }
      }
      if (superseded) {
        player_log::Write("load_cancelled generation=" +
                          std::to_string(generation) + " reason=superseded");
        co_return winrt::to_hstring(StatusJson());
      }
      // Header names only (never values/URL).
      std::string headerNames;
      for (auto const& [name, value] : headers) {
        if (!headerNames.empty()) headerNames += ",";
        headerNames += Narrow(winrt::hstring(name));
      }
      player_log::Write(
          "load generation=" + std::to_string(generation) +
          " attempt=" + std::to_string(attempt + 1) + " mode=" + mode +
          " mediaType=" + mediaType + " protocol=" + protocol +
          " mime=" + mime + " ext=" + ext +
          " adaptive=" + (adaptive ? "true" : "false") +
          " headers=" + headerNames);
      m_player.Source(source);
      player_log::Write("media_source_set generation=" +
                        std::to_string(generation) + " mode=" + mode);
      EmitStatus();
      // expo-av contract: loadAsync resolves only after MediaOpened, or
      // with the MediaFailed error. Two transport attempts share the JS
      // 35s guard: 15s each; a single attempt keeps the full 30s.
      const int64_t loadTimeoutMs = mediaType == "video" ? 12000 : (modes.size() > 1 ? 15000 : 30000);
      bool timedOut = false;
      {
        std::unique_lock lock(m_mutex);
        timedOut = !m_loadCv.wait_for(
            lock, std::chrono::milliseconds(loadTimeoutMs), [&] {
              return generation != m_generation ||
                     (m_loaded && m_loadedGeneration == generation) ||
                     !m_error.empty();
            });
      }
      bool loaded = false;
      bool supersededAfterWait = false;
      std::string attemptErrorCode;
      int attemptHttp = 0;
      {
        std::lock_guard lock(m_mutex);
        loaded = m_loaded && m_loadedGeneration == generation;
        supersededAfterWait = generation != m_generation;
        attemptErrorCode = m_errorCode;
        attemptHttp = m_httpStatus;
      }
      if (loaded || supersededAfterWait) {
        co_return winrt::to_hstring(StatusJson());
      }
      if (timedOut) {
        // Snapshot BEFORE resetForFallback closes the adaptive
        // source / clears the player source: playback state,
        // natural size/duration/position and adaptive bitrates
        // separate "manifest opened, segment stalled" from
        // "never opened" in one line (Davi 0.5.3: timeout30s
        // cpuMs=53780 with no state evidence at all).
        int playbackState = -1;
        int64_t naturalWidth = 0;
        int64_t naturalHeight = 0;
        int64_t durationMs = 0;
        int64_t positionMs = 0;
        uint32_t downloadBitrate = 0;
        uint32_t playbackBitrate = 0;
        int adaptiveIsLive = -1;
        try {
          auto session = m_player.PlaybackSession();
          playbackState = static_cast<int>(session.PlaybackState());
          naturalWidth =
              static_cast<int64_t>(session.NaturalVideoWidth());
          naturalHeight =
              static_cast<int64_t>(session.NaturalVideoHeight());
          durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                           session.NaturalDuration())
                           .count();
          positionMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                           session.Position())
                           .count();
        } catch (...) {}
        try {
          AdaptiveMediaSource adaptive{nullptr};
          {
            std::lock_guard lock(m_mutex);
            adaptive = m_adaptiveSource;
          }
          if (adaptive) {
            downloadBitrate = adaptive.CurrentDownloadBitrate();
            playbackBitrate = adaptive.CurrentPlaybackBitrate();
            adaptiveIsLive = adaptive.IsLive() ? 1 : 0;
          }
        } catch (...) {}
        player_log::Write(
            "loadTimeout generation=" + std::to_string(generation) +
            " mode=" + mode +
            " playbackState=" + std::to_string(playbackState) +
            " natural=" + std::to_string(naturalWidth) + "x" +
            std::to_string(naturalHeight) +
            " durationMs=" + std::to_string(durationMs) +
            " positionMs=" + std::to_string(positionMs) +
            " downloadBitrate=" + std::to_string(downloadBitrate) +
            " playbackBitrate=" + std::to_string(playbackBitrate) +
            " isLive=" + std::to_string(adaptiveIsLive) +
            " cpuMs=" +
            std::to_string(player_log::ProcessCpuMs() - m_loadCpuMs));
        if (!lastAttempt) {
          player_log::Write("load_fallback generation=" +
                            std::to_string(generation) + " from=" + mode +
                            " reason=timeout");
          resetForFallback();
          continue;
        }
        resetForFallback();
        {
          std::lock_guard lock(m_mutex);
          if (generation == m_generation) m_fallbackPending = false;
        }
        Fail("PLAYER_LOAD_TIMEOUT",
             "O player nativo demorou demais para abrir a midia.", 0,
             generation);
        co_return winrt::to_hstring(StatusJson());
      }
      // MediaFailed for this attempt.
      if (!lastAttempt) {
        player_log::Write("load_fallback generation=" +
                          std::to_string(generation) + " from=" + mode +
                          " reason=" + attemptErrorCode +
                          " httpStatus=" + std::to_string(attemptHttp));
        resetForFallback();
        continue;
      }
      // Abort MF now (fail-fast DownloadFailed path): Pause +
      // Source(nullptr) + adaptive Close, then restore error.
      resetForFallback();
      {
        std::lock_guard lock(m_mutex);
        if (generation == m_generation) m_fallbackPending = false;
      }
      Fail(attemptErrorCode.empty() ? "PLAYER_LOAD_ERROR" : attemptErrorCode,
           "O player nativo falhou ao abrir a midia.", attemptHttp,
           generation);
      co_return winrt::to_hstring(StatusJson());
    } catch (winrt::hresult_error const& error) {
      int http = HttpStatusFrom(error);
      bool superseded = false;
      {
        std::lock_guard lock(m_mutex);
        superseded = generation != m_generation;
      }
      if (superseded) co_return winrt::to_hstring(StatusJson());
      if (!lastAttempt) {
        player_log::Write("load_fallback generation=" +
                          std::to_string(generation) + " from=" + mode +
                          " reason=exception httpStatus=" +
                          std::to_string(http));
        resetForFallback();
        continue;
      }
      {
        std::lock_guard lock(m_mutex);
        if (generation == m_generation) m_fallbackPending = false;
      }
      player_log::Write("loadException generation=" +
                        std::to_string(generation) + " mode=" + mode +
                        " httpStatus=" + std::to_string(http) + " hr=" +
                        std::to_string(static_cast<int64_t>(error.code())));
      {
        std::lock_guard lock(m_mutex);
        if (generation == m_generation) {
          m_nativeHr = static_cast<int64_t>(
              static_cast<uint32_t>(error.code()));
        }
      }
      Fail(http == 403 || http == 410 ? "STREAM_URL_EXPIRED"
                                      : "PLAYER_LOAD_ERROR",
           http == 403 || http == 410
               ? "A URL temporaria expirou; extraia novamente."
               : "Falha de rede ao abrir a fonte de midia.",
           http, generation);
      co_return winrt::to_hstring(StatusJson());
    } catch (...) {
      bool superseded = false;
      {
        std::lock_guard lock(m_mutex);
        superseded = generation != m_generation;
      }
      if (superseded) co_return winrt::to_hstring(StatusJson());
      if (!lastAttempt) {
        player_log::Write("load_fallback generation=" +
                          std::to_string(generation) + " from=" + mode +
                          " reason=exception");
        resetForFallback();
        continue;
      }
      {
        std::lock_guard lock(m_mutex);
        if (generation == m_generation) m_fallbackPending = false;
      }
      player_log::Write("loadException generation=" +
                        std::to_string(generation) + " mode=" + mode +
                        " unknown");
      {
        std::lock_guard lock(m_mutex);
        if (generation == m_generation) m_nativeHr = 0;
      }
      Fail("PLAYER_LOAD_ERROR", "Falha ao abrir a fonte de midia.", 0,
           generation);
      co_return winrt::to_hstring(StatusJson());
    }
  }
  co_return winrt::to_hstring(StatusJson());
}

std::string PlayerEngine::Play() {
  EnsurePlayer();
  if (lomatunes_identity::IsTesting() && !AudioEngineActive() &&
      !ClipActive())
    return EngineNotLoadedJson();
  if (AudioEngineActive()) {
    bool ended = false;
    {
      std::lock_guard lock(m_mutex);
      ended = m_endedGeneration == m_generation;
      m_shouldPlay = !ended;
    }
    if (ended) {
      EmitStatus(true); // re-report the end, never restart
      return EngineStatusJson(true);
    }
    AudioEngineFacade::Instance().Play();
    UpdateTransportControls();
    EmitStatus();
    return EngineStatusJson();
  }
  if (ClipActive()) {
    bool ended = false;
    {
      std::lock_guard lock(m_mutex);
      ended = m_endedGeneration == m_generation;
      m_shouldPlay = !ended;
    }
    if (ended) {
      EmitStatus(true);
      return ClipStatusJson(true);
    }
    NativeClipEngine::Instance().Play();
    UpdateTransportControls();
    EmitStatus();
    return ClipStatusJson();
  }
  bool loaded = false;
  bool ended = false;
  {
    std::lock_guard lock(m_mutex);
    loaded = m_loaded && m_loadedGeneration == m_generation && m_loadedSource;
    ended = loaded && m_endedGeneration == m_generation;
    m_shouldPlay = !ended;
  }
  // MediaPlayer.Play() after MediaEnded restarts the track from 0, which
  // is how pause/resume while ending repeated the song. Re-report the
  // finish instead so JS advances the queue exactly once.
  if (ended) {
    EmitStatus(true); // re-report the end, never restart the finished track
    return StatusJson(true);
  }
  // During loading, remember intent for MediaOpened; do not play the old
  // source that is still attached while the new one is being prepared.
  if (loaded) m_player.Play();
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::Pause() {
  EnsurePlayer();
  if (lomatunes_identity::IsTesting() && !AudioEngineActive() &&
      !ClipActive())
    return EngineNotLoadedJson();
  if (AudioEngineActive()) {
    {
      std::lock_guard lock(m_mutex);
      m_shouldPlay = false;
    }
    AudioEngineFacade::Instance().Pause();
    UpdateTransportControls();
    EmitStatus();
    return EngineStatusJson();
  }
  if (ClipActive()) {
    {
      std::lock_guard lock(m_mutex);
      m_shouldPlay = false;
    }
    NativeClipEngine::Instance().Pause();
    UpdateTransportControls();
    EmitStatus();
    return ClipStatusJson();
  }
  bool loaded = false;
  {
    std::lock_guard lock(m_mutex);
    m_shouldPlay = false;
    loaded = m_loaded && m_loadedGeneration == m_generation && m_loadedSource;
  }
  if (loaded) m_player.Pause();
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::Stop() {
  EnsurePlayer();
  if (lomatunes_identity::IsTesting() && !AudioEngineActive() &&
      !ClipActive())
    return EngineNotLoadedJson();
  if (AudioEngineActive()) {
    {
      std::lock_guard lock(m_mutex);
      m_shouldPlay = false;
      if (m_endedGeneration == m_generation) m_endedGeneration = 0;
    }
    AudioEngineFacade::Instance().Stop();
    UpdateTransportControls();
    EmitStatus();
    return EngineStatusJson();
  }
  if (ClipActive()) {
    {
      std::lock_guard lock(m_mutex);
      m_shouldPlay = false;
      if (m_endedGeneration == m_generation) m_endedGeneration = 0;
    }
    NativeClipEngine::Instance().Stop();
    EmitStatus();
    return ClipStatusJson();
  }
  bool loaded = false;
  {
    std::lock_guard lock(m_mutex);
    m_shouldPlay = false;
    m_pendingPositionMs = 0;
    if (m_endedGeneration == m_generation) m_endedGeneration = 0;
    loaded = m_loaded && m_loadedGeneration == m_generation && m_loadedSource;
  }
  if (loaded) {
    m_player.Pause();
    m_player.PlaybackSession().Position(std::chrono::milliseconds(0));
  }
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::Unload(uint64_t opSequence) {
  EnsurePlayer();
  // Generation + op sequence claimed first, before any engine
  // teardown: a load queued behind this unload (or a worker
  // thread that started late) must see itself superseded.
  // The engine flags are NOT cleared at claim: clearing them
  // here made a second unload capture wasAudioEngine/wasClip
  // as false, so when this unload then saw itself superseded
  // and returned, nobody ever unloaded the facade/web engine
  // and it kept playing as an unrecoverable ghost (flags
  // false, so Play/Pause reported not-loaded). Teardown
  // ownership is taken atomically below instead: whichever
  // unload still owns the generation captures + clears the
  // flags and must complete the teardown; a superseded one
  // leaves the flags intact so the superseding unload (or
  // load branch) captures them true and tears down/replaces.
  bool staleOp = false;
  uint64_t claimedGeneration = 0;
  {
    std::lock_guard lock(m_mutex);
    staleOp = opSequence != 0 && opSequence < m_latestOpSequence;
    if (!staleOp) {
      if (opSequence != 0) m_latestOpSequence = opSequence;
      claimedGeneration = ++m_generation;
    }
  }
  if (staleOp) {
    player_log::Write("unload_rejected reason=stale-op-sequence");
    return StatusJson();
  }
  auto const supersededUnload = [this, claimedGeneration] {
    std::lock_guard lock(m_mutex);
    return claimedGeneration != m_generation;
  };
  // Hold the load-busy guard through teardown when it is free:
  // a newer load then only queues (it claims a generation but
  // cannot touch the player/facades until the guard releases),
  // so the destructive steps below have no check-then-act
  // window against it. When a load is in flight it holds the
  // guard; wake it now (the parked clip load holds the guard,
  // and a newer load queues behind it, so this cancel cannot
  // hit the newer load) and take the guard for the final
  // player teardown once it exits.
  struct BusyGuard {
    std::atomic<bool>& busy;
    bool armed = false;
    ~BusyGuard() { if (armed) busy = false; }
  };
  BusyGuard busyGuard{m_loadBusy};
  {
    bool expectedBusy = false;
    busyGuard.armed =
        m_loadBusy.compare_exchange_strong(expectedBusy, true);
  }
  if (!busyGuard.armed && !supersededUnload()) {
    NativeClipEngine::Instance().CancelPendingLoad();
    m_loadCv.notify_all();
  }
  bool wasAudioEngine = false;
  bool wasClip = false;
  bool superseded = false;
  {
    std::lock_guard lock(m_mutex);
    superseded = claimedGeneration != m_generation;
    if (!superseded) {
      wasAudioEngine = m_audioEngineActive;
      wasClip = m_clipActive;
      m_audioEngineActive = false;
      m_clipActive = false;
    }
  }
  if (superseded) {
    // Outside m_mutex: StatusJson() re-takes it (ClipActive /
    // AudioEngineActive) and m_mutex is non-recursive, so
    // returning it from inside the lock above deadlocked.
    player_log::Write("unload_superseded reason=newer-operation");
    return StatusJson();
  }
  // Teardown owned: complete BOTH engine unloads
  // unconditionally. Re-checking superseded between them
  // would strand the second engine, because the superseding
  // unload already captured its flag as false.
  NativeClipEngine::Instance().CancelPendingLoad();
  if (wasAudioEngine) AudioEngineFacade::Instance().Unload();
  if (wasClip) NativeClipEngine::Instance().Unload();
  AdaptiveMediaSource unloadingAdaptive{nullptr};
  std::string unloadLog;
  bool stillClaimed = false;
  {
    std::lock_guard lock(m_mutex);
    stillClaimed = claimedGeneration == m_generation;
    // Under the busy guard a newer load is only queued and
    // has set no state yet, so clearing the old state cannot
    // clobber it; without the guard, clear only while still
    // owning the generation.
    if (stillClaimed || busyGuard.armed) {
      m_pendingGeneration = 0;
      m_loadedGeneration = 0;
      m_pendingSource = nullptr;
      m_loadedSource = nullptr;
      m_lastEmittedStatus.clear();
      m_loaded = false;
      m_fallbackPending = false;
      m_endedGeneration = 0;
      m_shouldPlay = false;
      m_uri.clear();
      m_pendingPositionMs = -1;
      if (m_rangeState) {
        m_rangeState->Cancel();
        // Build the line under the lock, write it after: file I/O
        // under m_mutex stalls every status/event path behind disk.
        unloadLog =
            "unload readRequests=" + std::to_string(m_rangeState->readRequests) +
            " networkRequests=" + std::to_string(m_rangeState->networkRequests) +
            " networkBytes=" + std::to_string(m_rangeState->networkBytes) +
            " cacheHits=" + std::to_string(m_statusEmitCount) +
            " positionEvents=" + std::to_string(m_positionEventCount);
        m_rangeState.reset();
      }
      unloadingAdaptive = m_adaptiveSource;
      m_adaptiveSource = nullptr;
    }
  }
  if (!stillClaimed && !busyGuard.armed) {
    player_log::Write("unload_superseded reason=newer-operation-state");
    return StatusJson();
  }
  if (!unloadLog.empty()) player_log::Write(unloadLog);
  // Revoke only while no newer load can have re-subscribed:
  // under the busy guard it is still queued; otherwise
  // re-check immediately before revoking.
  if (busyGuard.armed || !supersededUnload())
    m_downloadFailed.revoke();
  player_log::Write("load_cancelled reason=unload");
  m_loadCv.notify_all();
  if (!busyGuard.armed) {
    // Wait (bounded) for the in-flight load thread to observe
    // the generation cancellation, then take the busy guard
    // for the final teardown and re-check ownership under it:
    // a newer load that already finished and is playing must
    // not be paused/closed/cleared here, and one still queued
    // behind the guard cannot be touched by it either way.
    for (int i = 0; i < 60 && m_loadBusy; ++i) {
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    bool expectedBusy = false;
    busyGuard.armed =
        m_loadBusy.compare_exchange_strong(expectedBusy, true);
    if (!busyGuard.armed) {
      player_log::Write("unload_deferred reason=load-busy");
      // Owner load thread closes its adaptive source; closing
      // here races it. Generation already bumped above and
      // the facades already unloaded.
      (void)unloadingAdaptive;
      return StatusJson();
    }
    if (supersededUnload()) {
      player_log::Write("unload_superseded reason=newer-operation-player");
      return StatusJson();
    }
  }
  // Holding the busy guard: a newer load queues behind it and
  // cannot touch the player/SMTC/source until it releases, so
  // these destructive steps cannot kill that load.
  try { m_player.Pause(); } catch (...) {}
  try { m_player.Source(nullptr); } catch (...) {}
  if (unloadingAdaptive) unloadingAdaptive.Close();
  {
    auto updater = m_player.SystemMediaTransportControls().DisplayUpdater();
    updater.ClearAll();
    updater.Update();
  }
  if (m_source) {
    m_source.Close();
    m_source = nullptr;
  }
  if (!supersededUnload()) {
    UpdateTransportControls();
    EmitStatus();
  }
  return StatusJson();
}
std::string PlayerEngine::SeekTo(double positionMs) {
  EnsurePlayer();
  if (lomatunes_identity::IsTesting() && !AudioEngineActive() &&
      !ClipActive())
    return EngineNotLoadedJson();
  if (AudioEngineActive()) {
    {
      std::lock_guard lock(m_mutex);
      if (m_endedGeneration == m_generation) m_endedGeneration = 0;
    }
    AudioEngineFacade::Instance().SeekTo(positionMs);
    EmitStatus();
    return EngineStatusJson();
  }
  if (ClipActive()) {
    auto web = NativeClipEngine::Instance().State();
    {
      std::lock_guard lock(m_mutex);
      if (web.durationMs <= 0 || positionMs < web.durationMs - 350) {
        if (m_endedGeneration == m_generation) m_endedGeneration = 0;
      }
    }
    NativeClipEngine::Instance().SeekTo(positionMs);
    EmitStatus();
    return ClipStatusJson();
  }
  bool loaded = false;
  {
    std::lock_guard lock(m_mutex);
    loaded = m_loaded && m_loadedGeneration == m_generation && m_loadedSource;
    if (!loaded) m_pendingPositionMs = positionMs;  // applied on open
  }
  if (!loaded) return StatusJson();
  auto duration = std::chrono::duration_cast<std::chrono::milliseconds>(
                      m_player.PlaybackSession().NaturalDuration())
                      .count();
  double clamped = std::max(0.0, positionMs);
  // A seek past the reported duration means the duration is not yet
  // trustworthy (HLS/DVR reports a window, not the clip length):
  // clamp inside the media and do NOT mark the track ended, or the
  // flip seek itself would finish the clip and skip the queue.
  bool beyondReported = duration > 0 && positionMs > duration + 350;
  if (duration > 0) {
    clamped = std::min(clamped, static_cast<double>(
        beyondReported ? std::max<int64_t>(0, duration - 1000) : duration));
  }
  {
    std::lock_guard lock(m_mutex);
    if (duration <= 0 || beyondReported || clamped < duration - 350) {
      if (m_endedGeneration == m_generation) m_endedGeneration = 0;
    } else {
      m_endedGeneration = m_generation;
    }
  }
  m_player.PlaybackSession().Position(
      std::chrono::milliseconds(static_cast<int64_t>(clamped)));
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetVolume(double volume) {
  EnsurePlayer();
  if (lomatunes_identity::IsTesting() && !ClipActive()) {
    if (AudioEngineActive()) AudioEngineFacade::Instance().SetVolume(volume);
    m_player.Volume(std::clamp(volume, 0.0, 1.0)); // SMTC flyout mirror only
    // No engine track: emitting the idle status only risks JS
    // reading it as the current (clip) track un-loading.
    if (AudioEngineActive()) EmitStatus();
    return AudioEngineActive() ? EngineStatusJson()
                               : EngineNotLoadedJson();
  }
  m_player.Volume(std::clamp(volume, 0.0, 1.0));
  if (AudioEngineActive()) AudioEngineFacade::Instance().SetVolume(volume);
  if (ClipActive()) NativeClipEngine::Instance().SetVolume(volume);
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetMuted(bool muted) {
  EnsurePlayer();
  if (lomatunes_identity::IsTesting() && !ClipActive()) {
    if (AudioEngineActive()) AudioEngineFacade::Instance().SetMuted(muted);
    m_player.IsMuted(muted); // SMTC flyout mirror only
    if (AudioEngineActive()) EmitStatus();
    return AudioEngineActive() ? EngineStatusJson()
                               : EngineNotLoadedJson();
  }
  m_player.IsMuted(muted);
  if (AudioEngineActive()) AudioEngineFacade::Instance().SetMuted(muted);
  if (ClipActive()) NativeClipEngine::Instance().SetMuted(muted);
  EmitStatus();
  return StatusJson();
}
std::string PlayerEngine::SetRate(double rate) {
  EnsurePlayer();
  // LomaAudioEngine has no rate control in this stage: status
  // keeps reporting rate 1 honestly instead of pretending.
  if (lomatunes_identity::IsTesting() && !AudioEngineActive() &&
      !ClipActive())
    return EngineNotLoadedJson();
  if (AudioEngineActive()) {
    EmitStatus();
    return EngineStatusJson();
  }
  m_player.PlaybackSession().PlaybackRate(std::clamp(rate, 0.25, 4.0));
  if (ClipActive()) NativeClipEngine::Instance().SetRate(rate);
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

std::string PlayerEngine::SetTransitionMode(std::string mode,
                                            double crossfadeMs,
                                            std::string transitionId) {
  if (!lomatunes_identity::IsTesting())
    return TransitionUnavailableJson();
  // Stored even before the first load; applied on engine
  // creation/load. Never touches MediaPlayer or the clip.
  AudioEngineFacade::Instance().SetTransitionMode(mode, crossfadeMs,
                                                  transitionId);
  // No error just for "not loaded yet": settings are stored.
  return EngineStatusJson();
}
std::string PlayerEngine::PrepareNext(std::string trackJson) {
  if (!lomatunes_identity::IsTesting())
    return TransitionUnavailableJson();
  if (ClipActive()) return EngineStatusJson();
  AudioEngineLoadRequest request;
  try {
    auto track = JsonObject::Parse(winrt::to_hstring(trackJson));
    request.trackId = GetString(track, L"trackId");
    if (request.trackId.empty()) request.trackId = GetString(track, L"id");
    request.uri = GetString(track, L"uri");
    request.durationMs =
        std::max(0.0, GetNumber(track, L"durationMs",
                                GetNumber(track, L"durationMillis", 0)));
    // Clamp before the cast: a huge/NaN generation double cast
    // straight to uint64_t is UB.
    double const generationValue = GetNumber(track, L"generation", 0);
    request.generation = static_cast<uint64_t>(
        std::isfinite(generationValue)
            ? std::clamp(generationValue, 0.0, 9007199254740991.0)
            : 0.0);
    request.transitionId = GetString(track, L"transitionId");
    request.auditReason = GetString(track, L"auditReason");
    if (track.HasKey(L"headers") &&
        track.GetNamedValue(L"headers").ValueType() ==
            JsonValueType::Object) {
      for (auto const& pair : track.GetNamedObject(L"headers")) {
        if (pair.Value().ValueType() == JsonValueType::String) {
          request.headers.emplace_back(
              Narrow(pair.Key()), Narrow(pair.Value().GetString()));
        }
      }
    }
    std::lock_guard lock(m_mutex);
    m_nextTitle = Widen(GetString(track, L"title"));
    m_nextArtist = Widen(GetString(track, L"artist"));
    m_nextAlbum = Widen(GetString(track, L"album"));
    m_nextArtworkUrl = Widen(GetString(track, L"artworkUrl"));
  } catch (...) {
    // Malformed track JSON: facade reports transitionFallback
    // for the empty URI instead of breaking current playback.
    request = AudioEngineLoadRequest{};
  }
  AudioEngineFacade::Instance().PrepareNext(request);
  return EngineStatusJson();
}
std::string PlayerEngine::CancelPrepareNext() {
  if (!lomatunes_identity::IsTesting())
    return TransitionUnavailableJson();
  {
    std::lock_guard lock(m_mutex);
    m_nextTitle.clear();
    m_nextArtist.clear();
    m_nextAlbum.clear();
    m_nextArtworkUrl.clear();
  }
  AudioEngineFacade::Instance().CancelPrepareNext();
  return EngineStatusJson();
}

std::string PlayerEngine::SkipToNext() {
  if (!lomatunes_identity::IsTesting())
    return TransitionUnavailableJson();
  if (ClipActive()) return EngineStatusJson();
  AudioEngineFacade::Instance().SkipToNext();
  return EngineStatusJson();
}

winrt::Windows::Media::Playback::MediaPlayer PlayerEngine::Player() {
  EnsurePlayer();
  return m_player;
}

}  // namespace lomatunes
