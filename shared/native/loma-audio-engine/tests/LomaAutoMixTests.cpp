// LomaAutoMixEngine tests: planner scoring, stretch quality
// (pitch/RMS/continuity on synthetic signals), cache, and a
// a render test pinning plain-crossfade wiring.
#include <cmath>
#include <cstring>
#include <limits>
#include <vector>

#include "FakeSource.hpp"
#include "LomaAutoMixEngine.hpp"
#include "Mixer.hpp"
#include "PcmAnalyzer.hpp"
#include "TestHarness.hpp"

using namespace loma;
namespace {
constexpr double kPi = 3.14159265358979323846;
std::vector<float> sine(double seconds, double amp, double freq) {
  const int frames = static_cast<int>(seconds * kSampleRate);
  std::vector<float> v(static_cast<std::size_t>(frames) * kChannels);
  for (int i = 0; i < frames; ++i) {
    const float s = static_cast<float>(
        amp * std::sin(2 * kPi * freq * i / kSampleRate));
    v[static_cast<std::size_t>(i) * kChannels] = s;
    v[static_cast<std::size_t>(i) * kChannels + 1] = s;
  }
  return v;
}
TrackFeatures features(double bpm, double tailVocal, double headVocal) {
  TrackFeatures f;
  f.analyzed = true;
  f.complete = true;
  f.analyzedToSeconds = 180;
  f.analyzerVersion = automix::kAnalyzerVersion;
  f.bpm = bpm;
  f.bpmConfidence = 0.9;
  for (double t = 0; t < 180; t += 60.0 / bpm) f.beatTimesSeconds.push_back(t);
  for (double t = 0; t < 180; t += 240.0 / bpm) f.barTimesSeconds.push_back(t);
  for (double t = 0; t < 180; t += 960.0 / bpm)
    f.phraseTimesSeconds.push_back(t);
  f.phraseConfidence = 0.8;
  f.loudnessDb = -14.0;
  f.peakDb = -1.0;
  f.energy = f.headEnergy = f.tailEnergy = 0.6;
  f.tailVocalActivity = tailVocal;
  f.headVocalActivity = headVocal;
  f.vocalCurvePerSecond.assign(180, static_cast<float>(tailVocal));
  return f;
}
TransitionRequest request() {
  TransitionRequest req;
  req.mode = TransitionMode::AutoMix;
  req.hasNext = true;
  req.currentPositionSeconds = 100;
  req.currentDurationSeconds = 180;
  req.nextDurationSeconds = 180;
  req.automixSeconds = 12;
  return req;
}
} // namespace

TEST(loma_automix_stretch_rate_limits) {
  CHECK_NEAR(automix::stretchRateFor(features(120, 0, 0),
                                     features(124.8, 0, 0)),
             120.0 / 124.8, 1e-9); // ~3.8% inside limit
  CHECK(automix::stretchRateFor(features(120, 0, 0),
                                features(140, 0, 0)) == 1.0);
  CHECK(automix::stretchRateFor(features(120, 0, 0),
                                features(120, 0, 0)) == 1.0);
  auto low = features(124.8, 0, 0);
  low.bpmConfidence = 0.1;
  CHECK(automix::stretchRateFor(features(120, 0, 0), low) == 1.0);
}

TEST(loma_automix_planner_stretches_close_tempi) {
  auto plan = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.1, 0.1), features(124.8, 0.1, 0.1));
  CHECK(plan.kind == TransitionKind::AutoMix);
  CHECK(plan.timeStretchRatio != 1.0);
  CHECK(std::fabs(plan.timeStretchRatio - 1.0) <= 0.04);
  CHECK(plan.fadeSeconds > 0);
}

TEST(loma_automix_planner_vocal_clash_shortens) {
  auto clean = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.0, 0.0), features(120, 0.0, 0.0));
  auto clash = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.9, 0.9), features(120, 0.9, 0.9));
  CHECK(clash.fadeSeconds < clean.fadeSeconds);
  CHECK(clash.vocalOverlapSeconds > clean.vocalOverlapSeconds);
}

TEST(loma_automix_planner_far_tempi_fallback_no_stretch) {
  auto plan = automix::TransitionPlanner{}.plan(
      request(), features(100, 0.1, 0.1), features(140, 0.1, 0.1));
  CHECK(plan.timeStretchRatio == 1.0);
  CHECK(plan.kind == TransitionKind::AutoMixFallback);
}

TEST(loma_automix_processor_pitch_preserved) {
  for (double rate : {0.96, 0.98, 1.02, 1.04}) {
    automix::AutoMixProcessor proc;
    auto in = sine(6, 0.5, 440);
    const std::uint64_t prime =
        static_cast<std::uint64_t>(proc.primeFrames(rate));
    proc.prime(in.data(), prime, rate);
    std::vector<float> out;
    std::uint64_t inPos = prime;
    double remainder = 0;
    while (inPos + 2000 < in.size() / kChannels) {
      const std::uint64_t chunk = 480;
      const double wanted = chunk * rate + remainder;
      const auto inChunk = static_cast<std::uint64_t>(wanted);
      remainder = wanted - inChunk;
      std::vector<float> block(chunk * kChannels);
      proc.process(in.data() + inPos * kChannels, inChunk, block.data(),
                   chunk);
      out.insert(out.end(), block.begin(), block.end());
      inPos += inChunk;
    }
    double rms = 0, peak = 0;
    int crossings = 0;
    const std::size_t begin = 4800;
    for (std::size_t i = begin; i < out.size() / kChannels; ++i) {
      const float s = out[i * kChannels];
      CHECK(std::isfinite(s));
      rms += s * s;
      peak = std::max(peak, std::fabs(static_cast<double>(s)));
      if (out[(i - 1) * kChannels] <= 0 && s > 0) ++crossings;
    }
    const double seconds =
        static_cast<double>(out.size() / kChannels - begin) / kSampleRate;
    const double freq = crossings / seconds;
    CHECK_NEAR(freq, 440.0, 6.0); // pitch preserved, not rate-shifted
    CHECK(peak < 0.75);
    CHECK(std::sqrt(rms / (out.size() / kChannels - begin)) > 0.25);
  }
}

TEST(loma_automix_cache_bounded_and_versioned) {
  automix::AnalysisCache cache(4);
  for (int i = 0; i < 10; ++i) {
    auto f = features(120, 0, 0);
    f.analyzedToSeconds = 10 + i;
    cache.reconcile("track" + std::to_string(i), f);
  }
  CHECK(cache.size() <= 4);
  auto richer = features(120, 0, 0);
  richer.analyzedToSeconds = 100;
  cache.reconcile("keep", richer);
  auto poorer = features(120, 0, 0);
  poorer.analyzedToSeconds = 5;
  CHECK(cache.reconcile("keep", poorer).analyzedToSeconds == 100);
}

TEST(loma_automix_analyzer_curves) {
  PcmAnalyzer analyzer(0);
  auto in = sine(3, 0.5, 440);
  analyzer.feed(in.data(), in.size() / kChannels);
  auto f = analyzer.snapshot(true);
  CHECK(f.analyzerVersion == 2);
  CHECK(!f.vocalCurvePerSecond.empty());
  CHECK(f.vocalCurvePerSecond.size() == f.energyCurvePerSecond.size());
}

TEST(crossfade_golden_render_unchanged) {
  // Bit-exact pin: plain crossfade plan (ratio 1, no bass, unit
  // gains) renders exactly the equal-power sum through softLimit.
  test::FakeSource srcA(96000, 0.4f), srcB(96000, -0.3f);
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
  CHECK(mixer.stretchRate() == 1.0);
}

namespace {
// Vector-backed source for impulse/burst timing tests.
class VectorSource final : public FrameSource {
 public:
  explicit VectorSource(std::vector<float> data) : data_(std::move(data)) {}
  void setEof(bool eof) { eof_ = eof; }
  std::uint64_t consumed() const { return pos_; }
  std::uint64_t readFrames(float* dst, std::uint64_t frames) noexcept override {
    const std::uint64_t total = data_.size() / kChannels;
    const std::uint64_t take = std::min(frames, total - pos_);
    std::memcpy(dst, data_.data() + pos_ * kChannels,
                static_cast<std::size_t>(take) * kChannels * sizeof(float));
    if (take < frames)
      std::memset(dst + take * kChannels, 0,
                  static_cast<std::size_t>(frames - take) * kChannels *
                      sizeof(float));
    pos_ += take;
    return take;
  }
  std::uint64_t available() const noexcept override {
    return data_.size() / kChannels - pos_;
  }
  bool exhausted() const noexcept override {
    return eof_ && pos_ >= data_.size() / kChannels;
  }

 private:
  std::vector<float> data_;
  std::uint64_t pos_ = 0;
  bool eof_ = false;
};
TransitionPlan stretchPlan(double ratio, std::uint64_t fadeFrames) {
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.requestedMode = TransitionMode::AutoMix;
  plan.crossfade = CrossfadePlan{0, fadeFrames, fadeFrames * 4};
  plan.timeStretchRatio = ratio;
  return plan;
}
} // namespace

TEST(loma_automix_drain_skips_no_audio) {
  // Burst at input frame 192000 of the next track must sound at
  // the output frame the rate integral predicts (~186592
  // after the 4096-frame flush-decay trim); the
  // old tail-discard sounded it ~7372 frames early.
  auto nextData = sine(8, 0.0, 440);
  for (std::uint64_t i = 192000; i < 196800; ++i) {
    const float s = static_cast<float>(
        0.9 * std::sin(2 * kPi * 1000 * i / kSampleRate));
    nextData[i * kChannels] = s;
    nextData[i * kChannels + 1] = s;
  }
  test::FakeSource srcA(48000 * 8, 0.0f);
  VectorSource srcB(nextData);
  Mixer mixer(srcA, srcB, stretchPlan(1.04, 48000), 0);
  std::vector<float> out(48000 * 8 * kChannels, 0.0f);
  for (std::uint64_t done = 0; done < 48000 * 8; done += 1024)
    mixer.render(out.data() + done * kChannels, 1024);
  std::uint64_t firstLoud = UINT64_MAX;
  for (std::uint64_t i = 160000; i < 48000 * 8; ++i)
    if (std::fabs(out[i * kChannels]) > 0.2f) { firstLoud = i; break; }
  CHECK(firstLoud != UINT64_MAX);
  CHECK_NEAR(static_cast<double>(firstLoud), 186592.0, 3000.0);
  // Position clock caught up with the deck after the drain.
  CHECK(mixer.nextPositionFrames() == srcB.consumed());
}

TEST(loma_automix_eof_tail_drained_and_block_filled) {
  test::FakeSource srcA(48000 * 8, 0.0f);
  auto nextData = sine(3, 0.5, 440); // 144000 frames, then EOF
  VectorSource srcB(nextData);
  srcB.setEof(true);
  Mixer mixer(srcA, srcB, stretchPlan(1.04, 48000), 0);
  std::vector<float> block(8192 * kChannels);
  bool sawSentinelAfterDone = false;
  for (int i = 0; i < 200 && !mixer.done(); ++i) {
    std::fill(block.begin(), block.end(), 0.777f);
    mixer.render(block.data(), 8192);
    if (mixer.done())
      for (float s : block)
        if (s == 0.777f) sawSentinelAfterDone = true;
  }
  CHECK(mixer.done());
  CHECK(!sawSentinelAfterDone); // rest of block zero-filled
  CHECK(mixer.nextPositionFrames() == 144000); // tail heard, not cut
}

TEST(loma_automix_next_dies_mid_fade_current_direct) {
  test::FakeSource srcA(48000 * 8, 0.4f);
  test::FakeSource srcB(48000, 0.4f); // dies 1 s into a 4 s fade
  srcB.setEof(true);
  Mixer mixer(srcA, srcB, stretchPlan(1.04, 48000 * 4), 0);
  std::vector<float> out(48000 * 3 * kChannels);
  for (std::uint64_t done = 0; done < 48000 * 3;) {
    const std::uint64_t n = std::min<std::uint64_t>(1024, 48000 * 3 - done);
    mixer.render(out.data() + done * kChannels, n);
    done += n;
  }
  // Current consumed exactly one frame per output frame: it was
  // never fed through the dead next deck's stretch processor.
  CHECK(mixer.currentPositionFrames() == 48000 * 3);
}

TEST(loma_automix_planner_caps_and_mismatch_shortens) {
  auto unknown = features(124.8, 0.1, 0.1);
  unknown.analyzed = false;
  auto planUnknown = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.1, 0.1), unknown);
  CHECK(planUnknown.fadeSeconds <= 6.0);
  auto mismatch = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.0, 0.0), features(126, 0.0, 0.0));
  CHECK(mismatch.kind == TransitionKind::AutoMixFallback);
  CHECK(mismatch.fadeSeconds <= 4.01); // drift caps, floor keeps it audible
  CHECK(mismatch.fadeSeconds >= 3.99);
}

TEST(loma_automix_cache_complete_survives_incomplete) {
  automix::AnalysisCache cache(4);
  auto complete = features(120, 0, 0);
  complete.analyzedToSeconds = 100;
  cache.reconcile("t", complete);
  auto window = features(120, 0, 0);
  window.complete = false;
  window.analyzedFromSeconds = 50;
  window.analyzedToSeconds = 200;
  auto kept = cache.reconcile("t", window);
  CHECK(kept.complete);
  CHECK(kept.analyzedToSeconds == 100);
}

TEST(loma_automix_crossfade_allocates_no_processor) {
  test::FakeSource srcA(96000, 0.4f), srcB(96000, 0.4f);
  TransitionPlan cross;
  cross.kind = TransitionKind::Crossfade;
  cross.requestedMode = TransitionMode::Crossfade;
  cross.crossfade = CrossfadePlan{0, 48000, 96000};
  Mixer crossMixer(srcA, srcB, cross, 0);
  CHECK(!crossMixer.hasStretchProcessor());
  Mixer autoMixer(srcA, srcB, stretchPlan(1.0, 48000), 0);
  CHECK(autoMixer.hasStretchProcessor());
}

TEST(loma_automix_drain_content_not_silence) {
  // Constant sine next track: every 1024-frame block through
  // fade, return ramp and drain must carry audio (per-block
  // flush() once emitted one block then ~131 ms of silence).
  test::FakeSource srcA(48000 * 8, 0.0f);
  VectorSource srcB(sine(8, 0.5, 440));
  Mixer mixer(srcA, srcB, stretchPlan(1.04, 48000), 0);
  std::vector<float> block(1024 * kChannels);
  double minRmsAfterFade = 1e9;
  for (std::uint64_t done = 0; done < 48000 * 5; done += 1024) {
    mixer.render(block.data(), 1024);
    if (done >= 48000) {
      double rms = 0;
      for (std::uint64_t i = 0; i < 1024; ++i)
        rms += block[i * kChannels] * block[i * kChannels];
      minRmsAfterFade =
          std::min(minRmsAfterFade, std::sqrt(rms / 1024));
    }
  }
  CHECK(minRmsAfterFade > 0.1);
}

TEST(loma_automix_next_transition_after_drain_stretches) {
  // Simulate promotion + prepareNext: take stretch state from
  // the fading mixer, adopt into a new mixer whose plan has its
  // own stretch fade starting after the return ramp. The second
  // fade must actually stretch and account position.
  test::FakeSource srcA(48000 * 8, 0.0f);
  VectorSource srcB(sine(16, 0.5, 440));
  Mixer first(srcA, srcB, stretchPlan(1.04, 48000), 0);
  std::vector<float> block(1024 * kChannels);
  for (std::uint64_t done = 0; done < 48000; done += 1024)
    first.render(block.data(), 1024);
  auto state = first.takeStretchState();
  test::FakeSource srcC(48000 * 16, 0.0f);
  TransitionPlan plan = stretchPlan(0.97, 48000);
  plan.crossfade.startFrame = 48000 * 4; // after ramp-back+drain
  Mixer second(srcB, srcC, plan, 0);
  second.adoptStretchState(std::move(state));
  for (std::uint64_t done = 0; done < 48000 * 6; done += 1024)
    second.render(block.data(), 1024);
  CHECK(second.phase() == Phase::After);
  CHECK(second.nextPositionFrames() > 40000); // not frozen at 0
  CHECK(second.stretchActive());               // second fade primed
}

TEST(loma_automix_fade_waits_for_return_ramp) {
  // Fade scheduled immediately while current deck is still in
  // its stretch return ramp: it must hold until the drain ends,
  // never feed next through current's processor.
  test::FakeSource srcA(48000 * 8, 0.0f);
  VectorSource srcB(sine(16, 0.5, 440));
  Mixer first(srcA, srcB, stretchPlan(1.04, 48000), 0);
  std::vector<float> block(1024 * kChannels);
  for (std::uint64_t done = 0; done < 48000; done += 1024)
    first.render(block.data(), 1024);
  auto state = first.takeStretchState();
  VectorSource srcC(sine(16, 0.5, 330));
  TransitionPlan plan = stretchPlan(1.0, 48000);
  plan.crossfade.startFrame = 0; // wants to fade right now
  Mixer second(srcB, srcC, plan, 0);
  second.adoptStretchState(std::move(state));
  std::uint64_t rendered = 0;
  while (second.phase() == Phase::Before && rendered < 48000 * 5) {
    second.render(block.data(), 1024);
    rendered += 1024;
  }
  // Hold consumed the whole planned fade window, so the fade
  // shrinks to the minimum and may complete within one block.
  CHECK(second.phase() != Phase::Before);
  CHECK(rendered >= 48000 * 2); // held for the 2 s return ramp
  CHECK(srcC.consumed() <= 2048); // next untouched until fade block
}

TEST(loma_automix_planner_exit_invariant) {
  // Fade always ends at the exit point; alignment/caps must
  // never truncate the current track's tail.
  for (double duration : {103.0, 105.5, 107.9, 110.0, 120.0}) {
    auto req = request();
    req.currentDurationSeconds = duration;
    req.automixSeconds = 6;
    auto plan = automix::TransitionPlanner{}.plan(
        req, features(120, 0.1, 0.1), features(120, 0.1, 0.1));
    CHECK_NEAR(plan.exitSeconds, duration, 0.01);
    CHECK_NEAR(plan.startInSeconds + plan.fadeSeconds,
               duration - req.currentPositionSeconds, 0.01);
  }
}

TEST(loma_automix_drain_splice_no_dip) {
  // 256-frame RMS windows through the drain->direct splice must
  // stay near steady level at every ratio/frequency (flush
  // window-out + phase cancellation once dipped to 0.18x).
  for (double ratio : {0.96, 0.98, 1.02, 1.04}) {
    for (double freq : {110.0, 440.0, 1000.0}) {
      test::FakeSource srcA(48000 * 8, 0.0f);
      VectorSource srcB(sine(8, 0.5, freq));
      Mixer mixer(srcA, srcB, stretchPlan(ratio, 48000), 0);
      std::vector<float> out(48000 * 5 * kChannels);
      for (std::uint64_t done = 0; done < 48000 * 5;) {
        const std::uint64_t n =
            std::min<std::uint64_t>(1024, 48000 * 5 - done);
        mixer.render(out.data() + done * kChannels, n);
        done += n;
      }
      double minRms = 1e9;
      for (std::uint64_t start = 48000; start + 256 <= 48000 * 5;
           start += 256) {
        double rms = 0;
        for (std::uint64_t i = start; i < start + 256; ++i)
          rms += out[i * kChannels] * out[i * kChannels];
        minRms = std::min(minRms, std::sqrt(rms / 256));
      }
      // Steady sine RMS through softLimit/headroom ~0.315.
      CHECK(minRms > 0.22);
    }
  }
}

TEST(loma_automix_splice_no_click) {
  // Max sample-to-sample jump through the drain splice must
  // stay near the sine's natural step (content skip once
  // produced jumps up to 124x).
  for (double ratio : {0.96, 1.04}) {
    test::FakeSource srcA(48000 * 8, 0.0f);
    VectorSource srcB(sine(8, 0.5, 440));
    Mixer mixer(srcA, srcB, stretchPlan(ratio, 48000), 0);
    std::vector<float> out(48000 * 5 * kChannels);
    for (std::uint64_t done = 0; done < 48000 * 5;) {
      const std::uint64_t n =
          std::min<std::uint64_t>(1024, 48000 * 5 - done);
      mixer.render(out.data() + done * kChannels, n);
      done += n;
    }
    double maxJump = 0;
    for (std::uint64_t i = 48000 * 3; i < 48000 * 4; ++i)
      maxJump = std::max(
          maxJump, std::fabs(static_cast<double>(out[(i + 1) * kChannels] -
                                                 out[i * kChannels])));
    CHECK(maxJump < 0.05); // natural step ~0.02 at 440 Hz
  }
}

TEST(loma_automix_planner_nonfinite_features) {
  auto bad = features(120, 0.1, 0.1);
  bad.bpm = std::numeric_limits<double>::infinity();
  bad.loudnessDb = std::numeric_limits<double>::quiet_NaN();
  bad.vocalCurvePerSecond.assign(180, std::numeric_limits<float>::quiet_NaN());
  bad.beatTimesSeconds = {1e308};
  auto plan = automix::TransitionPlanner{}.plan(
      request(), bad, features(120, 0.1, 0.1));
  CHECK(std::isfinite(plan.nextGainLinear));
  CHECK(std::isfinite(plan.planScore));
  CHECK(std::isfinite(plan.vocalOverlapSeconds));
  CHECK(std::isfinite(plan.entrySeconds));
}

// Round-9 regressions: splice-only Current-owned replay must be
// dropped on skip (not carried into the promoted track), and an
// entry-skip remainder on the skip path is discarded as data
// arrives instead of being heard.
TEST(automix_skip_drops_current_splice_replay) {
  test::FakeSource current(48000 * 30, 0.8f), next(48000 * 30, 0.2f);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.crossfade = {0, 48000};
  plan.nextGainLinear = 1.0f;
  plan.timeStretchRatio = 0.97;
  plan.requestedMode = TransitionMode::AutoMix;
  Mixer mixer(current, next, plan);
  // Construct the real splice-only Current-owned replay state.
  Mixer::StretchState state;
  state.primed = false;
  state.spliceLag = -2000;
  state.spliceOwner = Mixer::StretchOwner::Current;
  state.inputHistory.fill(0.8f);
  mixer.adoptStretchState(std::move(state));
  CHECK(mixer.stretchActive());
  std::vector<float> out(256 * 2);
  mixer.requestSkipToNext();
  mixer.render(out.data(), 256);
  CHECK(mixer.phase() == Phase::After);
  CHECK(!mixer.stretchActive());
}

TEST(automix_skip_entry_skip_remainder_discarded) {
  test::FakeSource current(48000 * 30, 0.8f);
  test::FakeSource next(2000, 0.2f);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.crossfade = {0, 48000};
  plan.nextGainLinear = 1.0f;
  plan.nextEntrySkipFrames = 5000;
  plan.requestedMode = TransitionMode::AutoMix;
  Mixer mixer(current, next, plan);
  mixer.requestSkipToNext();
  std::vector<float> out(4096 * 2);
  mixer.render(out.data(), 4096);
  CHECK(mixer.phase() == Phase::After);
  // Only 2000 of the 5000 entry skip were available: silence.
  float peak = 0.0f;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak < 0.01f);
  next.addFrames(48000);
  mixer.render(out.data(), 4096);
  // Remainder discarded first, then the track sounds.
  CHECK(mixer.nextPositionFrames() >= 5000);
  peak = 0.0f;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak > 0.1f);
}

TEST(loma_automix_planner_dj_processing_by_vocal_risk) {
  auto clash = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.9, 0.9), features(120, 0.9, 0.9));
  CHECK(clash.bassSwapStrength == 1.0);
  CHECK(clash.vocalDuckStrength > 0.5);
  CHECK(clash.fadeShape < 1.0); // outgoing vocal clears early
  auto clean = automix::TransitionPlanner{}.plan(
      request(), features(120, 0.0, 0.0), features(120, 0.0, 0.0));
  CHECK(clean.bassSwapStrength == 1.0);
  CHECK(clean.vocalDuckStrength == 0.0);
  CHECK(clean.fadeShape > 1.0); // full instrumental blend
  // Plain Crossfade never carries DJ processing.
  auto req = request();
  req.mode = TransitionMode::Crossfade;
  req.crossfadeSeconds = 4.0;
  auto xf = planTransition(req, features(120, 0.9, 0.9),
                           features(120, 0.9, 0.9));
  CHECK(xf.bassSwapStrength == 0.0);
  CHECK(xf.vocalDuckStrength == 0.0);
  CHECK(xf.fadeShape == 1.0);
}

TEST(loma_automix_planner_entry_cue_avoids_vocal) {
  // Incoming vocal for the first 8 s, then instrumental: the
  // entry cue must skip to the clean region instead of stacking
  // both lines for the whole fade.
  auto cur = features(120, 0.9, 0.0);
  auto nxt = features(120, 0.0, 0.9);
  // features() fills the curve with the tail value; set the
  // head curve explicitly: vocal 0-8 s, instrumental after.
  for (int i = 0; i < 8; ++i) nxt.vocalCurvePerSecond[i] = 0.9f;
  auto plan = automix::TransitionPlanner{}.plan(request(), cur, nxt);
  CHECK(plan.entrySeconds >= 7.5);
  CHECK(plan.vocalOverlapSeconds < 0.1);
  CHECK(plan.nextEntrySkipFrames >=
        static_cast<std::uint64_t>(7.5 * kSampleRate));
}

TEST(loma_automix_planner_exit_cue_avoids_vocal) {
  // Outgoing vocal only in the last 4 s: ending the fade two
  // bars early hands off before the final line instead of
  // overlapping it.
  auto cur = features(120, 0.9, 0.0);
  for (int i = 0; i < 177; ++i) cur.vocalCurvePerSecond[i] = 0.0f;
  auto nxt = features(120, 0.0, 0.9);
  for (float& v : nxt.vocalCurvePerSecond) v = 0.9f;
  auto plan = automix::TransitionPlanner{}.plan(request(), cur, nxt);
  CHECK(plan.exitSeconds <= 176.01);
  CHECK(plan.fadeSeconds >= 3.99);
  CHECK(plan.vocalOverlapSeconds < 0.1);
}

TEST(loma_automix_planner_phase_aligns_entry) {
  // Incoming grid offset by a quarter beat: the entry cue is
  // shifted so incoming beats land on the outgoing grid.
  auto cur = features(120, 0.0, 0.0);
  auto nxt = features(120, 0.0, 0.0);
  for (double& t : nxt.beatTimesSeconds) t += 0.25;
  for (double& t : nxt.barTimesSeconds) t += 0.25;
  auto plan = automix::TransitionPlanner{}.plan(request(), cur, nxt);
  CHECK(plan.kind == TransitionKind::AutoMix);
  CHECK(plan.beatAligned);
  CHECK_NEAR(std::fmod(plan.entrySeconds, 0.5), 0.25, 0.01);
}

TEST(loma_automix_shaped_gains) {
  float gA = 0, gB = 0;
  Mixer::gains(0.5, 1.0, gA, gB);
  CHECK_NEAR(gA, 0.7071, 0.001);
  CHECK_NEAR(gB, 0.7071, 0.001);
  Mixer::gains(0.5, 0.72, gA, gB); // vocal handoff shape
  CHECK(gA < 0.65f);
  CHECK(gB < 0.7071f);
  Mixer::gains(0.5, 1.25, gA, gB); // instrumental blend shape
  CHECK(gA > 0.75f);
  Mixer::gains(0.0, 0.72, gA, gB);
  CHECK(gA == 1.0f && gB == 0.0f);
  Mixer::gains(1.0, 1.25, gA, gB);
  CHECK(gA == 0.0f && gB == 1.0f);
}

TEST(loma_automix_mixer_vocal_duck_reduces_mid_band) {
  auto renderRms = [](double duck) {
    VectorSource cur(sine(4, 0.5, 1000)); // vocal-band tone
    test::FakeSource nxt(48000 * 4, 0.0f);
    TransitionPlan plan;
    plan.kind = TransitionKind::AutoMix;
    plan.requestedMode = TransitionMode::AutoMix;
    plan.crossfade = CrossfadePlan{48000, 96000, 192000};
    plan.bassSwapStrength = 1.0;
    plan.vocalDuckStrength = duck;
    Mixer mixer(cur, nxt, plan, 0);
    std::vector<float> out(48000 * 3 * kChannels);
    for (std::uint64_t done = 0; done < 48000 * 3;) {
      const std::uint64_t chunk =
          std::min<std::uint64_t>(1024, 48000 * 3 - done);
      mixer.render(out.data() + done * kChannels, chunk);
      done += chunk;
    }
    double power = 0.0;
    std::uint64_t count = 0;
    for (std::uint64_t i = 48000 * 22 / 10; i < 48000 * 28 / 10; ++i) {
      power += static_cast<double>(out[i * kChannels]) *
               out[i * kChannels];
      ++count;
    }
    return std::sqrt(power / count);
  };
  const double plain = renderRms(0.0);
  const double ducked = renderRms(0.75);
  CHECK(plain > 0.05);
  CHECK(ducked < plain * 0.75);
}

TEST(loma_automix_entry_cue_fade_region_analysed) {
  // Entry cue at 8 s would clear the vocal, but its fade
  // region runs past analysedTo=10: the cue must stay inside
  // the analysed window (entry + fade <= 10), not just start
  // inside it.
  auto cur = features(120, 0.9, 0.0);
  auto nxt = features(120, 0.0, 0.9);
  for (int i = 0; i < 8; ++i) nxt.vocalCurvePerSecond[i] = 0.9f;
  nxt.analyzedToSeconds = 10.0;
  auto plan = automix::TransitionPlanner{}.plan(request(), cur, nxt);
  CHECK(plan.entrySeconds + plan.fadeSeconds <= 10.01);
}

TEST(loma_automix_exit_cue_analysed_from_bound) {
  // Seek-window analysis starts at 175 s; trimming the exit
  // to 178/176 would start the fade at 174/172, before
  // analysedFrom. The trim is blind and must not be adopted.
  auto cur = features(120, 0.9, 0.0);
  cur.analyzedFromSeconds = 175.0;
  cur.analyzedToSeconds = 180.0;
  for (float& v : cur.vocalCurvePerSecond) v = 0.0f;
  for (int i = 1; i < 8; ++i) cur.vocalCurvePerSecond[i] = 0.9f;
  auto nxt = features(120, 0.0, 0.9);
  for (float& v : nxt.vocalCurvePerSecond) v = 0.9f;
  auto plan = automix::TransitionPlanner{}.plan(request(), cur, nxt);
  CHECK_NEAR(plan.exitSeconds, 180.0, 0.01);
}

TEST(loma_automix_phase_shift_analysed_bound) {
  // Phase shift would move the entry to 0.25 s, but then the
  // 12 s fade region leaves the analysed window (to=12):
  // the shift must be skipped, entry stays at the base cue.
  auto cur = features(120, 0.0, 0.0);
  auto nxt = features(120, 0.0, 0.0);
  for (double& t : nxt.beatTimesSeconds) t += 0.25;
  for (double& t : nxt.barTimesSeconds) t += 0.25;
  nxt.analyzedToSeconds = 12.0;
  auto plan = automix::TransitionPlanner{}.plan(request(), cur, nxt);
  CHECK(plan.fadeSeconds > 11.0);
  CHECK_NEAR(plan.entrySeconds, 0.0, 0.001);
}

TEST(loma_automix_underrun_hold_shaped_duck_bass) {
  // Next starves mid-fade: the hold must keep the shaped
  // gain + bass handoff + duck of the fade at that t, not
  // step back to the plain equal-power solo level.
  test::FakeSource cur(48000 * 8, 0.4f); // DC: pure low band
  test::FakeSource nxt(48000, 0.0f);     // starves at fade mid
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.requestedMode = TransitionMode::AutoMix;
  plan.crossfade = CrossfadePlan{0, 96000, 384000};
  plan.bassSwapStrength = 1.0;
  plan.vocalDuckStrength = 0.75;
  plan.fadeShape = 0.72;
  Mixer mixer(cur, nxt, plan, 0);
  std::vector<float> out(1024 * kChannels);
  float lastFade = 0.0f;
  for (std::uint64_t done = 0; done < 48000; done += 1024) {
    mixer.render(out.data(), 1024);
    lastFade = out[(1024 - 1) * kChannels];
  }
  mixer.render(out.data(), 1024); // hold block
  const float hold = out[512 * kChannels];
  CHECK(hold > 0.03f);
  CHECK(hold < 0.16f); // plain-gain solo would be ~0.25
  CHECK(std::fabs(hold - lastFade) < 0.05f); // no level step
}

TEST(automix_entry_skip_eof_remainder_never_sounds) {
  // Skip into a next deck that ends inside its entry skip:
  // done + silence, and frames arriving after the EOF flag
  // must not sound the undiscarded intro remainder.
  test::FakeSource current(48000 * 30, 0.8f);
  test::FakeSource next(2000, 0.2f);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.requestedMode = TransitionMode::AutoMix;
  plan.crossfade = {0, 48000};
  plan.nextEntrySkipFrames = 5000;
  Mixer mixer(current, next, plan);
  mixer.requestSkipToNext();
  std::vector<float> out(4096 * kChannels);
  mixer.render(out.data(), 4096);
  next.setEof(true);
  mixer.render(out.data(), 4096);
  CHECK(mixer.done());
  float peak = 0.0f;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak < 0.01f);
  next.setEof(false);
  next.addFrames(48000);
  mixer.render(out.data(), 4096);
  peak = 0.0f;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak < 0.01f); // remainder never leaks
}

TEST(automix_entry_skip_eof_mid_fade_current_solo) {
  // Next ends inside its entry skip: at current EOF the
  // fade must not run over silence to the dead deck; the
  // intro remainder is discarded, current sounds at full
  // gain to its end, then done.
  test::FakeSource current(4000, 0.8f);
  current.setEof(true);
  test::FakeSource next(2000, 0.2f);
  next.setEof(true);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.requestedMode = TransitionMode::AutoMix;
  plan.crossfade = {0, 48000};
  plan.nextEntrySkipFrames = 5000;
  Mixer mixer(current, next, plan, 0);
  std::vector<float> out(8192 * kChannels);
  mixer.render(out.data(), 8192);
  CHECK(mixer.entrySkipAppliedFrames() == 2000);
  CHECK(mixer.done());
  CHECK_NEAR(out[3999 * kChannels], Mixer::softLimit(0.8f), 0.01);
  CHECK_NEAR(out[4096 * kChannels], 0.0, 0.001);
}

TEST(automix_current_entry_skip_remainder_discarded) {
  // Promoted deck owes part of its entry skip: silence while
  // discarding as data arrives, then the track sounds and
  // the position clock includes the whole skip.
  test::FakeSource current(2000, 0.8f);
  test::FakeSource next(48000 * 30, 0.2f);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.requestedMode = TransitionMode::AutoMix;
  plan.crossfade = {48000 * 20, 48000};
  Mixer mixer(current, next, plan, 0);
  mixer.setCurrentEntrySkipFrames(5000);
  std::vector<float> out(4096 * kChannels);
  mixer.render(out.data(), 4096);
  float peak = 0.0f;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak < 0.01f);
  current.addFrames(48000);
  mixer.render(out.data(), 4096);
  peak = 0.0f;
  for (float v : out) peak = std::max(peak, std::fabs(v));
  CHECK(peak > 0.1f);
  CHECK(mixer.currentPositionFrames() >= 5000);
  CHECK(mixer.currentEntrySkipRemaining() == 0);
}

TEST(automix_replan_entry_cue_zero_to_nonzero) {
  // First plan has no entry cue yet (analysis pending); a
  // later replan finds one. Adopting the zero-skip plan must
  // not latch the skip as applied and lose the cue.
  test::FakeSource current(48000 * 30, 0.8f);
  test::FakeSource next(48000 * 30, 0.2f);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.requestedMode = TransitionMode::AutoMix;
  plan.crossfade = CrossfadePlan{48000, 48000, 48000 * 30};
  plan.nextEntrySkipFrames = 0;
  Mixer mixer(current, next, plan, 0);
  std::vector<float> out(1024 * kChannels);
  CHECK(mixer.updatePlan(plan)); // zero-skip replan
  mixer.render(out.data(), 1024); // adopted
  plan.nextEntrySkipFrames = 5000;
  CHECK(mixer.updatePlan(plan)); // cue found by later analysis
  mixer.render(out.data(), 1024); // adopted
  // Render past the fade start: the cue is discarded first.
  std::vector<float> block(48000 * kChannels);
  mixer.render(block.data(), 48000);
  CHECK(mixer.entrySkipAppliedFrames() == 5000);
  CHECK(mixer.nextPositionFrames() >= 5000);
}

TEST(crossfade_hold_no_dj_bit_identical) {
  // Plain Crossfade hold (next starves mid-fade) with a deck
  // gain carried from a previous AutoMix: the pre-DJ float
  // association sample * (gA * gain) is bit-identical, not
  // (sample * gA) * gain.
  test::FakeSource current(48000 * 8, 0.4f);
  test::FakeSource next(1024, 0.0f); // starves after 1024 fade frames
  TransitionPlan plan;
  plan.kind = TransitionKind::Crossfade;
  plan.requestedMode = TransitionMode::Crossfade;
  plan.crossfade = CrossfadePlan{0, 96000, 384000};
  plan.currentGainLinear = 1.2345f;
  Mixer mixer(current, next, plan, 0);
  std::vector<float> out(1024 * kChannels);
  mixer.render(out.data(), 1024); // fade segment
  mixer.render(out.data(), 1024); // hold block
  float gA, gB;
  Mixer::gains(1024.0 / 95999.0, gA, gB);
  const float expected =
      Mixer::softLimit(0.4f * (gA * plan.currentGainLinear));
  // The two associations really differ for these values, so
  // the exact check below discriminates.
  CHECK(expected !=
        Mixer::softLimit(0.4f * gA * plan.currentGainLinear));
  CHECK(out[0] == expected);
  CHECK(out[512 * kChannels] == expected);
}

TEST(deck_ring_sized_by_mode) {
  CHECK(deckRingCapacityFrames(TransitionMode::AutoMix) ==
        kDeckRingFramesAutoMix);
  CHECK(deckRingCapacityFrames(TransitionMode::Crossfade) ==
        kDeckRingFramesStandard);
  CHECK(deckRingCapacityFrames(TransitionMode::Off) ==
        kDeckRingFramesStandard);
  CHECK(kDeckRingFramesStandard < kDeckRingFramesAutoMix);
  Deck standard;
  CHECK(standard.ringCapacityFrames() == kDeckRingFramesStandard);
  auto empty = Deck::empty();
  CHECK(empty->ringCapacityFrames() <= 2); // placeholder ~zero
  CHECK(empty->exhausted());
}
