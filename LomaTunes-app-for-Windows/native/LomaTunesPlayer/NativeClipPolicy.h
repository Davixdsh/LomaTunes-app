#pragma once
// Pure policy for the native clip route + the log/fullscreen
// helpers that outlived the removed WebView2 clip route.
// No WinRT here: every decision is unit-testable in principle
// and mirrored by the JS contract tests.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <string>

namespace lomatunes::native_clip {

// --- A/V sync correction (audio is the master clock) -------
// driftMs = video position - audio position.
enum class SyncAction { kLocked, kRateNudge, kSeekVideo };

struct SyncDecision {
  SyncAction action = SyncAction::kLocked;
  double videoRate = 1.0;
};

inline SyncDecision DecideSync(double driftMs, double baseRate) {
  const double base = std::clamp(baseRate, 0.25, 4.0);
  const double gap = std::abs(driftMs);
  if (!std::isfinite(driftMs) || gap <= 40.0) {
    return {SyncAction::kLocked, base};
  }
  if (gap > 1500.0) return {SyncAction::kSeekVideo, base};
  // Close the gap over ~4s, capped: 2% fine, 5% coarse.
  // Video ahead (drift > 0) slows down; behind speeds up.
  const double cap = gap <= 250.0 ? 0.02 : 0.05;
  const double nudge = std::min(cap, gap / 4000.0);
  const double factor = driftMs > 0 ? (1.0 - nudge) : (1.0 + nudge);
  return {SyncAction::kRateNudge, base * factor};
}

// Surface ack tolerance: element/island must match the Fabric
// frame within 2 DIP or 2% (rounding/DPI), never 0-height.
inline bool SizeWithinTolerance(double actual, double frame) {
  if (!(actual > 0) || !(frame > 0)) return false;
  return std::abs(actual - frame) <= std::max(2.0, frame * 0.02);
}

// --- log helpers (moved from the removed clip route) -------
inline bool ShouldRotateLog(uint64_t sizeBytes) {
  constexpr uint64_t kMaxLogBytes = 2ull * 1024ull * 1024ull;
  return sizeBytes >= kMaxLogBytes;
}

inline std::string SanitizeLogLine(std::string line) {
  constexpr size_t kMaxLine = 2048;
  for (auto& c : line) {
    if (c == '\r' || c == '\n') c = ' ';
  }
  if (line.size() > kMaxLine) line.resize(kMaxLine);
  return line;
}

// --- fullscreen key dedupe ---------------------------------
// The same physical press can be reported by more than one
// own-window path (thread hook, subclass). Dedupe only a
// report from a DIFFERENT source than the last accepted
// press of the same key inside the window: a repeat from
// the same source is a real second press, however fast.
struct FullscreenKeyDedupe {
  bool valid = false;
  bool released = false;
  bool escape = false;
  int source = -1;
  int64_t tickMs = 0;
  static constexpr int64_t kWindowMs = 150;

  bool Accept(bool isEscape, int reportSource, int64_t nowMs) {
    if (valid && escape == isEscape && source != reportSource &&
        nowMs - tickMs >= 0 && nowMs - tickMs < kWindowMs) {
      return false;
    }
    valid = true;
    released = false;
    escape = isEscape;
    source = reportSource;
    tickMs = nowMs;
    return true;
  }
  void Invalidate() {
    valid = false;
    released = false;
  }
  // Key-up tombstone: a late duplicate keydown from another
  // source after release is still the same tap.
  void Release(bool isEscape) {
    if (valid && escape == isEscape) released = true;
  }
};

}  // namespace lomatunes::native_clip
