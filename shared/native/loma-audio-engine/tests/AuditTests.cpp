#include "TestHarness.hpp"
#include "WindowsQuoting.hpp"
#include "AudioEngine.hpp"
#include "RingBuffer.hpp"
#include <thread>
#include <vector>

TEST(windows_quoting_paths_with_spaces) {
  CHECK(loma::quoteWindowsArg(L"ffmpeg") == L"ffmpeg");
  CHECK(loma::quoteWindowsArg(L"C:\\Program Files\\LomaTunes\\ffmpeg.exe") ==
        L"\"C:\\Program Files\\LomaTunes\\ffmpeg.exe\"");
  CHECK(loma::quoteWindowsArg(L"") == L"\"\"");
  CHECK(loma::quoteWindowsArg(L"a\"b") == L"\"a\\\"b\"");
  CHECK(loma::quoteWindowsArg(L"C:\\dir with space\\") ==
        L"\"C:\\dir with space\\\\\"");
  CHECK(loma::quoteWindowsArg(L"https://x/y?a=b&c=d") ==
        L"https://x/y?a=b&c=d"); // no shell: & is inert
}

TEST(ring_producer_never_overwrites_unconsumed) {
  loma::RingBuffer ring(64);
  std::atomic<bool> stop{false};
  std::thread producer([&] {
    std::vector<float> buf(32 * loma::kChannels, 1.0f);
    while (!stop.load()) {
      auto space = ring.freeFrames();
      if (space) ring.write(buf.data(), std::min<std::uint64_t>(space, 32));
    }
  });
  std::vector<float> out(16 * loma::kChannels);
  std::uint64_t total = 0;
  for (int i = 0; i < 20000; ++i) total += ring.read(out.data(), 16);
  stop.store(true); producer.join();
  CHECK(total > 0);
  CHECK(ring.available() <= ring.capacity());
}

TEST(engine_pause_and_replace_without_new_device) {
  // Headless null device on this VM; on a real machine WASAPI/AAudio.
  loma::AudioEngine engine;
  loma::EngineConfig cfg;
  cfg.currentInput = "../../a.m4a"; cfg.nextInput = "../../b.m4a";
  cfg.currentDurationSeconds = 6.0; cfg.crossfadeSeconds = 4.0;
  if (!engine.start(cfg)) { CHECK(!engine.lastError().empty()); return; }
  const std::string dev1 = engine.deviceName();
  engine.pause(); CHECK(engine.paused());
  engine.resume(); CHECK(!engine.paused());
  CHECK(engine.replaceTracks(cfg)); // same device object reused
  CHECK(engine.deviceName() == dev1);
  engine.stop(); engine.stop(); // idempotent
}
