#include <chrono>
#include <thread>
#include <vector>

#include "AudioEngine.hpp"
#include "FakeSource.hpp"
#include "Mixer.hpp"
#include "TestHarness.hpp"

using namespace loma;
using test::FakeSource;

namespace {
std::vector<float> renderAll(Mixer& mixer, std::uint64_t frames) {
  std::vector<float> out(frames * kChannels);
  mixer.render(out.data(), frames);
  return out;
}
} // namespace

TEST(crossfade_normal) { // case 6
  FakeSource cur(6000, 0.0f), nxt(6000, 1.0f);
  cur.setEof(true); nxt.setEof(true);
  Mixer mixer(cur, nxt, CrossfadePlan{2000, 4000, 6000}, 0);
  auto out = renderAll(mixer, 8000);
  CHECK(mixer.phase() == Phase::After);
  CHECK_NEAR(out[0], 0.0, 1e-6);                       // current solo
  CHECK_NEAR(out[2000 * kChannels], 0.0, 1e-4);        // fade start: next gain 0
  CHECK(out[4000 * kChannels] > 0.3f);                 // mid-fade audible
  CHECK_NEAR(out[5999 * kChannels], Mixer::softLimit(1.0f), 1e-4); // fade end
  CHECK(mixer.underrunCurrent() == 0 && mixer.underrunNext() == 0);
}

TEST(crossfade_short_track) { // case 7
  auto plan = planCrossfade(2, 4, kSampleRate);
  CHECK(plan.has_value());
  FakeSource cur(2 * kSampleRate, 0.0f), nxt(2 * kSampleRate, 1.0f);
  cur.setEof(true); nxt.setEof(true);
  Mixer mixer(cur, nxt, *plan, 0);
  auto out = renderAll(mixer, 2 * kSampleRate);
  CHECK(mixer.phase() == Phase::After);
  CHECK_NEAR(out.back(), Mixer::softLimit(1.0f), 1e-3);
}

TEST(current_ends_early) { // case 8: metadata said 6000, real EOF at 1000
  FakeSource cur(1000, 0.0f), nxt(6000, 1.0f);
  cur.setEof(true); nxt.setEof(true);
  Mixer mixer(cur, nxt, CrossfadePlan{2000, 4000, 6000}, 0);
  auto out = renderAll(mixer, 3000);
  // No planned silence between 1000 and 2000: fade started at real EOF,
  // so by frame 1500 next is already audible.
  CHECK(out[1500 * kChannels] > 0.05f);
  CHECK(mixer.phase() == Phase::After); // current already EOF: no dip
}

TEST(next_not_ready_delays_fade) { // case 9
  FakeSource cur(100000, 0.5f), nxt(0, 1.0f); // next: no data, not EOF
  Mixer mixer(cur, nxt, CrossfadePlan{2000, 4000, 6000}, 1000);
  auto out = renderAll(mixer, 4000);
  CHECK(mixer.phase() == Phase::Before);      // still waiting
  CHECK_NEAR(out[3000 * kChannels], Mixer::softLimit(0.5f), 1e-6); // current solo, no silence
  nxt.addFrames(100000);
  renderAll(mixer, 100);
  CHECK(mixer.phase() == Phase::Crossfading); // starts once ready
}

TEST(underrun_during_crossfade_holds_clock) { // case 10
  FakeSource cur(100000, 0.5f), nxt(500, 1.0f); // next runs dry mid-fade
  Mixer mixer(cur, nxt, CrossfadePlan{0, 4000, 4000}, 0);
  auto out = renderAll(mixer, 2000);
  CHECK(mixer.phase() == Phase::Crossfading);
  CHECK(mixer.underrunNext() > 0);
  // Current still audible during the hold (no silence, no clock jump):
  CHECK(out[1500 * kChannels] > 0.1f);
  nxt.addFrames(100000); // data returns: fade resumes and completes
  renderAll(mixer, 10000);
  CHECK(mixer.phase() == Phase::After);
}

TEST(simultaneous_eof) { // case 11
  FakeSource cur(1000, 0.5f), nxt(1000, 0.5f);
  cur.setEof(true); nxt.setEof(true);
  Mixer mixer(cur, nxt, CrossfadePlan{500, 500, 1000}, 0);
  renderAll(mixer, 5000);
  CHECK(mixer.done());
}

TEST(shutdown_during_playback) { // case 14: real FFmpeg + engine stop
  AudioEngine engine;
  EngineConfig config;
  config.currentInput = "../a.m4a"; // relative to build dir's parent in ctest? see below
  config.nextInput = "../b.m4a";
  config.currentDurationSeconds = 6;
  // Tests run from the build directory; prototype root is its parent's
  // parent when built in LomaAudioEngine/build. Try both layouts.
  bool started = engine.start(config);
  if (!started) {
    config.currentInput = "../../a.m4a";
    config.nextInput = "../../b.m4a";
    started = engine.start(config);
  }
  if (!started) {
    config.currentInput = "a.m4a";
    config.nextInput = "b.m4a";
    started = engine.start(config);
  }
  CHECK(started);
  if (!started) return;
  std::this_thread::sleep_for(std::chrono::milliseconds(300));
  const auto t0 = std::chrono::steady_clock::now();
  engine.stop(); // must be bounded, no hang, no leftover FFmpeg
  const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now() - t0);
  CHECK(elapsed.count() < 5000);
}

TEST(crossfade_golden_render_unchanged) {
  // Bit-exact pin: a plain crossfade plan renders exactly the
  // equal-power sum
  // of the two decks through softLimit, frame for frame.
  FakeSource srcA(96000, 0.4f), srcB(96000, -0.3f);
  TransitionPlan plan;
  plan.kind = TransitionKind::Crossfade;
  plan.crossfade = CrossfadePlan{0, 48000, 96000};
  Mixer mixer(srcA, srcB, plan, 0);
  std::vector<float> out(48000 * kChannels);
  mixer.render(out.data(), 48000);
  for (std::uint64_t i = 0; i < 48000; ++i) {
    float gA, gB;
    Mixer::gains(static_cast<double>(i) / 47999.0, gA, gB);
    const float expected = Mixer::softLimit(0.4f * gA + -0.3f * gB);
    CHECK(out[i * kChannels] == expected);
    if (out[i * kChannels] != expected) break;
  }
}

TEST(crossfade_audit_observability) {
  // Diagnostic mirrors only: updatePlan/nextReady/gains/fade
  // position are observable without changing rendered samples
  // (golden test above pins the samples bit-exactly).
  FakeSource srcA(96000, 0.4f), srcB(96000, -0.3f);
  TransitionPlan plan;
  plan.kind = TransitionKind::Crossfade;
  plan.crossfade = CrossfadePlan{48000, 48000, 96000};
  Mixer mixer(srcA, srcB, plan, 24000);
  CHECK(mixer.updatePlanCalls() == 0);
  TransitionPlan refined = plan;
  refined.crossfade.startFrame = 0;
  CHECK(mixer.updatePlan(refined));
  CHECK(mixer.updatePlanCalls() == 1);
  CHECK(mixer.updatePlanAccepted() == 1);
  CHECK(mixer.updatePlanRejected() == 0);
  CHECK(mixer.lastUpdatePlanStartFrame() == 0);
  CHECK(mixer.lastUpdatePlanFadeFrames() == 48000);
  std::vector<float> out(24000 * kChannels);
  mixer.render(out.data(), 24000); // adopts plan, fades halfway
  CHECK(mixer.phase() == Phase::Crossfading);
  CHECK(mixer.nextReadyEvaluations() >= 1);
  CHECK(mixer.lastNextReady());
  CHECK(mixer.lastNextAvailableFrames() >= 24000);
  CHECK(mixer.fadePositionFrames() == 24000);
  CHECK(mixer.activeFadeFrames() == 48000);
  float gA, gB;
  Mixer::gains(23999.0 / 47999.0, gA, gB);
  CHECK_NEAR(mixer.gainCurrent(), gA, 1e-6);
  CHECK_NEAR(mixer.gainNext(), gB, 1e-6);
  CHECK(mixer.fadeArmed());
  // updatePlan during the fade is rejected and recorded.
  CHECK(!mixer.updatePlan(plan));
  CHECK(mixer.updatePlanCalls() == 2);
  CHECK(mixer.updatePlanRejected() == 1);
  mixer.render(out.data(), 24000); // completes the fade
  CHECK(mixer.phase() == Phase::After);
  CHECK(mixer.gainCurrent() == 0.0f);
  CHECK(mixer.gainNext() == 1.0f);
  CHECK(mixer.fadePositionFrames() == 48000);
}
