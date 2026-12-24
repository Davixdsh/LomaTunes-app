// Isolated MSVC/WASAPI smoke for LomaAudioEngine (Windows).
//
// Proves, on a CI runner with no installer/Release involved:
//   1. WASAPI shared-mode probe (default render endpoint ->
//      IAudioClient Initialize(SHARED) -> Start -> Stop) with the
//      first failing HRESULT + step named.
//   2. The real AudioEngineFacade loading a generated WAV through
//      the bundled FFmpeg payload, playing (position advances),
//      pausing, seeking and unloading. Crossfade stays off (the
//      facade hardcodes it; prepareNext is never called).
//
// Exit codes: 0 = playback proven, or explicit device blocker
// (probe and engine both fail at the device: the runner has no
// usable render endpoint -- decode/prebuffer still ran first);
// 1 = non-device failure; 2 = probe OK but engine device failed
// (a real bug, not a runner limitation).
#include <windows.h>

#include "AudioEngineFacade.h"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>

namespace {

std::string HrHex(int64_t hr) {
  char buf[16]{};
  std::snprintf(buf, sizeof(buf), "0x%08X",
                static_cast<unsigned>(static_cast<uint32_t>(hr)));
  return buf;
}

std::string MakeWav(double seconds) {
  char temp[MAX_PATH]{};
  GetTempPathA(MAX_PATH, temp);
  std::string path = std::string(temp) + "loma-audio-engine-smoke.wav";
  FILE* f = nullptr;
  if (fopen_s(&f, path.c_str(), "wb") != 0 || !f) return {};
  const int rate = 48000, channels = 2, bits = 16;
  const int frames = static_cast<int>(seconds * rate);
  const int dataBytes = frames * channels * bits / 8;
  auto u32 = [&](uint32_t v) { std::fwrite(&v, 4, 1, f); };
  auto u16 = [&](uint16_t v) { std::fwrite(&v, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f); u32(36 + dataBytes);
  std::fwrite("WAVEfmt ", 1, 8, f); u32(16); u16(1); u16(channels);
  u32(rate); u32(rate * channels * bits / 8); u16(channels * bits / 8);
  u16(bits); std::fwrite("data", 1, 4, f); u32(dataBytes);
  for (int i = 0; i < frames; ++i) {
    const auto s = static_cast<int16_t>(
        8000 * std::sin(2 * 3.14159265 * 440 * i / rate));
    std::fwrite(&s, 2, 1, f);
    std::fwrite(&s, 2, 1, f);
  }
  std::fclose(f);
  return path;
}

bool WaitPosition(lomatunes::AudioEngineFacade& facade, double minMs,
                  int timeoutMs) {
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (facade.Status().positionMs >= minMs) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
  }
  return facade.Status().positionMs >= minMs;
}

}  // namespace

int main(int argc, char** argv) {
  using namespace lomatunes;
  if (argc > 1) SetEnvironmentVariableA("LOMATUNES_FFMPEG_PATH", argv[1]);

  auto probe = AudioEngineFacade::ProbeWasapiShared();
  std::printf("WASAPI_PROBE ok=%s step=%s hr=%s\n",
              probe.ok ? "true" : "false", probe.step.c_str(),
              HrHex(probe.hr).c_str());
  std::fflush(stdout);

  std::string wav = MakeWav(4.0);
  if (wav.empty()) {
    std::printf("SMOKE_FAIL stage=fixture\n");
    return 1;
  }
  auto& facade = AudioEngineFacade::Instance();
  if (!facade.Available()) {
    std::printf("SMOKE_FAIL stage=payload code=AUDIO_ENGINE_UNAVAILABLE\n");
    return 1;
  }
  AudioEngineLoadRequest request;
  request.uri = wav;
  request.durationMs = 4000;
  request.shouldPlay = true;
  request.generation = 1;
  auto status = facade.Load(request);
  if (!status.error.empty()) {
    std::printf(
        "ENGINE_LOAD_FAILED stage=%s code=%s nativeCode=%lld "
        "nativeHr=%s message=%s\n",
        status.stage.c_str(), status.errorCode.c_str(),
        static_cast<long long>(status.nativeCode),
        HrHex(status.nativeHr).c_str(), status.message.c_str());
    if (status.stage.rfind("device-", 0) == 0 && !probe.ok) {
      std::printf(
          "BLOCKER no usable WASAPI render endpoint on this runner "
          "(probe step=%s hr=%s); MSVC compile and FFmpeg "
          "decode/prebuffer ran, real-device playback not proven "
          "here.\n",
          probe.step.c_str(), HrHex(probe.hr).c_str());
      return 0;
    }
    if (status.stage.rfind("device-", 0) == 0) return 2;
    return 1;
  }
  std::printf("ENGINE_LOAD_OK playing=%s positionMs=%.0f\n",
              status.playing ? "true" : "false", status.positionMs);
  if (!WaitPosition(facade, 300, 5000)) {
    std::printf("SMOKE_FAIL stage=position positionMs=%.0f\n",
                facade.Status().positionMs);
    return 1;
  }
  facade.Pause();
  std::this_thread::sleep_for(std::chrono::milliseconds(200));
  double pausedAt = facade.Status().positionMs;
  std::this_thread::sleep_for(std::chrono::milliseconds(400));
  double pausedLater = facade.Status().positionMs;
  facade.SeekTo(1000);
  facade.Play();
  bool seekOk = WaitPosition(facade, 1100, 5000);
  auto after = facade.Status();
  std::printf(
      "PLAYBACK_OK positionMs=%.0f pausedAt=%.0f pausedLater=%.0f "
      "seekOk=%s volume=%.2f\n",
      after.positionMs, pausedAt, pausedLater, seekOk ? "true" : "false",
      after.volume);
  facade.Unload();
  if (!seekOk || pausedLater - pausedAt > 150) return 1;
  return 0;
}
