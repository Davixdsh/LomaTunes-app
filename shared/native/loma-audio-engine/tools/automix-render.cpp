// automix-render: render synthetic AutoMix transitions to WAV
// for listening evaluation, with metrics. Usage:
//   automix-render [output-dir]
// Writes automix-close-tempi.wav, automix-vocal-clash.wav,
// automix-far-tempi.wav and prints RMS/peak/clipping per file.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "Deck.hpp"
#include "LomaAutoMixEngine.hpp"
#include "Mixer.hpp"
#include "PcmAnalyzer.hpp"

using namespace loma;
namespace {
constexpr double kPi = 3.14159265358979323846;

class MemorySource final : public FrameSource {
 public:
  explicit MemorySource(const std::vector<float>& data) : data_(data) {}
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
    return pos_ >= data_.size() / kChannels;
  }

 private:
  const std::vector<float>& data_;
  std::uint64_t pos_ = 0;
};

// Kick + bass + chord stab pattern at bpm; vocal=true adds a
// centered mid-band "voice" line with syllabic amplitude.
std::vector<float> track(double bpm, double seconds, double rootHz,
                         bool vocal) {
  const int frames = static_cast<int>(seconds * kSampleRate);
  std::vector<float> v(static_cast<std::size_t>(frames) * kChannels, 0.0f);
  const double beat = 60.0 / bpm;
  for (int i = 0; i < frames; ++i) {
    const double t = i / static_cast<double>(kSampleRate);
    const double beatPhase = std::fmod(t, beat) / beat;
    double s = 0.55 * std::exp(-beatPhase * 9.0) *
               std::sin(2 * kPi * 55 * t); // kick/bass
    s += 0.18 * std::sin(2 * kPi * rootHz * t) *
         (0.6 + 0.4 * std::sin(2 * kPi * t / (beat * 4)));
    if (vocal) {
      const double syllable =
          std::pow(std::max(0.0, std::sin(2 * kPi * 2.2 * t)), 2.0);
      s += 0.30 * syllable * std::sin(2 * kPi * 520 * t);
    }
    v[static_cast<std::size_t>(i) * kChannels] = static_cast<float>(s);
    v[static_cast<std::size_t>(i) * kChannels + 1] =
        static_cast<float>(s * 0.95);
  }
  return v;
}

bool writeWav(const std::string& path, const std::vector<float>& pcm) {
  FILE* f = std::fopen(path.c_str(), "wb");
  if (!f) {
    std::fprintf(stderr, "error: cannot open %s for writing\n", path.c_str());
    return false;
  }
  const std::uint32_t dataBytes =
      static_cast<std::uint32_t>(pcm.size() * sizeof(std::int16_t));
  auto u32 = [&](std::uint32_t x) { std::fwrite(&x, 4, 1, f); };
  auto u16 = [&](std::uint16_t x) { std::fwrite(&x, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f); u32(36 + dataBytes);
  std::fwrite("WAVEfmt ", 1, 8, f); u32(16); u16(1); u16(2);
  u32(kSampleRate); u32(kSampleRate * 4); u16(4); u16(16);
  std::fwrite("data", 1, 4, f); u32(dataBytes);
  for (float s : pcm) {
    const auto v = static_cast<std::int16_t>(
        std::clamp(s, -1.0f, 1.0f) * 32767.0f);
    std::fwrite(&v, 2, 1, f);
  }
  const bool ok = std::fclose(f) == 0;
  if (!ok)
    std::fprintf(stderr, "error: failed writing %s\n", path.c_str());
  return ok;
}

bool render(const std::string& dir, const char* name, double bpmA,
            double bpmB, bool vocalA, bool vocalB) {
  auto a = track(bpmA, 24, 220, vocalA);
  auto b = track(bpmB, 24, 261.63, vocalB);
  PcmAnalyzer anA(0), anB(0);
  anA.feed(a.data(), a.size() / kChannels);
  anB.feed(b.data(), b.size() / kChannels);
  TransitionRequest req;
  req.mode = TransitionMode::AutoMix;
  req.hasNext = true;
  req.currentPositionSeconds = 8;
  req.currentDurationSeconds = 24;
  req.nextDurationSeconds = 24;
  req.automixSeconds = 12;
  auto plan = automix::TransitionPlanner{}.plan(
      req, anA.snapshot(true), anB.snapshot(true));
  // Render from the planning origin: current deck starts at 8 s.
  std::vector<float> aTail(a.begin() + 8 * kSampleRate * kChannels,
                           a.end());
  MemorySource srcA(aTail), srcB(b);
  Mixer mixer(srcA, srcB, plan, 0);
  const std::uint64_t total =
      static_cast<std::uint64_t>((plan.startInSeconds +
                                  plan.fadeSeconds + 6) *
                                 kSampleRate);
  std::vector<float> out(total * kChannels);
  mixer.render(out.data(), total);
  double rms = 0, peak = 0;
  std::uint64_t clipped = 0;
  for (float s : out) {
    rms += s * s;
    peak = std::max(peak, std::fabs(static_cast<double>(s)));
    if (std::fabs(s) >= 0.999f) ++clipped;
  }
  rms = std::sqrt(rms / out.size());
  std::printf(
      "%s: kind=%s fade=%.2fs stretch=%.4f vocalOverlap=%.2fs "
      "rms=%.3f peak=%.3f clipped=%llu\n",
      name, toString(plan.kind), plan.fadeSeconds,
      plan.timeStretchRatio, plan.vocalOverlapSeconds, rms, peak,
      static_cast<unsigned long long>(clipped));
  return writeWav(dir + "/" + name + ".wav", out);
}
} // namespace

int main(int argc, char** argv) {
  const std::string dir = argc > 1 ? argv[1] : ".";
  bool ok = render(dir, "automix-close-tempi", 120, 124, false, false);
  ok = render(dir, "automix-vocal-clash", 120, 120, true, true) && ok;
  ok = render(dir, "automix-far-tempi", 100, 140, false, false) && ok;
  return ok ? 0 : 1;
}
