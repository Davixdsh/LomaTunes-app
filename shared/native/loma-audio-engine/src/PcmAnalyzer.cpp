#include "PcmAnalyzer.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

namespace loma {
namespace {

constexpr double kHopSeconds =
    static_cast<double>(PcmAnalyzer::kHopFrames) / kSampleRate;
constexpr double kMinBpm = 40.0;
constexpr double kMaxBpm = 200.0;
constexpr double kMinTempoSeconds = 4.0;

double clamp01(double v) { return std::min(1.0, std::max(0.0, v)); }

double energyFromDb(double db) { return clamp01((db + 40.0) / 35.0); }

float sanitize(float v) { return std::isfinite(v) ? v : 0.0f; }

// Iterative radix-2 FFT, size PcmAnalyzer::kWindowFrames.
void fft1024(float* re, float* im) {
  constexpr std::uint32_t n = PcmAnalyzer::kWindowFrames;
  for (std::uint32_t i = 1, j = 0; i < n; ++i) {
    std::uint32_t bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      std::swap(re[i], re[j]);
      std::swap(im[i], im[j]);
    }
  }
  constexpr double kPi = 3.14159265358979323846;
  for (std::uint32_t len = 2; len <= n; len <<= 1) {
    const double ang = -2.0 * kPi / static_cast<double>(len);
    const float wr = static_cast<float>(std::cos(ang));
    const float wi = static_cast<float>(std::sin(ang));
    for (std::uint32_t i = 0; i < n; i += len) {
      float cwr = 1.0f, cwi = 0.0f;
      for (std::uint32_t k = 0; k < len / 2; ++k) {
        const std::uint32_t a = i + k, b = i + k + len / 2;
        const float vr = re[b] * cwr - im[b] * cwi;
        const float vi = re[b] * cwi + im[b] * cwr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
        const float nextWr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nextWr;
      }
    }
  }
}

double onsetAt(const std::vector<float>& onset, double hopPos) {
  if (onset.empty() || hopPos < 0.0) return 0.0;
  const auto i = static_cast<std::size_t>(hopPos);
  if (i >= onset.size() - 1) return onset.back();
  const double frac = hopPos - static_cast<double>(i);
  return onset[i] * (1.0 - frac) + onset[i + 1] * frac;
}

} // namespace

void PcmAnalyzer::feed(const float* interleaved, std::uint64_t frames) {
  if (!interleaved || frames == 0) return;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    fedFrames_ += frames;
  }
  for (std::uint64_t i = 0; i < frames; ++i) {
    const float l = sanitize(interleaved[i * kChannels]);
    const float r = sanitize(interleaved[i * kChannels + 1]);
    hopMono_[hopFill_] = 0.5f * (l + r);
    hopPowerSum_ += 0.5 * (static_cast<double>(l) * l +
                            static_cast<double>(r) * r);
    const double mid = 0.5 * (static_cast<double>(l) + r);
    const double side = 0.5 * (static_cast<double>(l) - r);
    hopMidPowerSum_ += mid * mid;
    hopSidePowerSum_ += side * side;
    hopPeak_ = std::max(hopPeak_, std::max(std::fabs(l), std::fabs(r)));
    if (++hopFill_ == kHopFrames) {
      processHop();
      hopFill_ = 0;
      hopPowerSum_ = 0.0;
      hopMidPowerSum_ = 0.0;
      hopSidePowerSum_ = 0.0;
      hopPeak_ = 0.0f;
    }
  }
}

void PcmAnalyzer::processHop() {
  const double meanSquare = hopPowerSum_ / kHopFrames;
  const double rmsDb =
      meanSquare > 0.0 ? 10.0 * std::log10(meanSquare) : -120.0;

  std::memmove(window_, window_ + kHopFrames,
               kHopFrames * sizeof(float));
  std::memcpy(window_ + kHopFrames, hopMono_, kHopFrames * sizeof(float));

  static const std::array<float, kWindowFrames> kHann = [] {
    std::array<float, kWindowFrames> w{};
    constexpr double kPi = 3.14159265358979323846;
    for (std::uint32_t i = 0; i < kWindowFrames; ++i)
      w[i] = static_cast<float>(
          0.5 - 0.5 * std::cos(2.0 * kPi * i / (kWindowFrames - 1)));
    return w;
  }();
  std::array<float, kWindowFrames> re{}, im{};
  for (std::uint32_t i = 0; i < kWindowFrames; ++i)
    re[i] = window_[i] * kHann[i];
  fft1024(re.data(), im.data());

  double flux = 0.0, magSum = 0.0;
  double vocalBandPower = 0.0, totalPower = 0.0;
  for (std::uint32_t bin = 1; bin < kWindowFrames / 2; ++bin) {
    const float mag = std::sqrt(re[bin] * re[bin] + im[bin] * im[bin]);
    magSum += mag;
    // Vocal proxy spectrum: 250 Hz-4 kHz share of 40 Hz-12 kHz
    // power (bin = 46.875 Hz at 48 kHz / 1024).
    const double power = static_cast<double>(mag) * mag;
    if (bin <= 256) totalPower += power;
    if (bin >= 6 && bin <= 85) vocalBandPower += power;
    if (havePrevMag_ && mag > prevMag_[bin]) flux += mag - prevMag_[bin];
    prevMag_[bin] = mag;
  }
  havePrevMag_ = true;
  const float onset =
      magSum > 1e-9 ? static_cast<float>(std::min(1.0, flux / magSum))
                    : 0.0f;
  // Per-hop vocal-activity proxy: mid-band dominance x
  // centeredness (lead vocals sit in the mid channel; wide
  // pads/hats/bass score low) x level gate x syllabic onset
  // modulation. Conservative by design: it only shortens
  // overlaps, never invents a longer one.
  const double bandRatio =
      totalPower > 1e-12 ? vocalBandPower / totalPower : 0.0;
  const double bandScore = clamp01((std::sqrt(bandRatio) - 0.18) / 0.55);
  const double midSide = hopMidPowerSum_ + hopSidePowerSum_;
  const double centeredness =
      midSide > 1e-12 ? hopMidPowerSum_ / midSide : 0.0;
  const double centerScore = clamp01((centeredness - 0.45) / 0.55);
  const double levelGate = clamp01((rmsDb + 42.0) / 20.0);
  const double modulation = 0.8 + 0.2 * std::min(1.0, onset * 3.0);
  const float vocal = static_cast<float>(clamp01(
      bandScore * centerScore * levelGate * modulation));

  std::lock_guard<std::mutex> lock(mutex_);
  peak_ = std::max(peak_, hopPeak_);
  if (onset_.size() < kMaxHops) {
    onset_.push_back(onset);
    hopRmsDb_.push_back(static_cast<float>(rmsDb));
    hopVocal_.push_back(vocal);
  }
  if (rmsDb > kSilenceThresholdDb) {
    gatedPowerSum_ += hopPowerSum_;
    gatedFrames_ += kHopFrames;
  }
}

std::uint64_t PcmAnalyzer::fedFrames() const {
  std::lock_guard<std::mutex> lock(mutex_);
  return fedFrames_;
}

double PcmAnalyzer::analyzedToSeconds() const {
  return baseOffsetSeconds_ +
         static_cast<double>(fedFrames()) / kSampleRate;
}

TrackFeatures PcmAnalyzer::snapshot(bool complete) const {
  std::vector<float> onset, hopRmsDb, hopVocal;
  std::uint64_t fed = 0, gatedFrames = 0;
  double gatedPower = 0.0;
  float peak = 0.0f;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    onset = onset_;
    hopRmsDb = hopRmsDb_;
    hopVocal = hopVocal_;
    fed = fedFrames_;
    gatedFrames = gatedFrames_;
    gatedPower = gatedPowerSum_;
    peak = peak_;
  }

  TrackFeatures f;
  f.complete = complete;
  f.analyzedFromSeconds = baseOffsetSeconds_;
  f.analyzedToSeconds =
      baseOffsetSeconds_ + static_cast<double>(fed) / kSampleRate;
  f.analyzed = fed >= kHopFrames;
  if (!f.analyzed) return f;

  if (gatedFrames > 0 && gatedPower > 0.0) {
    f.loudnessDb = 10.0 * std::log10(gatedPower / gatedFrames);
    f.energy = energyFromDb(*f.loudnessDb);
  }
  if (peak > 0.0f) f.peakDb = 20.0 * std::log10(peak);

  const std::size_t hops = hopRmsDb.size();
  const double analyzedSeconds = hops * kHopSeconds;

  // Head/tail energy over the first/last analysed seconds (all
  // hops, silence included: a silent tail must read as low energy).
  auto windowEnergy = [&](std::size_t begin, std::size_t end) {
    if (begin >= end) return f.energy;
    double power = 0.0;
    for (std::size_t i = begin; i < end; ++i)
      power += std::pow(10.0, hopRmsDb[i] / 10.0);
    power /= static_cast<double>(end - begin);
    return power > 0.0 ? energyFromDb(10.0 * std::log10(power)) : 0.0;
  };
  const std::size_t edgeHops = std::min<std::size_t>(
      hops, static_cast<std::size_t>(10.0 / kHopSeconds));
  f.headEnergy = windowEnergy(0, edgeHops);
  f.tailEnergy = windowEnergy(hops - edgeHops, hops);

  std::size_t firstActive = hops, lastActive = 0;
  bool anyActive = false;
  for (std::size_t i = 0; i < hops; ++i) {
    if (hopRmsDb[i] > kSilenceThresholdDb) {
      if (!anyActive) firstActive = i;
      lastActive = i;
      anyActive = true;
    }
  }
  if (anyActive) {
    f.leadingSilenceEndSeconds =
        baseOffsetSeconds_ + firstActive * kHopSeconds;
    if (complete && lastActive + 1 < hops)
      f.trailingSilenceStartSeconds =
          baseOffsetSeconds_ + (lastActive + 1) * kHopSeconds;
  } else if (complete) {
    f.trailingSilenceStartSeconds = baseOffsetSeconds_;
  }
  // Head/tail vocal activity over the first/last 12 s of active
  // audio: mean proxy blended with the density of clearly
  // vocal hops, so a brief sung phrase in an otherwise
  // instrumental intro/outro does not read as full vocal.
  if (anyActive && hopVocal.size() == hops) {
    const std::size_t vocalHops = static_cast<std::size_t>(12.0 / kHopSeconds);
    auto vocalWindow = [&](std::size_t begin, std::size_t end) {
      if (begin >= end) return 0.0;
      double sum = 0.0;
      std::size_t dense = 0, active = 0;
      for (std::size_t i = begin; i < end; ++i) {
        if (hopRmsDb[i] <= kSilenceThresholdDb) continue;
        ++active;
        sum += hopVocal[i];
        if (hopVocal[i] > 0.35f) ++dense;
      }
      if (active == 0) return 0.0;
      return clamp01(0.6 * (sum / active) +
                     0.4 * (static_cast<double>(dense) / active));
    };
    f.headVocalActivity = vocalWindow(
        firstActive, std::min(hops, firstActive + vocalHops));
    const std::size_t tailBegin =
        lastActive + 1 > vocalHops ? lastActive + 1 - vocalHops : 0;
    f.tailVocalActivity = vocalWindow(tailBegin, lastActive + 1);
  }
  // Per-second vocal/energy curves for candidate scoring.
  f.analyzerVersion = 2;
  if (hops > 0 && hopVocal.size() == hops) {
    const std::size_t seconds =
        static_cast<std::size_t>(analyzedSeconds) + 1;
    f.vocalCurvePerSecond.assign(seconds, 0.0f);
    f.energyCurvePerSecond.assign(seconds, 0.0f);
    std::vector<double> vocalSum(seconds, 0.0), powerSum(seconds, 0.0);
    std::vector<std::size_t> counts(seconds, 0);
    for (std::size_t i = 0; i < hops; ++i) {
      const std::size_t sec = std::min<std::size_t>(
          seconds - 1, static_cast<std::size_t>(i * kHopSeconds));
      if (hopRmsDb[i] > kSilenceThresholdDb) vocalSum[sec] += hopVocal[i];
      powerSum[sec] += std::pow(10.0, hopRmsDb[i] / 10.0);
      ++counts[sec];
    }
    for (std::size_t sec = 0; sec < seconds; ++sec) {
      if (counts[sec] == 0) continue;
      f.vocalCurvePerSecond[sec] = static_cast<float>(
          clamp01(vocalSum[sec] / counts[sec]));
      const double power = powerSum[sec] / counts[sec];
      f.energyCurvePerSecond[sec] = static_cast<float>(
          power > 0.0 ? energyFromDb(10.0 * std::log10(power)) : 0.0);
    }
  }
  for (std::size_t i = 0; i < onset.size(); ++i) {
    if (onset[i] > 0.25f) {
      f.firstOnsetSeconds = baseOffsetSeconds_ + i * kHopSeconds;
      break;
    }
  }

  // ---- tempo / beats -------------------------------------------------
  if (analyzedSeconds < kMinTempoSeconds || onset.size() < 64) return f;
  // Smooth the onset envelope (triangular, ~64 ms) for tempo and
  // phase estimation: raw flux peaks are 1-2 hops wide, so a
  // period that is not a whole number of hops (90 BPM = 62.5)
  // autocorrelates at its double instead of itself.
  {
    std::vector<float> smoothed(onset.size(), 0.0f);
    constexpr float kWeights[7] = {1, 2, 3, 4, 3, 2, 1}; // sum 16
    for (std::size_t i = 0; i < onset.size(); ++i) {
      float sum = 0.0f;
      for (int k = -3; k <= 3; ++k) {
        const long idx = static_cast<long>(i) + k;
        if (idx >= 0 && idx < static_cast<long>(onset.size()))
          sum += kWeights[k + 3] * onset[static_cast<std::size_t>(idx)];
      }
      smoothed[i] = sum / 16.0f;
    }
    onset = std::move(smoothed);
  }
  double mean = 0.0;
  float onsetMax = 0.0f;
  for (float v : onset) {
    mean += v;
    onsetMax = std::max(onsetMax, v);
  }
  mean /= static_cast<double>(onset.size());
  double variance = 0.0;
  for (float v : onset) variance += (v - mean) * (v - mean);
  variance /= static_cast<double>(onset.size());
  const double stddev = std::sqrt(variance);
  if (stddev < 0.015 || onsetMax < 0.08f) return f; // steady/silent

  const std::size_t n = onset.size();
  const auto minLag = static_cast<std::size_t>(60.0 / kMaxBpm / kHopSeconds);
  const auto maxLag = std::min<std::size_t>(
      static_cast<std::size_t>(60.0 / kMinBpm / kHopSeconds), n / 2);
  if (maxLag <= minLag) return f;

  std::vector<double> corr(maxLag + 2, 0.0);
  const double denom = variance * static_cast<double>(n);
  for (std::size_t lag = minLag; lag <= maxLag; ++lag) {
    double sum = 0.0;
    for (std::size_t i = 0; i + lag < n; ++i)
      sum += (onset[i] - mean) * (onset[i + lag] - mean);
    corr[lag] = sum / denom *
                (static_cast<double>(n) / static_cast<double>(n - lag));
  }
  // Integer lags alone favour multiples of the true period when
  // the period is not a whole number of hops (90 BPM = 62.5 hops
  // autocorrelates best at 125). Refine fractional lags around
  // the strongest integer candidates and their subharmonics
  // (lag/2, lag/3), scoring with the tempo prior, so the true
  // period competes fairly against its multiples.
  auto corrAt = [&](double lag) {
    double sum = 0.0;
    const std::size_t whole = static_cast<std::size_t>(lag);
    const double frac = lag - static_cast<double>(whole);
    for (std::size_t i = 0; i + whole + 1 < n; ++i) {
      const double shifted =
          onset[i + whole] * (1.0 - frac) + onset[i + whole + 1] * frac;
      sum += (onset[i] - mean) * (shifted - mean);
    }
    return sum / denom * (static_cast<double>(n) /
                          (static_cast<double>(n) - lag));
  };
  auto scoreAt = [&](double lag, double r) {
    const double bpm = 60.0 / (lag * kHopSeconds);
    const double logRatio = std::log2(bpm / 120.0);
    const double prior = std::exp(-0.5 * logRatio * logRatio);
    return r * (0.7 + 0.3 * prior);
  };
  std::vector<std::size_t> peaks;
  for (std::size_t lag = minLag; lag <= maxLag; ++lag) {
    const double left = lag > minLag ? corr[lag - 1] : -1e30;
    const double right = lag < maxLag ? corr[lag + 1] : -1e30;
    if (corr[lag] >= left && corr[lag] >= right) peaks.push_back(lag);
  }
  std::sort(peaks.begin(), peaks.end(),
            [&](std::size_t a, std::size_t b) { return corr[a] > corr[b]; });
  if (peaks.size() > 5) peaks.resize(5);
  std::vector<double> candidates;
  for (std::size_t peak : peaks) {
    for (double divisor : {1.0, 2.0, 3.0}) {
      const double cand = static_cast<double>(peak) / divisor;
      if (cand < static_cast<double>(minLag) ||
          cand > static_cast<double>(maxLag))
        continue;
      bool duplicate = false;
      for (double existing : candidates)
        if (std::fabs(existing - cand) < 1.0) duplicate = true;
      if (!duplicate) candidates.push_back(cand);
    }
  }
  double bestLagF = static_cast<double>(minLag);
  double bestScore = -1e30, rBest = 0.0;
  for (double cand : candidates) {
    for (double lag = cand - 1.5; lag <= cand + 1.5; lag += 0.1) {
      if (lag < static_cast<double>(minLag) ||
          lag > static_cast<double>(maxLag))
        continue;
      const double r = corrAt(lag);
      const double score = scoreAt(lag, r);
      if (score > bestScore) {
        bestScore = score;
        bestLagF = lag;
        rBest = r;
      }
    }
  }
  double confidence = clamp01((rBest - 0.12) / 0.55);
  confidence *= 0.6 + 0.4 * std::min(1.0, analyzedSeconds / 12.0);
  f.bpmConfidence = confidence;
  if (confidence < 0.15) return f;

  const double periodHops = bestLagF;
  const double periodSeconds = periodHops * kHopSeconds;
  f.bpm = 60.0 / periodSeconds;

  // Beat phase: maximize onset strength on the grid.
  double bestPhase = 0.0, bestPhaseScore = -1.0;
  for (double phase = 0.0; phase < periodHops; phase += 0.5) {
    double score = 0.0;
    int count = 0;
    for (double pos = phase; pos < static_cast<double>(n);
         pos += periodHops) {
      score += onsetAt(onset, pos);
      ++count;
    }
    if (count > 0) score /= count;
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhase = phase;
    }
  }
  // Refine period/phase by regressing actual onset-peak
  // positions against beat index: autocorrelation lag resolution
  // (and hop quantization of peaks) biases the period by up to
  // ~1%, which would drift the grid over a long fade; the
  // regression slope averages that quantization out.
  double refinedPeriod = periodHops;
  double refinedPhase = bestPhase;
  {
    std::vector<double> xs, ys;
    const double search = 0.25 * periodHops;
    int index = 0;
    for (double pos = bestPhase; pos < static_cast<double>(n);
         pos += periodHops, ++index) {
      const long lo = std::max(0L, std::lround(pos - search));
      const long hi = std::min(static_cast<long>(n) - 1,
                               std::lround(pos + search));
      long peak = lo;
      for (long i = lo; i <= hi; ++i)
        if (onset[static_cast<std::size_t>(i)] >
            onset[static_cast<std::size_t>(peak)])
          peak = i;
      if (onset[static_cast<std::size_t>(peak)] < mean + 0.5 * stddev)
        continue;
      double peakPos = static_cast<double>(peak);
      if (peak > 0 && peak + 1 < static_cast<long>(n)) {
        const double a = onset[static_cast<std::size_t>(peak - 1)];
        const double b = onset[static_cast<std::size_t>(peak)];
        const double c = onset[static_cast<std::size_t>(peak + 1)];
        const double d = a - 2.0 * b + c;
        if (std::fabs(d) > 1e-12)
          peakPos += std::clamp(0.5 * (a - c) / d, -1.0, 1.0);
      }
      xs.push_back(index);
      ys.push_back(peakPos);
    }
    if (xs.size() >= 8) {
      double mx = 0.0, my = 0.0;
      for (std::size_t i = 0; i < xs.size(); ++i) {
        mx += xs[i];
        my += ys[i];
      }
      mx /= xs.size();
      my /= ys.size();
      double sxy = 0.0, sxx = 0.0;
      for (std::size_t i = 0; i < xs.size(); ++i) {
        sxy += (xs[i] - mx) * (ys[i] - my);
        sxx += (xs[i] - mx) * (xs[i] - mx);
      }
      if (sxx > 0.0) {
        const double slope = sxy / sxx;
        const double intercept = my - slope * mx;
        double residual = 0.0;
        for (std::size_t i = 0; i < xs.size(); ++i) {
          const double err = ys[i] - (intercept + slope * xs[i]);
          residual += err * err;
        }
        residual = std::sqrt(residual / xs.size());
        if (slope > 0.0 &&
            std::fabs(slope - periodHops) / periodHops < 0.03 &&
            residual < 0.15 * periodHops) {
          refinedPeriod = slope;
          refinedPhase = intercept;
        }
      }
    }
  }
  f.bpm = 60.0 / (refinedPeriod * kHopSeconds);
  const long firstIndex =
      refinedPhase < 0.0
          ? static_cast<long>(std::ceil(-refinedPhase / refinedPeriod))
          : 0;
  for (long k = firstIndex;; ++k) {
    const double pos = refinedPhase + k * refinedPeriod;
    if (pos >= static_cast<double>(n)) break;
    f.beatTimesSeconds.push_back(baseOffsetSeconds_ + pos * kHopSeconds);
  }
  if (f.beatTimesSeconds.empty()) return f;

  // Downbeat: strongest accent class mod 4 (assumed 4/4).
  double accent[4] = {0, 0, 0, 0};
  int accentCount[4] = {0, 0, 0, 0};
  for (std::size_t i = 0; i < f.beatTimesSeconds.size(); ++i) {
    // Accent from hop power near the beat, not normalized flux:
    // flux saturates near 1 for loud and quiet onsets alike and
    // would erase the downbeat accent it is meant to measure.
    const long hopPos = std::lround(
        (f.beatTimesSeconds[i] - baseOffsetSeconds_) / kHopSeconds);
    double power = 0.0;
    for (long k = -2; k <= 2; ++k) {
      const long idx = hopPos + k;
      if (idx >= 0 && idx < static_cast<long>(hopRmsDb.size()))
        power = std::max(power, std::pow(10.0, hopRmsDb[idx] / 10.0));
    }
    accent[i % 4] += power;
    ++accentCount[i % 4];
  }
  int downbeat = 0;
  double accentAvg[4];
  for (int i = 0; i < 4; ++i) {
    accentAvg[i] = accentCount[i] ? accent[i] / accentCount[i] : 0.0;
    if (accentAvg[i] > accentAvg[downbeat]) downbeat = i;
  }
  double others = 0.0;
  for (int i = 0; i < 4; ++i)
    if (i != downbeat) others += accentAvg[i];
  others /= 3.0;
  f.phraseConfidence = accentAvg[downbeat] > 1e-9
                           ? clamp01((accentAvg[downbeat] - others) /
                                     accentAvg[downbeat])
                           : 0.0;
  for (std::size_t i = static_cast<std::size_t>(downbeat);
       i < f.beatTimesSeconds.size(); i += 4)
    f.barTimesSeconds.push_back(f.beatTimesSeconds[i]);
  for (std::size_t i = static_cast<std::size_t>(downbeat);
       i < f.beatTimesSeconds.size(); i += 16)
    f.phraseTimesSeconds.push_back(f.beatTimesSeconds[i]);
  return f;
}

} // namespace loma
