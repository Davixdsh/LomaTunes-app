// AutoMix tests: PCM analyzer on synthetic signals, planner
// decisions (alignment / compensation / fallback), Mixer execution
// of enriched plans, and the public API end to end on generated
// WAVs (null device; no real-device proof claimed).
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <mutex>
#include <random>
#include <thread>
#include <vector>

#include "FakeSource.hpp"
#include "LomaAudioEngineApi.hpp"
#include "Mixer.hpp"
#include "PcmAnalyzer.hpp"
#include "TestHarness.hpp"
#include "TransitionEngine.hpp"

using namespace loma;
using namespace std::chrono_literals;
namespace api = loma::api;

namespace {
constexpr double kPi = 3.14159265358979323846;

// ---- synthetic signals ----------------------------------------------
std::vector<float> clicks(double bpm, double seconds, double accent = 1.0,
                          double amp = 0.8, double offset = 0.0) {
  const int frames = static_cast<int>(seconds * kSampleRate);
  std::vector<float> v(static_cast<std::size_t>(frames) * kChannels, 0.0f);
  const double period = 60.0 / bpm;
  int beat = 0;
  for (double t = offset; t < seconds; t += period, ++beat) {
    const double a = amp * (beat % 4 == 0 ? accent : 1.0);
    const int start = static_cast<int>(t * kSampleRate);
    for (int i = 0; i < 2400 && start + i < frames; ++i) {
      const double s = a * std::exp(-i / 300.0) *
                       std::sin(2 * kPi * 180 * i / kSampleRate);
      v[static_cast<std::size_t>(start + i) * kChannels] =
          static_cast<float>(s);
      v[static_cast<std::size_t>(start + i) * kChannels + 1] =
          static_cast<float>(s);
    }
  }
  return v;
}

std::vector<float> sine(double seconds, double amp, double freq = 440) {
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

TrackFeatures analyze(const std::vector<float>& pcm, bool complete = true,
                      double base = 0.0) {
  PcmAnalyzer analyzer(base);
  analyzer.feed(pcm.data(), pcm.size() / kChannels);
  return analyzer.snapshot(complete);
}

// Hand-built features for planner tests: steady grid from t=0.
TrackFeatures gridFeatures(double bpm, double confidence, double loudDb,
                           double peakDb = -1.0) {
  TrackFeatures f;
  f.analyzed = true;
  f.complete = true;
  f.analyzedToSeconds = 300.0;
  f.bpm = bpm;
  f.bpmConfidence = confidence;
  f.loudnessDb = loudDb;
  f.peakDb = peakDb;
  f.energy = 0.7;
  f.phraseConfidence = 0.5;
  const double period = 60.0 / bpm;
  for (int i = 0; i * period < 300.0; ++i) {
    f.beatTimesSeconds.push_back(i * period);
    if (i % 4 == 0) f.barTimesSeconds.push_back(i * period);
    if (i % 16 == 0) f.phraseTimesSeconds.push_back(i * period);
  }
  return f;
}

TransitionRequest request(TransitionMode mode, double position = 0.0,
                          double duration = 180.0) {
  TransitionRequest req;
  req.mode = mode;
  req.hasNext = true;
  req.currentPositionSeconds = position;
  req.currentDurationSeconds = duration;
  req.nextDurationSeconds = 200.0;
  req.crossfadeSeconds = 4.0;
  req.automixSeconds = 8.0;
  return req;
}

bool nearGrid(double t, double step) {
  const double r = std::fmod(t, step);
  return r < 0.02 || step - r < 0.02;
}

std::string writeWav(const char* name, const std::vector<float>& pcm) {
  const std::string path = std::string("/tmp/loma_automix_") + name + ".wav";
  FILE* file = std::fopen(path.c_str(), "wb");
  const int rate = kSampleRate, channels = kChannels, bits = 16;
  const int frames = static_cast<int>(pcm.size() / kChannels);
  const int dataBytes = frames * channels * bits / 8;
  auto u32 = [&](std::uint32_t v) { std::fwrite(&v, 4, 1, file); };
  auto u16 = [&](std::uint16_t v) { std::fwrite(&v, 2, 1, file); };
  std::fwrite("RIFF", 1, 4, file); u32(36 + dataBytes);
  std::fwrite("WAVEfmt ", 1, 8, file); u32(16); u16(1); u16(channels);
  u32(rate); u32(rate * channels * bits / 8); u16(channels * bits / 8);
  u16(bits); std::fwrite("data", 1, 4, file); u32(dataBytes);
  for (float s : pcm) {
    const auto v = static_cast<std::int16_t>(
        std::clamp(s, -1.0f, 1.0f) * 30000.0f);
    std::fwrite(&v, 2, 1, file);
  }
  std::fclose(file);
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

struct Events {
  std::mutex m;
  std::vector<api::Event> all;
  void attach(api::IAudioEngine& e) {
    e.setEventCallback([this](const api::Event& ev) {
      std::lock_guard<std::mutex> lock(m);
      all.push_back(ev);
    });
  }
  bool has(api::EventType t) {
    std::lock_guard<std::mutex> lock(m);
    return std::any_of(all.begin(), all.end(),
                       [&](const api::Event& e) { return e.type == t; });
  }
};

api::Config testConfig() {
  api::Config c;
  c.prebufferMs = 200;
  c.prebufferTimeoutMs = 5000;
  return c;
}

class RampSource final : public FrameSource {
 public:
  explicit RampSource(std::uint64_t frames) : total_(frames) {}
  std::uint64_t readFrames(float* dst, std::uint64_t frames) noexcept override {
    const std::uint64_t take = std::min(frames, total_ - pos_);
    for (std::uint64_t i = 0; i < take; ++i) {
      const float v = static_cast<float>(pos_ + i) / kSampleRate;
      dst[i * kChannels] = v;
      dst[i * kChannels + 1] = v;
    }
    if (take < frames)
      std::memset(dst + take * kChannels, 0,
                  static_cast<std::size_t>(frames - take) * kChannels *
                      sizeof(float));
    pos_ += take;
    return take;
  }
  std::uint64_t available() const noexcept override { return total_ - pos_; }
  bool exhausted() const noexcept override { return pos_ >= total_; }

 private:
  std::uint64_t total_;
  std::uint64_t pos_ = 0;
};

} // namespace

// ---- analyzer ---------------------------------------------------------
TEST(analyzer_bpm_click_tracks) {
  for (double bpm : {90.0, 120.0, 128.0}) {
    const auto f = analyze(clicks(bpm, 24.0));
    CHECK(f.bpm.has_value());
    if (!f.bpm) continue;
    CHECK_NEAR(*f.bpm, bpm, 1.5);
    CHECK(f.bpmConfidence > 0.5);
    CHECK(f.beatTimesSeconds.size() > 20);
    const double spacing =
        f.beatTimesSeconds[5] - f.beatTimesSeconds[4];
    CHECK_NEAR(spacing, 60.0 / bpm, 0.01);
    CHECK(f.barTimesSeconds.size() >= 4);
    CHECK_NEAR(f.barTimesSeconds[1] - f.barTimesSeconds[0],
               4 * 60.0 / bpm, 0.02);
  }
}

TEST(analyzer_accent_phrase_confidence) {
  const auto uniform = analyze(clicks(120.0, 32.0, 1.0));
  const auto accented = analyze(clicks(120.0, 32.0, 1.8, 0.45));
  CHECK(accented.phraseConfidence > uniform.phraseConfidence + 0.3);
  CHECK(!accented.phraseTimesSeconds.empty());
  // Phrase boundaries land on accented beats (every 2 s here)
  // and repeat every 16 beats (8 s at 120 BPM).
  for (double t : accented.phraseTimesSeconds) CHECK(nearGrid(t, 2.0));
  if (accented.phraseTimesSeconds.size() >= 2)
    CHECK_NEAR(accented.phraseTimesSeconds[1] -
                   accented.phraseTimesSeconds[0],
               8.0, 0.02);
}

TEST(analyzer_steady_tone_and_noise_have_no_confident_bpm) {
  const auto tone = analyze(sine(10.0, 0.5));
  CHECK(!tone.bpm.has_value() || tone.bpmConfidence < 0.35);
  CHECK(tone.loudnessDb.has_value());
  CHECK_NEAR(tone.loudnessDb.value_or(0), -9.03, 0.15); // 0.5 sine RMS
  CHECK_NEAR(tone.peakDb.value_or(0), -6.02, 0.15);
  CHECK(tone.energy > 0.8);

  std::vector<float> noise(12 * kSampleRate * kChannels);
  std::mt19937 rng(42);
  std::uniform_real_distribution<float> dist(-0.5f, 0.5f);
  for (auto& v : noise) v = dist(rng);
  const auto n = analyze(noise);
  CHECK(!n.bpm.has_value() || n.bpmConfidence < 0.35);
  CHECK(n.loudnessDb.has_value());
}

TEST(analyzer_silence_leading_trailing_and_gated_loudness) {
  std::vector<float> pcm(11 * kSampleRate * kChannels, 0.0f);
  const auto tone = sine(6.0, 0.25);
  std::copy(tone.begin(), tone.end(),
            pcm.begin() + 2 * kSampleRate * kChannels);
  const auto f = analyze(pcm, /*complete=*/true);
  CHECK(f.leadingSilenceEndSeconds.has_value());
  CHECK_NEAR(f.leadingSilenceEndSeconds.value_or(-1), 2.0, 0.05);
  CHECK(f.trailingSilenceStartSeconds.has_value());
  CHECK_NEAR(f.trailingSilenceStartSeconds.value_or(-1), 8.0, 0.05);
  // Gated: silence does not drag loudness below the tone's level.
  CHECK_NEAR(f.loudnessDb.value_or(0), -15.05, 0.2);
  CHECK(f.tailEnergy < f.headEnergy);
  // Incomplete analysis must not claim trailing silence.
  const auto partial = analyze(pcm, /*complete=*/false);
  CHECK(!partial.trailingSilenceStartSeconds.has_value());
}

TEST(analyzer_loudness_difference_and_chunked_feed) {
  const auto loud = analyze(sine(6.0, 0.5));
  const auto quiet = analyze(sine(6.0, 0.125));
  CHECK_NEAR(loud.loudnessDb.value_or(0) - quiet.loudnessDb.value_or(0),
             12.04, 0.2);

  const auto pcm = clicks(120.0, 20.0);
  PcmAnalyzer chunked;
  const std::uint64_t frames = pcm.size() / kChannels;
  for (std::uint64_t pos = 0; pos < frames;) {
    const std::uint64_t chunk = std::min<std::uint64_t>(1000, frames - pos);
    chunked.feed(pcm.data() + pos * kChannels, chunk);
    pos += chunk;
  }
  const auto whole = analyze(pcm);
  const auto parts = chunked.snapshot(true);
  CHECK_NEAR(parts.bpm.value_or(0), whole.bpm.value_or(0), 0.5);
  CHECK_NEAR(parts.loudnessDb.value_or(0), whole.loudnessDb.value_or(0),
             0.05);
}

TEST(analyzer_base_offset_absolute_times) {
  const auto f = analyze(clicks(120.0, 16.0, 1.0, 0.8, 1.0), true, 30.0);
  CHECK(f.analyzedFromSeconds == 30.0);
  CHECK_NEAR(f.leadingSilenceEndSeconds.value_or(-1), 31.0, 0.05);
  CHECK(!f.beatTimesSeconds.empty() && f.beatTimesSeconds[0] >= 30.0);
}

// ---- planner ----------------------------------------------------------

// Centered, syllable-modulated harmonic stack: vocal-like.
std::vector<float> vocalLike(double seconds) {
  const int frames = static_cast<int>(seconds * kSampleRate);
  std::vector<float> v(static_cast<std::size_t>(frames) * kChannels);
  for (int i = 0; i < frames; ++i) {
    const double t = i / static_cast<double>(kSampleRate);
    const double env = 0.55 + 0.45 * std::sin(2 * kPi * 4.0 * t);
    const double s = env * 0.32 *
        (std::sin(2 * kPi * 220 * t) + 0.6 * std::sin(2 * kPi * 440 * t) +
         0.4 * std::sin(2 * kPi * 660 * t) +
         0.25 * std::sin(2 * kPi * 880 * t));
    v[static_cast<std::size_t>(i) * kChannels] = static_cast<float>(s);
    v[static_cast<std::size_t>(i) * kChannels + 1] = static_cast<float>(s);
  }
  return v;
}

// Wide instrumental: sub bass + decorrelated high content.
std::vector<float> instrumentalWide(double seconds) {
  const int frames = static_cast<int>(seconds * kSampleRate);
  std::vector<float> v(static_cast<std::size_t>(frames) * kChannels);
  for (int i = 0; i < frames; ++i) {
    const double t = i / static_cast<double>(kSampleRate);
    const double bass = 0.45 * std::sin(2 * kPi * 55 * t);
    v[static_cast<std::size_t>(i) * kChannels] = static_cast<float>(
        bass + 0.28 * std::sin(2 * kPi * 6200 * t));
    v[static_cast<std::size_t>(i) * kChannels + 1] = static_cast<float>(
        bass + 0.28 * std::sin(2 * kPi * 7800 * t + 1.3));
  }
  return v;
}

TEST(analyzer_vocal_activity_proxy_separates_vocal_from_instrumental) {
  const auto vocal = analyze(vocalLike(12.0));
  const auto inst = analyze(instrumentalWide(12.0));
  CHECK(vocal.headVocalActivity > 0.5);
  CHECK(vocal.tailVocalActivity > 0.5);
  CHECK(inst.headVocalActivity < 0.35);
  CHECK(inst.tailVocalActivity < 0.35);
  CHECK(vocal.headVocalActivity > inst.headVocalActivity + 0.25);
}

TEST(planner_automix_vocal_overlap_caps_fade) {
  auto req = request(TransitionMode::AutoMix, 100.0);
  req.automixSeconds = 12.0; // user maximum, not a target

  auto cur = gridFeatures(120.0, 0.9, -12.0);
  auto nxt = gridFeatures(120.0, 0.9, -12.0);
  cur.tailVocalActivity = 0.9;
  nxt.headVocalActivity = 0.9;
  const auto bothVocal = planTransition(req, cur, nxt);
  CHECK(bothVocal.fadeSeconds <= 4.01); // capped, but still audible
  CHECK(bothVocal.fadeSeconds >= 3.99); // never sounds like Off
  CHECK(bothVocal.barAligned);
  CHECK_NEAR(bothVocal.currentTailVocalActivity, 0.9, 0.001);
  CHECK_NEAR(bothVocal.nextHeadVocalActivity, 0.9, 0.001);

  cur.tailVocalActivity = 0.1;
  nxt.headVocalActivity = 0.1;
  const auto bothLow = planTransition(req, cur, nxt);
  CHECK_NEAR(bothLow.fadeSeconds, 12.0, 0.01); // long over intro/outro

  cur.tailVocalActivity = 0.9;
  nxt.headVocalActivity = 0.1;
  const auto oneSide = planTransition(req, cur, nxt);
  CHECK(oneSide.fadeSeconds > bothVocal.fadeSeconds);
  CHECK(oneSide.fadeSeconds <= 12.01);

  // Fallback path (no confident grid) is capped too.
  auto weak = gridFeatures(120.0, 0.1, -12.0);
  weak.tailVocalActivity = 0.9;
  nxt.headVocalActivity = 0.9;
  const auto fallback = planTransition(req, weak, nxt);
  CHECK(fallback.kind == TransitionKind::AutoMixFallback);
  CHECK(fallback.fadeSeconds <= 4.01);
  CHECK(fallback.fadeSeconds >= 3.99);
}

TEST(planner_automix_beat_and_phrase_alignment) {
  const auto cur = gridFeatures(120.0, 0.9, -12.0);
  const auto nxt = gridFeatures(121.0, 0.9, -12.0);
  const auto plan = planTransition(
      request(TransitionMode::AutoMix, /*position=*/100.0), cur, nxt);
  CHECK(plan.kind == TransitionKind::AutoMix);
  CHECK(plan.fallbackReason == FallbackReason::None);
  CHECK(plan.beatAligned);
  CHECK(plan.barAligned);
  CHECK_NEAR(plan.fadeSeconds, 8.0, 0.01); // 4 bars at 120 BPM
  const double start = 100.0 + plan.startInSeconds;
  CHECK(nearGrid(start, 2.0)); // bar boundary
  CHECK(start + plan.fadeSeconds <= 180.0 + 0.01);
  CHECK_NEAR(plan.timeStretchRatio, 120.0 / 121.0, 0.001); // Signalsmith, pitch preserved
}

TEST(planner_automix_tempo_mismatch_and_half_double) {
  const auto cur = gridFeatures(120.0, 0.9, -12.0);
  const auto far = gridFeatures(140.0, 0.9, -12.0);
  const auto plan = planTransition(request(TransitionMode::AutoMix), cur, far);
  CHECK(plan.kind == TransitionKind::AutoMixFallback);
  CHECK(plan.fallbackReason == FallbackReason::TempoMismatch);
  CHECK(!plan.beatAligned);
  CHECK(plan.barAligned); // still aligned to the outgoing grid
  CHECK(plan.timeStretchRatio == 1.0);

  const auto half = gridFeatures(70.0, 0.9, -12.0);
  const auto dbl = gridFeatures(140.0, 0.9, -12.0);
  const auto folded =
      planTransition(request(TransitionMode::AutoMix), half, dbl);
  CHECK(folded.kind == TransitionKind::AutoMix);
  CHECK(folded.beatAligned);
  CHECK_NEAR(folded.tempoRatio, 1.0, 0.01);
}

TEST(planner_automix_fallback_reasons) {
  const auto cur = gridFeatures(120.0, 0.9, -12.0);
  TrackFeatures unanalyzed;
  const auto noAnalysis =
      planTransition(request(TransitionMode::AutoMix), unanalyzed, cur);
  CHECK(noAnalysis.kind == TransitionKind::AutoMixFallback);
  CHECK(noAnalysis.fallbackReason == FallbackReason::AnalysisUnavailable);
  CHECK_NEAR(noAnalysis.fadeSeconds, 6.0, 0.01); // unknown analysis: conservative cap, not the full maximum

  const auto weak = gridFeatures(120.0, 0.1, -12.0);
  const auto lowConf =
      planTransition(request(TransitionMode::AutoMix), weak, cur);
  CHECK(lowConf.fallbackReason == FallbackReason::LowBeatConfidence);

  const auto late = planTransition(
      request(TransitionMode::AutoMix, /*position=*/179.6), cur, cur);
  CHECK(late.fallbackReason == FallbackReason::InsufficientRemaining);
  CHECK(late.fadeSeconds <= 0.41);

  // Late trailing-silence replan (paced decoding proves the
  // silence only near the end): never a zero-length hard cut.
  auto silentTail = gridFeatures(120.0, 0.9, -12.0);
  silentTail.trailingSilenceStartSeconds = 176.0;
  const auto lateSilence = planTransition(
      request(TransitionMode::AutoMix, /*position=*/178.0),
      silentTail, cur);
  CHECK(lateSilence.fadeSeconds >= 1.99);

  auto unknown = request(TransitionMode::AutoMix);
  unknown.currentDurationSeconds = 0.0;
  const auto noDuration = planTransition(unknown, cur, cur);
  CHECK(noDuration.fallbackReason == FallbackReason::DurationUnknown);
  CHECK(noDuration.crossfade.fadeFrames == 0);
}

TEST(planner_loudness_compensation_limited) {
  const auto cur = gridFeatures(120.0, 0.9, -10.0);
  const auto quiet = gridFeatures(120.0, 0.9, -22.0, -20.0);
  const auto boost = planTransition(request(TransitionMode::AutoMix), cur,
                                    quiet);
  CHECK_NEAR(boost.loudnessCompDb, 6.0, 0.05); // capped, not +12
  CHECK(boost.nextGainLinear > 1.9f && boost.nextGainLinear <= 2.0f);

  // Peak headroom caps the boost further.
  const auto hot = gridFeatures(120.0, 0.9, -22.0, -1.0);
  const auto capped = planTransition(request(TransitionMode::AutoMix), cur,
                                     hot);
  CHECK_NEAR(capped.loudnessCompDb, 0.7, 0.05);

  const auto loud = gridFeatures(120.0, 0.9, -2.0);
  const auto cut = planTransition(request(TransitionMode::AutoMix), cur,
                                  loud);
  CHECK_NEAR(cut.loudnessCompDb, -6.0, 0.05);

  // Carried deck gain: compensation is relative to the level the
  // current track actually plays at, absolute gain stays clamped.
  auto req = request(TransitionMode::AutoMix);
  req.currentDeckGainLinear = 1.8f;
  const auto carried = planTransition(req, cur, quiet);
  CHECK(carried.currentGainLinear == 1.8f);
  CHECK(carried.nextGainLinear <= 2.0f);
}

TEST(planner_silence_exit_and_entry_trim) {
  auto cur = gridFeatures(120.0, 0.9, -12.0);
  cur.trailingSilenceStartSeconds = 174.0;
  auto nxt = gridFeatures(120.0, 0.9, -12.0);
  nxt.leadingSilenceEndSeconds = 1.5;
  const auto plan = planTransition(request(TransitionMode::AutoMix), cur, nxt);
  CHECK(plan.exitSeconds <= 174.01); // fade ends by the silence
  CHECK_NEAR(plan.entrySeconds, 1.5, 0.01);
  CHECK(plan.nextEntrySkipFrames ==
        static_cast<std::uint64_t>(1.5 * kSampleRate));

  // Entry trim is capped: a 30 s silent intro is not skipped whole.
  nxt.leadingSilenceEndSeconds = 30.0;
  const auto capped = planTransition(request(TransitionMode::AutoMix), cur,
                                     nxt);
  CHECK(capped.entrySeconds <= 4.01);
}

TEST(planner_crossfade_and_off_are_distinct_from_automix) {
  auto cur = gridFeatures(120.0, 0.9, -10.0);
  cur.trailingSilenceStartSeconds = 170.0;
  auto nxt = gridFeatures(120.0, 0.9, -22.0, -20.0);
  nxt.leadingSilenceEndSeconds = 2.0;

  const auto xf = planTransition(request(TransitionMode::Crossfade), cur, nxt);
  CHECK(xf.kind == TransitionKind::Crossfade);
  CHECK_NEAR(xf.fadeSeconds, 4.0, 0.01);       // requested duration
  CHECK_NEAR(xf.exitSeconds, 180.0, 0.01);     // no silence trim
  CHECK(xf.nextEntrySkipFrames == 0);          // no entry trim
  CHECK(xf.nextGainLinear == xf.currentGainLinear); // no compensation
  CHECK(!xf.beatAligned);

  const auto off = planTransition(request(TransitionMode::Off), cur, nxt);
  CHECK(off.kind == TransitionKind::Off);
  CHECK(off.crossfade.fadeFrames == 0);
  CHECK(off.nextEntrySkipFrames == 0);
}


TEST(mixer_automix_bass_swap_hands_off_low_band) {
  // DC is pure low band: at the fade midpoint a plain equal-power
  // sum stacks both basslines; the bass handoff must not.
  auto renderMid = [](double strength) {
    test::FakeSource cur(200000, 0.4f), nxt(200000, 0.4f);
    TransitionPlan plan;
    plan.kind = TransitionKind::AutoMix;
    plan.crossfade = CrossfadePlan{0, kSampleRate, 200000};
    plan.bassSwapStrength = strength;
    Mixer mixer(cur, nxt, plan, 0);
    std::vector<float> out(static_cast<std::size_t>(kSampleRate) * kChannels);
    mixer.render(out.data(), kSampleRate);
    return out[static_cast<std::size_t>(kSampleRate / 2) * kChannels];
  };
  const float plain = renderMid(0.0);
  const float swapped = renderMid(0.85);
  CHECK(plain > 0.4f);
  CHECK(swapped < plain * 0.75f);
  CHECK(swapped > 0.1f); // handoff, not a bass hole to silence
}

// ---- mixer execution ----------------------------------------------------
TEST(mixer_automix_entry_skip_and_deck_gains) {
  test::FakeSource cur(100000, 0.25f);
  RampSource nxt(200000);
  TransitionPlan plan;
  plan.kind = TransitionKind::AutoMix;
  plan.crossfade = CrossfadePlan{1000, 2000, 3000};
  plan.nextEntrySkipFrames = 4800;
  plan.currentGainLinear = 2.0f;
  plan.nextGainLinear = 0.5f;
  Mixer mixer(cur, nxt, plan, 0);
  std::vector<float> out(4000 * kChannels);
  mixer.render(out.data(), 4000);
  CHECK(mixer.phase() == Phase::After);
  CHECK_NEAR(out[0], Mixer::softLimit(0.5f), 1e-5); // current gain solo
  CHECK(mixer.entrySkipAppliedFrames() == 4800);
  // next position counts skipped + fade + solo frames.
  CHECK(mixer.nextPositionFrames() == 4800 + 2000 + 1000);
  // After the fade the next deck plays at its compensated gain.
  const double expectedValue =
      static_cast<double>(4800 + 2000 + 999) / kSampleRate;
  CHECK_NEAR(out[(3999) * kChannels],
             Mixer::softLimit(static_cast<float>(expectedValue * 0.5)),
             1e-4);
}

TEST(mixer_update_plan_before_fade_only) {
  test::FakeSource cur(200000, 0.5f), nxt(200000, 0.5f);
  TransitionPlan plan;
  plan.crossfade = CrossfadePlan{100000, 1000, 101000};
  Mixer mixer(cur, nxt, plan, 0);
  std::vector<float> out(2000 * kChannels);
  mixer.render(out.data(), 500);
  CHECK(mixer.phase() == Phase::Before);

  TransitionPlan refined;
  refined.kind = TransitionKind::AutoMix;
  refined.crossfade = CrossfadePlan{600, 1000, 1600};
  refined.nextGainLinear = 0.5f;
  CHECK(mixer.updatePlan(refined));
  CHECK(mixer.planRevision() == 1);
  mixer.render(out.data(), 500); // crosses the new start
  CHECK(mixer.phase() == Phase::Crossfading);
  CHECK(!mixer.updatePlan(refined)); // too late: fade running
  mixer.render(out.data(), 2000);
  CHECK(mixer.phase() == Phase::After);
  CHECK(!mixer.updatePlan(refined));
}

TEST(mixer_skip_before_fade_discards_entry) {
  test::FakeSource cur(100000, 0.5f);
  RampSource nxt(200000);
  TransitionPlan plan;
  plan.crossfade = CrossfadePlan{90000, 4000, 94000};
  plan.nextEntrySkipFrames = 4800;
  Mixer mixer(cur, nxt, plan, 0);
  std::vector<float> out(1000 * kChannels);
  mixer.render(out.data(), 100);
  mixer.requestSkipToNext();
  mixer.render(out.data(), 100);
  CHECK(mixer.phase() == Phase::After);
  CHECK(mixer.entrySkipAppliedFrames() == 4800);
  CHECK(mixer.nextPositionFrames() >= 4800);
}

// ---- public API ---------------------------------------------------------
TEST(api_automix_prepare_next_pause_resume_and_diagnostics) {
  api::Config cfg = testConfig();
  cfg.transitionMode = api::TransitionMode::AutoMix;
  cfg.automixSeconds = 2.0;
  auto e = api::createAudioEngine(cfg);
  Events ev;
  ev.attach(*e);
  CHECK(e->transitionMode() == api::TransitionMode::AutoMix);
  const auto a = writeWav("api_a", clicks(120.0, 6.0));
  const auto b = writeWav("api_b", clicks(120.0, 6.0, 1.0, 0.4));
  CHECK(e->load(api::Track{"a", a, 6.0}) == api::Result::InProgress);
  e->play();
  CHECK(waitFor([&] { return e->state() == api::State::Playing; }));
  CHECK(e->prepareNext(api::Track{"b", b, 6.0}) == api::Result::InProgress);
  CHECK(waitFor([&] { return ev.has(api::EventType::TransitionPlanned); }));
  CHECK(waitFor([&] { return e->transitionDiagnostics().hasPlan; }));

  // Pause freezes the musical clock (and therefore the fade);
  // analysis/replanning continue while paused.
  CHECK(e->pause() == api::Result::Success);
  CHECK(waitFor([&] { return e->state() == api::State::Paused; }));
  const auto pos = e->positionFrames();
  std::this_thread::sleep_for(400ms);
  CHECK(e->positionFrames() == pos);
  CHECK(waitFor(
      [&] {
        const auto d = e->transitionDiagnostics();
        return d.kind == api::TransitionKind::AutoMix && d.currentBpm > 110.0;
      },
      4000));
  const auto diag = e->transitionDiagnostics();
  CHECK(diag.requestedMode == api::TransitionMode::AutoMix);
  CHECK(diag.fadeSeconds > 0.5 && diag.fadeSeconds <= 2.01);
  CHECK(diag.planRevision >= 1);

  CHECK(e->resume() == api::Result::Success);
  CHECK(waitFor([&] { return ev.has(api::EventType::CrossfadeStarted); },
                10000));
  CHECK(waitFor([&] { return e->currentTrackId() == "b"; }, 10000));
  CHECK(ev.has(api::EventType::CrossfadeCompleted));
  CHECK(e->shutdown() == api::Result::Success);
}

TEST(api_automix_skip_jumps_to_entry_point) {
  api::Config cfg = testConfig();
  cfg.transitionMode = api::TransitionMode::AutoMix;
  cfg.automixSeconds = 2.0;
  auto e = api::createAudioEngine(cfg);
  Events ev;
  ev.attach(*e);
  std::vector<float> intro(8 * kSampleRate * kChannels, 0.0f);
  const auto tone = sine(6.5, 0.4, 660);
  std::copy(tone.begin(), tone.end(),
            intro.begin() + static_cast<long>(1.5 * kSampleRate * kChannels));
  const auto a = writeWav("skip_a", sine(8.0, 0.4));
  const auto b = writeWav("skip_b", intro);
  e->load(api::Track{"a", a, 8.0});
  e->play();
  CHECK(waitFor([&] { return e->state() == api::State::Playing; }));
  e->prepareNext(api::Track{"b", b, 8.0});
  CHECK(waitFor(
      [&] { return e->transitionDiagnostics().entrySeconds > 1.2; }, 6000));
  CHECK(e->skipToNext() == api::Result::Success);
  CHECK(waitFor([&] { return e->currentTrackId() == "b"; }, 6000));
  // Position starts at the trimmed entry, not in the silence.
  CHECK(e->positionSeconds() >= 1.4);
  CHECK(e->positionSeconds() < 3.0);
  CHECK(e->shutdown() == api::Result::Success);
}

TEST(api_transition_mode_legacy_precedence_seek_clears_next) {
  api::Config cfg = testConfig();
  cfg.crossfadeEnabled = true; // legacy bridge configuration
  cfg.crossfadeSeconds = 1.0;
  auto e = api::createAudioEngine(cfg);
  Events ev;
  ev.attach(*e);
  CHECK(e->transitionMode() == api::TransitionMode::Crossfade);
  CHECK(e->setTransitionMode(api::TransitionMode::AutoMix, 4.0, 6.0) ==
        api::Result::Success);
  CHECK(e->setTransitionMode(api::TransitionMode::AutoMix, -1.0, 6.0) ==
        api::Result::Failure);
  CHECK(e->setTransitionMode(api::TransitionMode::AutoMix, 4.0, NAN) ==
        api::Result::Failure);

  const auto a = writeWav("seek_a", sine(8.0, 0.4));
  const auto b = writeWav("seek_b", sine(8.0, 0.4, 660));
  e->load(api::Track{"a", a, 8.0});
  e->play();
  CHECK(waitFor([&] { return e->state() == api::State::Playing; }));
  e->prepareNext(api::Track{"b", b, 8.0});
  CHECK(waitFor([&] { return e->transitionDiagnostics().hasPlan; }, 6000));
  CHECK(e->seekTo(2.0) == api::Result::InProgress);
  CHECK(waitFor([&] { return ev.has(api::EventType::SeekCompleted); }, 6000));
  // Seek clears the prepared next and its plan; mode is preserved
  // for the bridge to re-prepare and replan from the new position.
  CHECK(!e->transitionDiagnostics().hasPlan);
  CHECK(e->transitionMode() == api::TransitionMode::AutoMix);
  CHECK(e->shutdown() == api::Result::Success);
}
