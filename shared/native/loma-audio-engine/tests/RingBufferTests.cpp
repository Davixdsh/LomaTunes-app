#include <thread>
#include <vector>

#include "RingBuffer.hpp"
#include "TestHarness.hpp"

using namespace loma;

namespace {
std::vector<float> ramp(std::uint64_t frames, float start = 0.0f) {
  std::vector<float> v(frames * kChannels);
  for (std::uint64_t i = 0; i < frames; ++i)
    v[i * kChannels] = v[i * kChannels + 1] = start + static_cast<float>(i);
  return v;
}
} // namespace

TEST(ring_write_read_normal) { // case 1
  RingBuffer ring(64);
  auto in = ramp(10);
  ring.write(in.data(), 10);
  CHECK(ring.available() == 10);
  std::vector<float> out(10 * kChannels);
  CHECK(ring.read(out.data(), 10) == 10);
  CHECK(out == in);
  CHECK(ring.available() == 0);
}

TEST(ring_full) { // case 2
  RingBuffer ring(16);
  auto in = ramp(16);
  ring.write(in.data(), 16);
  CHECK(ring.freeFrames() == 0);
  CHECK(ring.available() == 16);
  std::vector<float> out(16 * kChannels);
  CHECK(ring.read(out.data(), 16) == 16);
  CHECK(out == in); // nothing overwritten
}

TEST(ring_empty) { // case 3
  RingBuffer ring(16);
  std::vector<float> out(8 * kChannels, 123.0f);
  CHECK(ring.read(out.data(), 8) == 0);
  for (float v : out) CHECK(v == 0.0f); // zero-filled, no stale data
}

TEST(ring_wraparound) { // case 4
  RingBuffer ring(16);
  auto a = ramp(12, 0);
  ring.write(a.data(), 12);
  std::vector<float> out(12 * kChannels);
  CHECK(ring.read(out.data(), 12) == 12);
  auto b = ramp(12, 100); // wraps past end of storage
  ring.write(b.data(), 12);
  CHECK(ring.read(out.data(), 12) == 12);
  CHECK(out == b);
}

TEST(ring_concurrent_spsc) { // case 5 + stress
  RingBuffer ring(1024);
  constexpr std::uint64_t kTotal = 200000;
  std::thread producer([&] {
    std::uint64_t sent = 0;
    float buf[64 * kChannels];
    while (sent < kTotal) {
      const std::uint64_t n = std::min<std::uint64_t>(64, kTotal - sent);
      if (ring.freeFrames() < n) { std::this_thread::yield(); continue; }
      for (std::uint64_t i = 0; i < n; ++i)
        buf[i * kChannels] = buf[i * kChannels + 1] =
            static_cast<float>(sent + i);
      ring.write(buf, n);
      sent += n;
    }
  });
  std::uint64_t received = 0;
  bool ordered = true;
  float buf[64 * kChannels];
  while (received < kTotal) {
    const std::uint64_t got = ring.read(buf, 64);
    for (std::uint64_t i = 0; i < got; ++i)
      if (buf[i * kChannels] != static_cast<float>(received + i)) ordered = false;
    received += got;
    if (got == 0) std::this_thread::yield();
  }
  producer.join();
  CHECK(ordered);
  CHECK(received == kTotal);
}
