#pragma once
// Single native playback contract shared by the TurboModule and
// the Fabric video component. Audio runs on one MediaPlayer;
// the videoclip runs on WebVideoEngine (WebView2/Chromium,
// isolated processes, progressive MP4 only) because Media
// Foundation rejected the clip stream even as H.264 720p
// (0.5.7) after the 0.5.6 shell collapse. Queue/position survive the flip through the aligned
// position computed by shared JS (utils/playbackAlignment) and
// this one status/SMTC surface, whichever engine is active.
#include <winrt/Microsoft.UI.Composition.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Media.Playback.h>
#include <winrt/Windows.Media.Streaming.Adaptive.h>

#include <condition_variable>
#include <cstdint>
#include <functional>
#include <memory>
#include <atomic>
#include <mutex>
#include <string>

namespace lomatunes {

struct HttpRangeState;

class PlayerEngine {
 public:
  static PlayerEngine& Instance();

  // Callbacks receive status/button JSON. Set by the TurboModule; invoked
  // from MediaPlayer threads, so the module marshals to the JS dispatcher.
  void SetCallbacks(std::function<void(std::string)> onStatus,
                    std::function<void(std::string)> onMediaButton,
                    std::function<void(std::string)> onTransition = nullptr);

  // requestJson: {uri, headers{}, mediaType, mimeType, protocol, ext,
  //   shouldPlay, positionMs, volume, rate, muted,
  //   title, artist, album, artworkUrl}
  // Resolves with status JSON once opened, or status JSON with error set.
  // Next load/unload op sequence. The counter lives on this
  // singleton, next to m_latestOpSequence: a per-module counter
  // restarted at 0 on every TurboModule re-Initialize (JS
  // reload) while m_latestOpSequence persisted, so every fresh
  // load/unload after a reload read as stale and was rejected.
  uint64_t NextOpSequence() { return ++m_opSequence; }
  // opSequence: claimed via NextOpSequence at JS call time
  // (load/unload share one sequence) so detached worker
  // threads cannot reorder a load after the unload that
  // followed it. 0 = no sequence (internal callers).
  winrt::Windows::Foundation::IAsyncOperation<winrt::hstring> LoadAsync(
      std::string requestJson, uint64_t opSequence = 0);
  std::string Play();
  std::string Pause();
  std::string Stop();
  std::string Unload(uint64_t opSequence = 0);
  std::string SeekTo(double positionMs);
  std::string SetVolume(double volume);
  std::string SetMuted(bool muted);
  std::string SetRate(double rate);
  std::string SetMetadata(std::string metadataJson);
  // Transition bridge (LomaAudioEngine audio only; never
  // MediaPlayer/WebVideoEngine). All resolve with status JSON
  // carrying the "transition" object; events also stream via
  // onTransition. prepareNext trackJson: {id|trackId, uri,
  // headers{}, durationMs, generation, title, artist, album,
  // artworkUrl}.
  std::string SetTransitionMode(std::string mode, double crossfadeMs,
                                std::string transitionId = {});
  std::string PrepareNext(std::string trackJson);
  std::string CancelPrepareNext();
  std::string SkipToNext();
  std::string StatusJson(bool didJustFinish = false);

  // The one MediaPlayer, for the Fabric video view's MediaPlayerElement
  // to render. Creates the player on first use, like every other entry
  // point, so the element can attach before the first load.
  winrt::Windows::Media::Playback::MediaPlayer Player();

 private:
  PlayerEngine() = default;
  void EnsurePlayer();
  bool IsCurrentSource();
  void ApplyMetadata(std::wstring const& title, std::wstring const& artist,
                     std::wstring const& album, std::wstring const& artworkUrl);
  void UpdateTransportControls();
  void EmitStatus(bool didJustFinish = false);
  // WebVideoEngine (clip) state changed: SMTC + status emit.
  void OnWebVideoStatus(bool ended);
  std::string WebStatusJson(bool didJustFinish = false);
  bool WebActive();
  // LomaAudioEngine (Testing opt-in audio) status/SMTC surface.
  std::string EngineStatusJson(bool didJustFinish = false);
  bool AudioEngineActive();
  std::string EngineNotLoadedJson();
  void Fail(std::string code, std::string message, int httpStatus = 0,
            uint64_t generation = 0);

  std::mutex m_mutex;
  // Serializes whole load/unload operations: detached JS load
  // threads must never drive the single MediaPlayer concurrently
  // (0.5.6 shell/DWM collapse after overlapping clip retries).
  std::atomic<bool> m_loadBusy{false};
  std::atomic<int> m_downloadFailureCount{0};
  std::recursive_mutex m_playerMutex;  // SMTC handlers re-enter EnsurePlayer
  std::condition_variable m_loadCv;
  winrt::Windows::Media::Playback::MediaPlayer m_player{nullptr};
  winrt::Windows::Media::Core::MediaSource m_source{nullptr};
  winrt::Windows::Media::Core::MediaSource m_pendingSource{nullptr};
  winrt::Windows::Media::Core::MediaSource m_loadedSource{nullptr};
  std::function<void(std::string)> m_onStatus;
  std::function<void(std::string)> m_onMediaButton;
  std::function<void(std::string)> m_onTransition;
  // SMTC metadata for the prepared next track, applied when a
  // transition completes so transport controls name the track
  // that is actually playing.
  std::wstring m_nextTitle;
  std::wstring m_nextArtist;
  std::wstring m_nextAlbum;
  std::wstring m_nextArtworkUrl;
  std::string m_uri;
  std::string m_mediaType = "audio";
  std::string m_error;
  std::string m_errorCode;
  int m_httpStatus = 0;
  // Native failure detail for the status JSON (Diagnóstico e Logs):
  // MediaPlayerError enum value (-1 = none), extended HRESULT (0 =
  // none/unknown), AdaptiveMediaSourceCreationStatus (-1 = none).
  // Filled by MediaFailed/adaptiveFailed/loadException, cleared at
  // load_begin (and on fallback reset / successful open).
  int m_nativeError = -1;
  int64_t m_nativeHr = 0;
  int m_adaptiveStatus = -1;
  // Ring snapshot taken in Fail(): survives later ring churn so the
  // failure stages stay attached to the error status JS receives.
  std::string m_lastFailureLog;
  bool m_loaded = false;
  bool m_webVideoActive = false;
  bool m_audioEngineActive = false;
  bool m_shouldPlay = false;
  double m_pendingPositionMs = -1;
  uint64_t m_generation = 0;
  uint64_t m_pendingGeneration = 0;
  uint64_t m_loadedGeneration = 0;
  uint64_t m_clientGeneration = 0;
  uint64_t m_latestOpSequence = 0;
  // Monotonic for the process lifetime (see NextOpSequence).
  std::atomic<uint64_t> m_opSequence{0};
  std::string m_lastEmittedStatus;
  int64_t m_lastEmitMs = 0;
  int64_t m_lastTransportMs = 0;
  // Last SMTC PlaybackStatus sent (-1 = none): status is only
  // re-sent on change, timeline at most once a second.
  int m_lastTransportStatus = -1;
  int64_t m_loadStartedMs = 0;
  int64_t m_loadCpuMs = 0;
  bool m_firstPlayingLogged = false;
  bool m_fallbackPending = false;
  // Generation whose MediaEnded already fired: Play() after the end must
  // re-report the finish instead of restarting the track from 0.
  uint64_t m_endedGeneration = 0;
  uint64_t m_statusEmitCount = 0;
  uint64_t m_positionEventCount = 0;
  std::shared_ptr<HttpRangeState> m_rangeState;
  winrt::Windows::Media::Streaming::Adaptive::AdaptiveMediaSource
      m_adaptiveSource{nullptr};
  // Revokers keep event subscriptions alive exactly as long as the player.
  winrt::Windows::Media::Playback::MediaPlayer::MediaOpened_revoker m_opened;
  winrt::Windows::Media::Playback::MediaPlayer::MediaEnded_revoker m_ended;
  winrt::Windows::Media::Playback::MediaPlayer::MediaFailed_revoker m_failed;
  winrt::Windows::Media::Playback::MediaPlaybackSession::
      PlaybackStateChanged_revoker m_stateChanged;
  winrt::Windows::Media::Playback::MediaPlaybackSession::PositionChanged_revoker
      m_positionChanged;
  winrt::Windows::Media::Playback::MediaPlaybackSession::
      NaturalDurationChanged_revoker m_durationChanged;
  winrt::Windows::Media::Playback::MediaPlaybackSession::SeekCompleted_revoker
      m_seekCompleted;
  winrt::Windows::Media::SystemMediaTransportControls::ButtonPressed_revoker
      m_buttonPressed;
  // AdaptiveMediaSource.DownloadFailed for the current adaptive
  // source only; revoked whenever that source is superseded,
  // reset for fallback, or unloaded, so a stale source cannot
  // log against (or outlive) its replacement.
  winrt::Windows::Media::Streaming::Adaptive::AdaptiveMediaSource::
      DownloadFailed_revoker m_downloadFailed;
};

}  // namespace lomatunes
