#include <limits>
#include <vector>

#include "AudioEngine.hpp"
#include "FakeSource.hpp"
#include "Mixer.hpp"
#include "TestHarness.hpp"

using namespace loma;
using test::FakeSource;

TEST(plan_validation) { // duration/fade validation incl. NaN/inf/short
  CHECK(!planCrossfade(std::numeric_limits<double>::quiet_NaN(), 4, kSampleRate));
  CHECK(!planCrossfade(std::numeric_limits<double>::infinity(), 4, kSampleRate));
  CHECK(!planCrossfade(-1, 4, kSampleRate));
  CHECK(!planCrossfade(0, 4, kSampleRate));
  auto normal = planCrossfade(6, 4, kSampleRate);
  CHECK(normal && normal->startFrame == 2 * kSampleRate);
  CHECK(normal && normal->fadeFrames == 4 * kSampleRate);
  auto shortTrack = planCrossfade(2, 4, kSampleRate); // case 7 (plan side)
  CHECK(shortTrack && shortTrack->startFrame == 0);
  CHECK(shortTrack && shortTrack->fadeFrames == 2 * kSampleRate);
  auto tinyFade = planCrossfade(6, 0, kSampleRate);
  CHECK(tinyFade && tinyFade->fadeFrames == 0); // fade 0 = crossfade off
}

TEST(curve_endpoints_and_one_frame) {
  float a, b;
  Mixer::gains(0.0, a, b); CHECK(a == 1.0f && b == 0.0f);
  Mixer::gains(1.0, a, b); CHECK(a == 0.0f && b == 1.0f);
  Mixer::gains(0.5, a, b);
  CHECK_NEAR(a * a + b * b, 1.0, 1e-6); // equal power
  // 1-frame fade: single output frame is fully next, no discontinuity.
  FakeSource cur(100, 0.25f), nxt(100, 0.75f);
  cur.setEof(true); nxt.setEof(true);
  Mixer mixer(cur, nxt, CrossfadePlan{0, 1, 100}, 0);
  std::vector<float> out(2 * kChannels);
  mixer.render(out.data(), 2);
  CHECK_NEAR(out[0], Mixer::softLimit(0.75f), 1e-6);
}

TEST(no_clipping_full_scale) { // case 15
  FakeSource cur(48000, 1.0f), nxt(48000, 1.0f);
  Mixer mixer(cur, nxt, CrossfadePlan{0, 48000, 48000}, 0);
  std::vector<float> out(48000 * kChannels);
  mixer.render(out.data(), 48000);
  float peak = 0;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak < 1.0f);
  CHECK(peak > 0.8f); // not over-attenuated either
}

TEST(block_larger_than_scratch) { // extra: > SCRATCH_FRAMES
  FakeSource cur(100000, 0.5f), nxt(100000, 0.5f);
  cur.setEof(true); nxt.setEof(true);
  Mixer mixer(cur, nxt, CrossfadePlan{50000, 10000, 60000}, 0);
  std::vector<float> out(30000 * kChannels);
  mixer.render(out.data(), 30000); // >> 1024 scratch
  CHECK(mixer.outputFrames() == 30000);
  CHECK(mixer.phase() == Phase::Before);
}

TEST(ffmpeg_init_failure) { // case 12
  Deck deck;
  DecoderConfig config;
  config.ffmpegPath = "/nonexistent/ffmpeg-xyz";
  config.input = "whatever.m4a";
  CHECK(!deck.open(config));
}

TEST(device_init_failure_invalid_config) { // case 13 (engine level)
  AudioEngine engine;
  EngineConfig config;
  config.currentInput = "a.m4a";
  config.nextInput = "b.m4a";
  config.currentDurationSeconds = std::numeric_limits<double>::quiet_NaN();
  CHECK(!engine.start(config));
  CHECK(!engine.lastError().empty());
}
