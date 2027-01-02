#pragma once
// LomaAudioEngine - shared types. Core has no platform dependency:
// Windows (WASAPI via miniaudio) and Android (AAudio via miniaudio)
// differ only in the platform/ adapters.
#include <cmath>
#include <cstdint>
#include <optional>

namespace loma {

inline constexpr std::uint32_t kSampleRate = 48000;
inline constexpr std::uint32_t kChannels = 2; // stereo interleaved f32
inline constexpr std::uint32_t kScratchFrames = 1024;
inline constexpr double kDefaultCrossfadeSeconds = 4.0;
// -1 dB headroom applied in EVERY phase (BEFORE/CROSSFADING/AFTER) so
// gain staging is consistent and the sum of two full-scale decks
// stays below 0 dBFS after the soft knee in Mixer. Not a limiter:
// a lookahead limiter can replace softLimit() later (see Mixer.hpp).
inline constexpr float kHeadroomGain = 0.89125094f;

enum class Phase { Before, Crossfading, After };
enum class DeckId { Current, Next };

struct CrossfadePlan {
  std::uint64_t startFrame = 0;   // mixer output frame where fade begins
  std::uint64_t fadeFrames = 0;   // >= 1 when valid
  std::uint64_t durationFrames = 0;
};

// Safe seconds -> frames. Rejects NaN/inf/negative; clamps instead of
// overflowing. Metadata duration may differ from decoded frames, so
// the Mixer also reacts to real EOF (early/late) at runtime.
inline std::optional<std::uint64_t> secondsToFrames(double seconds,
                                                     std::uint32_t rate) {
  if (!std::isfinite(seconds) || seconds < 0.0 || rate == 0) return std::nullopt;
  const double frames = seconds * static_cast<double>(rate);
  if (frames > 9.0e18) return std::nullopt;
  return static_cast<std::uint64_t>(std::llround(frames));
}

// Validates duration/fade: fade never exceeds the track, short tracks
// fade over their whole length starting at frame 0, no underflow.
inline std::optional<CrossfadePlan> planCrossfade(double durationSeconds,
                                                   double fadeSeconds,
                                                   std::uint32_t rate) {
  auto duration = secondsToFrames(durationSeconds, rate);
  auto fade = secondsToFrames(fadeSeconds, rate);
  if (!duration || !fade || *duration == 0) return std::nullopt;
  CrossfadePlan plan;
  plan.durationFrames = *duration;
  plan.fadeFrames = *fade;
  if (plan.fadeFrames > plan.durationFrames) plan.fadeFrames = plan.durationFrames;
  // fade == 0 means crossfade OFF: fadeFrames stays 0 and startFrame
  // is the duration, so the mixer never enters Crossfading for a
  // prepared next; at real EOF it switches decks in one block.
  plan.startFrame = plan.durationFrames - plan.fadeFrames;
  return plan;
}

} // namespace loma
