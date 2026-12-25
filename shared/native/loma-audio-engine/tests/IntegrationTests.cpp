// Integration contract tests: FFmpeg argv (headers/seek), master
// gain, seek/unload/buffered through the public API. Real FFmpeg
// decoding of a generated WAV on the null device (Linux VM);
// Windows MSVC / Android NDK / real-device proof is NOT claimed.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <string>
#include <thread>
#include <mutex>
#include <vector>

#include "Decoder.hpp"
#include "LomaAudioEngineApi.hpp"
#include "Mixer.hpp"
#include "TestHarness.hpp"
#include "FakeSource.hpp"

using namespace loma::api;
using namespace std::chrono_literals;

namespace {

bool hasArg(const std::vector<std::string>& args, const std::string& v) {
  return std::find(args.begin(), args.end(), v) != args.end();
}
std::string argAfter(const std::vector<std::string>& args,
                     const std::string& flag) {
  for (std::size_t i = 0; i + 1 < args.size(); ++i)
    if (args[i] == flag) return args[i + 1];
  return "";
}

std::string makeWav(const char* name, double seconds) {
  const std::string path = std::string("/tmp/loma_integration_") + name + ".wav";
  FILE* f = std::fopen(path.c_str(), "wb");
  const int rate = 48000, channels = 2, bits = 16;
  const int frames = static_cast<int>(seconds * rate);
  const int dataBytes = frames * channels * bits / 8;
  auto u32 = [&](std::uint32_t v) { std::fwrite(&v, 4, 1, f); };
  auto u16 = [&](std::uint16_t v) { std::fwrite(&v, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f); u32(36 + dataBytes);
  std::fwrite("WAVEfmt ", 1, 8, f); u32(16); u16(1); u16(channels);
  u32(rate); u32(rate * channels * bits / 8); u16(channels * bits / 8);
  u16(bits); std::fwrite("data", 1, 4, f); u32(dataBytes);
  for (int i = 0; i < frames; ++i) {
    const auto s = static_cast<std::int16_t>(
        12000 * std::sin(2 * 3.14159265 * 440 * i / rate));
    std::fwrite(&s, 2, 1, f); std::fwrite(&s, 2, 1, f);
  }
  std::fclose(f);
  return path;
}

bool waitFor(std::function<bool()> pred, int timeoutMs = 8000) {
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (pred()) return true;
    std::this_thread::sleep_for(10ms);
  }
  return pred();
}

Config cfg() {
  Config c;
  c.prebufferMs = 200;
  c.prebufferTimeoutMs = 5000;
  return c;
}

} // namespace

TEST(ffmpeg_args_headers_seek_and_sanitization) {
  loma::DecoderConfig dc;
  dc.ffmpegPath = "/bundled/ffmpeg";
  dc.input = "https://example.invalid/stream?token=secret";
  dc.startSeconds = 12.5;
  dc.headers = {
      {"User-Agent", "LomaTunesTest/1.0"},
      {"Referer", "https://music.example/"},
      {"Range", "bytes=0-"},              // dropped: FFmpeg owns Range
      {"Host", "evil.invalid"},           // dropped
      {"X-Bad\r\nInjected", "1"},         // dropped: CRLF in name
      {"X-Value", "a\r\nInjected: 1"},    // dropped: CRLF in value
      {"Bad:Name", "1"},                  // dropped: colon in name
  };
  const auto args = loma::buildFfmpegArgs(dc);
  CHECK(args.front() == "/bundled/ffmpeg");
  CHECK(argAfter(args, "-user_agent") == "LomaTunesTest/1.0");
  const std::string headers = argAfter(args, "-headers");
  CHECK(headers.find("Referer: https://music.example/\r\n") !=
        std::string::npos);
  CHECK(headers.find("Injected") == std::string::npos);
  CHECK(headers.find("Range") == std::string::npos);
  CHECK(headers.find("Host") == std::string::npos);
  CHECK(argAfter(args, "-ss") == "12.500");
  // -ss is input seeking: it must precede -i.
  CHECK(std::find(args.begin(), args.end(), "-ss") <
        std::find(args.begin(), args.end(), "-i"));
  CHECK(hasArg(args, "-reconnect"));
  // HTTP pacing (0.2.0Testing died ~5-7 s in): native-rate reads
  // with a 2 s burst, before -i; reconnect on network/transient
  // HTTP errors, never on an expired signature (403/410).
  CHECK(argAfter(args, "-readrate") == "1");
  CHECK(argAfter(args, "-readrate_initial_burst") == "2");
  CHECK(std::find(args.begin(), args.end(), "-readrate") <
        std::find(args.begin(), args.end(), "-i"));
  CHECK(argAfter(args, "-reconnect_on_network_error") == "1");
  const std::string httpErrors = argAfter(args, "-reconnect_on_http_error");
  CHECK(httpErrors.find("503") != std::string::npos);
  CHECK(httpErrors.find("403") == std::string::npos);
  CHECK(httpErrors.find("410") == std::string::npos);
  CHECK(argAfter(args, "-map") == "0:a:0");
  CHECK(argAfter(args, "-f") == "f32le");

  // Local file: no HTTP flags, headers ignored, seek still applies.
  dc.input = "/music/song.m4a";
  const auto local = loma::buildFfmpegArgs(dc);
  CHECK(!hasArg(local, "-headers"));
  CHECK(!hasArg(local, "-user_agent"));
  CHECK(!hasArg(local, "-reconnect"));
  // Local files decode fast: no pacing, no reconnect flags.
  CHECK(!hasArg(local, "-readrate"));
  CHECK(!hasArg(local, "-reconnect_on_network_error"));
  CHECK(argAfter(local, "-ss") == "12.500");

  // No seek at zero.
  dc.startSeconds = 0;
  CHECK(!hasArg(loma::buildFfmpegArgs(dc), "-ss"));
}

TEST(mixer_master_gain_volume_and_mute) {
  test::FakeSource current(48000, 0.5f), next(0);
  next.setEof(true);
  auto plan = loma::planCrossfade(1.0, 0.0, loma::kSampleRate);
  CHECK(plan && plan->fadeFrames == 0); // crossfade off
  loma::Mixer mixer(current, next, *plan);
  std::vector<float> out(256 * 2);
  mixer.setMasterGain(0.5f);
  mixer.render(out.data(), 256);
  const float expected = loma::Mixer::softLimit(0.5f) * 0.5f;
  CHECK(std::abs(out[0] - expected) < 1e-6f);
  mixer.setMasterGain(0.0f); // mute
  mixer.render(out.data(), 256);
  CHECK(out[0] == 0.0f && out[255] == 0.0f);
  mixer.setMasterGain(2.0f); // clamped
  CHECK(mixer.masterGain() == 1.0f);
}

TEST(api_seek_volume_unload_buffered_unknown_duration) {
  auto e = createAudioEngine(cfg());
  CHECK(e->seekTo(1.0) == Result::InvalidState);
  CHECK(e->setVolume(2.0) == Result::Success);
  CHECK(e->volume() == 1.0); // clamped
  CHECK(e->setVolume(0.25) == Result::Success);
  CHECK(e->setMuted(true) == Result::Success);
  CHECK(e->muted());
  CHECK(e->setMuted(false) == Result::Success);

  const auto path = makeWav("seek", 6.0);
  Track t;
  t.id = "s";
  t.input = path;
  t.durationSeconds = 0; // unknown duration is accepted
  t.startSeconds = 1.0;
  CHECK(e->load(t) == Result::InProgress);
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  CHECK(waitFor([&] { return e->positionSeconds() >= 1.0; }));
  CHECK(e->bufferedSeconds() >= 0.0);
  CHECK(e->durationSeconds() == 0.0);

  CHECK(e->seekTo(4.0) == Result::InProgress);
  CHECK(waitFor([&] { return e->positionSeconds() >= 4.0; }));
  CHECK(e->seekTo(-1.0) == Result::Failure);

  CHECK(e->pause() == Result::Success);
  CHECK(waitFor([&] { return e->state() == State::Paused; }));
  CHECK(e->seekTo(2.0) == Result::InProgress);
  CHECK(waitFor([&] {
    return e->state() == State::Paused && e->positionSeconds() >= 2.0 &&
           e->positionSeconds() < 2.5;
  }));

  CHECK(e->unload() == Result::Success);
  CHECK(waitFor([&] { return e->state() == State::Idle; }));
  CHECK(e->positionSeconds() == 0.0);
  CHECK(e->currentTrackId().empty());

  // Engine is reusable after unload (unlike shutdown).
  t.startSeconds = 0;
  t.durationSeconds = 6.0;
  CHECK(e->load(t) == Result::InProgress);
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  CHECK(e->shutdown() == Result::Success);
  CHECK(e->unload() == Result::Failure);
}

TEST(api_failure_diagnostic_stage_code_native) {
  // Missing FFmpeg binary: failure is surfaced with structured
  // diagnostic (stage + native exit code), never masked, and the
  // input (signed URL) never appears in the event.
  Config c = cfg();
  c.ffmpegPath = "/nonexistent/loma-ffmpeg-missing";
  auto e = createAudioEngine(c);
  std::mutex m;
  std::vector<Event> events;
  e->setEventCallback([&](const Event& ev) {
    std::lock_guard<std::mutex> lock(m);
    events.push_back(ev);
  });
  Track t;
  t.id = "diag";
  t.input = "https://example.invalid/stream?token=SECRET";
  t.durationSeconds = 10;
  CHECK(e->load(t) == Result::InProgress);
  CHECK(waitFor([&] {
    std::lock_guard<std::mutex> lock(m);
    for (auto& ev : events)
      if (ev.type == EventType::Error) return true;
    return false;
  }));
  Event err{};
  {
    std::lock_guard<std::mutex> lock(m);
    for (auto& ev : events)
      if (ev.type == EventType::Error) err = ev;
  }
  CHECK(err.error == ErrorCode::DecodeFailed ||
        err.error == ErrorCode::SpawnFailed);
  CHECK(err.stage == "process-spawn");
  CHECK(err.nativeCode != 0); // FFmpeg child exit code (127 on POSIX)
  CHECK(err.message.find("SECRET") == std::string::npos);
  CHECK(err.message.find("example.invalid") == std::string::npos);
  std::printf(
      "DIAG example core: event=error code=%d stage=%s nativeCode=%lld "
      "generation=%llu message=\"%s\"\n",
      static_cast<int>(err.error), err.stage.c_str(),
      static_cast<long long>(err.nativeCode),
      static_cast<unsigned long long>(err.generation),
      err.message.c_str());
  CHECK(e->shutdown() == Result::Success);
}

TEST(ffmpeg_stderr_sanitize_and_stage_classify) {
  const std::string raw =
      "https://rr1---sn.example.googlevideo.com/videoplayback?sig=SECRET&expire=1: "
      "Protocol not found\nCookie: session=SECRET";
  const std::string clean = loma::sanitizeFfmpegStderr(raw);
  CHECK(clean.find("SECRET") == std::string::npos);
  CHECK(clean.find("videoplayback") == std::string::npos);
  CHECK(clean.find("googlevideo.com") != std::string::npos);
  // Bare protocol failure on a remote input implicates https.
  CHECK(loma::classifyFfmpegStage(clean, -1330794744, true) ==
        "input-protocol-init");
  // FFmpeg's own words name the side (phrasing captured from a
  // real ffmpeg run): output '-' through the missing pipe
  // protocol is a broken payload even for a remote input, and
  // must not be retried with a fresh URL.
  CHECK(loma::classifyFfmpegStage(
            "[out#0/f32le @ 0x0] Error opening output -: Protocol "
            "not found Error opening output file -. Error opening "
            "output files: Protocol not found",
            8, true) == "output-pipe-init");
  CHECK(loma::classifyFfmpegStage(
            "[pipe @ 0x0] Protocol not found", 8, true) ==
        "output-pipe-init");
  CHECK(loma::classifyFfmpegStage(
            "[in#0 @ 0x0] Error opening input: Protocol not found "
            "Error opening input file https://host/<redacted>. "
            "Error opening input files: Protocol not found",
            8, true) == "input-protocol-init");
  CHECK(loma::classifyFfmpegStage(
            "[https @ 0x0] Protocol not found", 8, true) ==
        "input-protocol-init");
  // Bare message, local file: only the pipe output can be the
  // missing protocol.
  CHECK(loma::classifyFfmpegStage("Protocol not found", 8, false) ==
        "output-pipe-init");
  // Missing f32le muxer: output-side payload failure, distinct
  // stage (the pipe itself may be present).
  CHECK(loma::classifyFfmpegStage(
            "[AVFormatContext @ 0x0] Requested output format "
            "'f32le' is not known. [out#0 @ 0x0] Error "
            "initializing the muxer for pipe:: Invalid argument "
            "Error opening output file -.",
            234, true) == "output-format-init");
  // Missing pcm_f32le encoder / resample filter: same permanent
  // output-side payload family as the missing muxer (phrasing
  // captured from a real ffmpeg run).
  CHECK(loma::classifyFfmpegStage(
            "[aost#0:0 @ 0x0] Unknown encoder 'pcm_f32le' "
            "[aost#0:0 @ 0x0] Error selecting an encoder "
            "Error opening output files: Encoder not found",
            8, true) == "output-format-init");
  CHECK(loma::classifyFfmpegStage(
            "[AVFilterGraph @ 0x0] No such filter: 'aresample' "
            "Error opening output files: Filter not found",
            8, true) == "output-filter-init");
  // Android launcher fail-closed without a CA bundle.
  CHECK(loma::classifyFfmpegStage(
            "loma-ffmpeg-launcher: https input without readable "
            "CA bundle (stage=ca-bundle)",
            126, true) == "ca-bundle");
  CHECK(loma::classifyFfmpegStage("TLS handshake failed", 1, true) ==
        "tls-handshake");
  CHECK(loma::classifyFfmpegStage("Server returned 403 Forbidden", 1,
                                   true) == "http-open");
  CHECK(loma::classifyFfmpegStage("Invalid data found", 1, false) ==
        "container-probe");
}
