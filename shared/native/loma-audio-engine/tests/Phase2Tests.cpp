// Phase 2 tests: lifecycle, concurrency, events, async preparation.
// Uses the public API with real FFmpeg decoding generated WAV tones
// on the null device (this VM). Invariants are asserted, not just
// "threads ran".
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

#include "LomaAudioEngineApi.hpp"
#include "Mixer.hpp"
#include "TestHarness.hpp"
#include "FakeSource.hpp"

using namespace loma::api;
using namespace std::chrono_literals;

namespace {

std::string makeWav(const char* name, double seconds, double freq = 440) {
  const std::string path = std::string("/tmp/loma_phase2_") + name + ".wav";
  FILE* f = std::fopen(path.c_str(), "wb");
  const int rate = 48000, channels = 2, bits = 16;
  const int frames = static_cast<int>(seconds * rate);
  const int dataBytes = frames * channels * bits / 8;
  auto u32 = [&](std::uint32_t v) { std::fwrite(&v, 4, 1, f); };
  auto u16 = [&](std::uint16_t v) { std::fwrite(&v, 2, 1, f); };
  std::fwrite("RIFF", 1, 4, f); u32(36 + dataBytes);
  std::fwrite("WAVEfmt ", 1, 8, f); u32(16); u16(1); u16(channels);
  u32(rate); u32(rate * channels * bits / 8); u16(channels * bits / 8);
  u16(bits); std::fwrite("data", 1, 4, f); u32(dataBytes);
  for (int i = 0; i < frames; ++i) {
    const auto s = static_cast<std::int16_t>(
        12000 * std::sin(2 * 3.14159265 * freq * i / rate));
    std::fwrite(&s, 2, 1, f); std::fwrite(&s, 2, 1, f);
  }
  std::fclose(f);
  return path;
}

struct Events {
  std::mutex m;
  std::vector<Event> all;
  void attach(IAudioEngine& e) {
    e.setEventCallback([this](const Event& ev) {
      std::lock_guard<std::mutex> lock(m);
      all.push_back(ev);
    });
  }
  bool has(EventType t, const std::string& id = "") {
    std::lock_guard<std::mutex> lock(m);
    for (auto& e : all)
      if (e.type == t && (id.empty() || e.trackId == id)) return true;
    return false;
  }
  bool auditHas(const std::string& needle) {
    std::lock_guard<std::mutex> lock(m);
    for (auto& e : all)
      if (e.type == EventType::TransitionDiagnostic &&
          e.audit.find(needle) != std::string::npos)
        return true;
    return false;
  }
  std::size_t count() {
    std::lock_guard<std::mutex> lock(m);
    return all.size();
  }
};

bool waitFor(std::function<bool()> pred, int timeoutMs = 8000) {
  const auto deadline =
      std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < deadline) {
    if (pred()) return true;
    std::this_thread::sleep_for(10ms);
  }
  return pred();
}

Config testConfig() {
  Config c;
  c.prebufferMs = 200;
  c.prebufferTimeoutMs = 5000;
  return c;
}
Track track(const char* id, const std::string& path, double dur) {
  return Track{id, path, dur};
}

} // namespace

TEST(api_play_without_track_and_invalid) {
  auto e = createAudioEngine(testConfig());
  CHECK(e->state() == State::Idle);
  CHECK(e->play() == Result::InvalidState);
  CHECK(e->resume() == Result::InvalidState);
  CHECK(e->skipToNext() == Result::InvalidState);
  CHECK(e->load(Track{"x", "", 1.0}) == Result::Failure);
  CHECK(e->setCrossfade(true, -1.0) == Result::Failure);
  CHECK(e->setCrossfade(true, NAN) == Result::Failure);
  CHECK(e->shutdown() == Result::Success);
  CHECK(e->state() == State::Stopped);
  CHECK(e->resume() == Result::Failure); // resume after shutdown
  CHECK(e->load(track("a", makeWav("inv", 0.5), 0.5)) == Result::Failure);
  CHECK(e->shutdown() == Result::Success); // idempotent
}

TEST(api_load_play_pause_resume_events) {
  auto e = createAudioEngine(testConfig());
  Events ev; ev.attach(*e);
  const auto path = makeWav("basic", 3.0);
  const auto t0 = std::chrono::steady_clock::now();
  CHECK(e->load(track("a", path, 3.0)) == Result::InProgress);
  // Async: load returns fast, does not block on prebuffer.
  CHECK(std::chrono::steady_clock::now() - t0 < 500ms);
  CHECK(e->play() != Result::Failure);
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  CHECK(waitFor([&] { return ev.has(EventType::TrackStarted, "a"); }));
  CHECK(waitFor([&] { return e->positionFrames() > 4800; }));
  CHECK(e->pause() == Result::Success);
  CHECK(waitFor([&] { return e->state() == State::Paused; }));
  const auto pos = e->positionFrames();
  std::this_thread::sleep_for(300ms);
  CHECK(e->positionFrames() == pos); // frozen while paused
  CHECK(e->resume() == Result::Success);
  CHECK(waitFor([&] { return e->positionFrames() > pos; }));
  CHECK(ev.has(EventType::PlaybackPaused));
  CHECK(e->shutdown() == Result::Success);
  CHECK(waitFor([&] { return ev.has(EventType::EngineStopped); }));
  const auto n = ev.count();
  std::this_thread::sleep_for(200ms);
  CHECK(ev.count() == n); // no events after EngineStopped
}

TEST(api_prepare_next_skip_and_crossfade) {
  Config cfg = testConfig();
  cfg.crossfadeEnabled = true;
  cfg.crossfadeSeconds = 1.0;
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  CHECK(e->load(track("a", makeWav("xf_a", 2.0), 2.0)) ==
        Result::InProgress);
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  CHECK(e->prepareNext(track("b", makeWav("xf_b", 2.0, 660), 2.0)) ==
        Result::InProgress);
  // Crossfade starts at 1s, completes, b becomes current.
  CHECK(waitFor([&] { return ev.has(EventType::CrossfadeStarted); }, 6000));
  CHECK(waitFor([&] { return e->currentTrackId() == "b"; }, 6000));
  CHECK(ev.has(EventType::CrossfadeCompleted));
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_skip_during_crossfade) {
  Config cfg = testConfig();
  cfg.crossfadeEnabled = true;
  cfg.crossfadeSeconds = 3.0;
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  e->load(track("a", makeWav("sk_a", 4.0), 4.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  e->prepareNext(track("b", makeWav("sk_b", 2.0, 660), 2.0));
  CHECK(waitFor([&] { return e->state() == State::Crossfading; }, 6000));
  CHECK(e->skipToNext() == Result::Success);
  CHECK(waitFor([&] { return e->currentTrackId() == "b"; }, 4000));
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_concurrent_replace_pause_shutdown) {
  auto e = createAudioEngine(testConfig());
  Events ev; ev.attach(*e);
  const auto p1 = makeWav("cc1", 3.0);
  const auto p2 = makeWav("cc2", 3.0, 550);
  e->load(track("a", p1, 3.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  std::atomic<int> accepted{0};
  std::thread t1([&] {
    if (e->load(track("b", p2, 3.0)) == Result::InProgress) ++accepted;
  });
  std::thread t2([&] {
    if (e->load(track("c", p1, 3.0)) == Result::InProgress) ++accepted;
  });
  std::thread t3([&] { e->pause(); });
  std::thread t4([&] { e->prepareNext(track("d", p2, 3.0)); });
  t1.join(); t2.join(); t3.join(); t4.join();
  CHECK(accepted.load() == 2);
  // Exactly one current track wins; state stays coherent.
  CHECK(waitFor([&] {
    const auto id = e->currentTrackId();
    return id == "b" || id == "c";
  }));
  std::thread t5([&] { e->shutdown(); });
  std::thread t6([&] { e->load(track("z", p1, 3.0)); });
  t5.join(); t6.join();
  CHECK(e->state() == State::Stopped);
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_shutdown_during_preparation_and_timeout) {
  Config cfg = testConfig();
  cfg.prebufferTimeoutMs = 300;
  cfg.ffmpegPath = "/nonexistent/ffmpeg-xyz";
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  e->load(track("a", makeWav("to", 1.0), 1.0));
  CHECK(waitFor([&] { return ev.has(EventType::Error, "a"); }, 6000));
  CHECK(e->state() == State::Error);
  CHECK(e->shutdown() == Result::Success);
  CHECK(e->state() == State::Stopped);
}

TEST(api_prepare_next_repeated_latest_wins) {
  auto e = createAudioEngine(testConfig());
  Events ev; ev.attach(*e);
  e->load(track("a", makeWav("rp_a", 3.0), 3.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  e->prepareNext(track("old", makeWav("rp_old", 2.0, 500), 2.0));
  e->prepareNext(track("new", makeWav("rp_new", 2.0, 700), 2.0));
  std::this_thread::sleep_for(800ms);
  CHECK(e->skipToNext() == Result::Success);
  CHECK(waitFor([&] { return e->currentTrackId() == "new"; }, 4000));
  CHECK(!ev.has(EventType::TrackStarted, "old")); // no stale start
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_cancel_prepare_next) {
  Config cfg = testConfig();
  cfg.crossfadeEnabled = true;
  cfg.crossfadeSeconds = 1.0;
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  // Idempotent with nothing prepared.
  CHECK(e->cancelPrepareNext() == Result::Success);
  e->load(track("a", makeWav("cx_a", 6.0), 6.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  e->prepareNext(track("b", makeWav("cx_b", 3.0, 660), 3.0));
  CHECK(waitFor([&] { return e->transitionDiagnostics().hasPlan; }, 6000));
  CHECK(e->transitionDiagnostics().validPlan);
  CHECK(e->cancelPrepareNext() == Result::Success);
  // Prepared deck + plan are gone; current track untouched.
  CHECK(waitFor([&] { return !e->transitionDiagnostics().hasPlan; }, 6000));
  CHECK(!e->transitionDiagnostics().validPlan);
  CHECK(e->currentTrackId() == "a");
  CHECK(e->skipToNext() == Result::InvalidState);
  CHECK(e->cancelPrepareNext() == Result::Success); // idempotent
  // A fresh prepareNext after cancel works and can be skipped to.
  e->prepareNext(track("c", makeWav("cx_c", 3.0, 700), 3.0));
  CHECK(waitFor([&] { return e->transitionDiagnostics().hasPlan; }, 6000));
  CHECK(e->skipToNext() == Result::Success);
  CHECK(waitFor([&] { return e->currentTrackId() == "c"; }, 4000));
  CHECK(e->shutdown() == Result::Success);
  CHECK(e->cancelPrepareNext() == Result::Failure); // after shutdown
}

TEST(api_cancel_prepare_next_during_crossfade_invalid) {
  Config cfg = testConfig();
  cfg.crossfadeEnabled = true;
  cfg.crossfadeSeconds = 3.0;
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  e->load(track("a", makeWav("cxf_a", 4.0), 4.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  e->prepareNext(track("b", makeWav("cxf_b", 3.0, 660), 3.0));
  CHECK(waitFor([&] { return e->state() == State::Crossfading; }, 6000));
  // Too late: the sounding fade completes instead.
  CHECK(e->cancelPrepareNext() == Result::InvalidState);
  CHECK(waitFor([&] { return e->currentTrackId() == "b"; }, 6000));
  CHECK(ev.has(EventType::CrossfadeCompleted));
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_unknown_duration_plan_invalid_but_emitted) {
  Config cfg = testConfig();
  cfg.transitionMode = TransitionMode::Crossfade;
  cfg.crossfadeSeconds = 1.0;
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  // Current duration unknown (0): EOF switch only, so the plan
  // is reported with validPlan=false, not as a timed fade.
  e->load(track("a", makeWav("ud_a", 6.0), 0.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  e->prepareNext(track("b", makeWav("ud_b", 3.0, 660), 3.0));
  CHECK(waitFor([&] { return ev.has(EventType::TransitionPlanned); }, 6000));
  CHECK(waitFor([&] { return e->transitionDiagnostics().hasPlan; }, 6000));
  const auto diag = e->transitionDiagnostics();
  CHECK(!diag.validPlan);
  CHECK(diag.fallbackReason == TransitionFallback::DurationUnknown);
  // The emitted event carries the same invalid plan.
  bool eventPlanInvalid = false;
  {
    std::lock_guard<std::mutex> lock(ev.m);
    for (const auto& event : ev.all)
      if (event.type == EventType::TransitionPlanned &&
          event.transition.hasPlan && !event.transition.validPlan)
        eventPlanInvalid = true;
  }
  CHECK(eventPlanInvalid);
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_callback_register_remove_and_self_shutdown) {
  auto e = createAudioEngine(testConfig());
  std::atomic<int> calls{0};
  e->setEventCallback([&](const Event&) { ++calls; });
  e->load(track("a", makeWav("cb", 2.0), 2.0));
  e->play();
  CHECK(waitFor([&] { return calls.load() > 0; }));
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  e->pause();
  CHECK(waitFor([&] { return e->state() == State::Paused; }));
  e->setEventCallback(nullptr); // removal: no deadlock, no more calls
  const int before = calls.load();
  std::this_thread::sleep_for(300ms);
  CHECK(calls.load() == before);
  // Shutdown from inside the callback must not deadlock.
  std::atomic<bool> selfShutdown{false};
  e->setEventCallback([&](const Event& ev2) {
    if (ev2.type == EventType::PlaybackResumed) {
      e->shutdown();
      selfShutdown.store(true);
    }
  });
  e->resume();
  CHECK(waitFor([&] { return selfShutdown.load(); }, 6000));
  CHECK(waitFor([&] { return e->state() == State::Stopped; }, 6000));
}

TEST(api_decode_error_during_playback) {
  auto e = createAudioEngine(testConfig());
  Events ev; ev.attach(*e);
  // Not audio at all: FFmpeg fails, preparation reports Error.
  const std::string bad = "/tmp/loma_phase2_bad.bin";
  FILE* f = std::fopen(bad.c_str(), "wb");
  std::fputs("not audio", f);
  std::fclose(f);
  e->load(track("bad", bad, 1.0));
  e->play();
  CHECK(waitFor([&] { return ev.has(EventType::Error, "bad"); }, 6000));
  CHECK(e->shutdown() == Result::Success);
}

TEST(api_track_ended_event) {
  auto e = createAudioEngine(testConfig());
  Events ev; ev.attach(*e);
  e->load(track("short", makeWav("short", 0.6), 0.6));
  e->play();
  CHECK(waitFor([&] { return ev.has(EventType::TrackEnded, "short"); },
                8000));
  CHECK(waitFor([&] { return e->state() == State::Ended; }));
  CHECK(e->shutdown() == Result::Success);
}


TEST(api_audit_tx_adopted_only_on_install) {
  Config cfg = testConfig();
  cfg.crossfadeEnabled = true;
  cfg.crossfadeSeconds = 1.0;
  auto e = createAudioEngine(cfg);
  Events ev; ev.attach(*e);
  e->load(track("a", makeWav("tx_a", 6.0), 6.0));
  e->play();
  CHECK(waitFor([&] { return e->state() == State::Playing; }));
  // Load/swap/planning_skipped carry an explicit tx field.
  CHECK(waitFor([&] { return ev.auditHas("tx=none ev=load "); }));
  CHECK(ev.auditHas("tx=none ev=swap_current "));
  CHECK(ev.auditHas("tx=none ev=planning_skipped "));
  Track b = track("b", makeWav("tx_b", 3.0, 660), 3.0);
  b.auditId = "tx-1";
  b.auditReason = "test";
  CHECK(e->prepareNext(b) == Result::InProgress);
  CHECK(waitFor([&] {
    return ev.auditHas("tx=tx-1 ev=next_installed ");
  }, 6000));
  CHECK(waitFor([&] { return ev.auditHas("tx=tx-1 ev=planning "); },
                6000));
  // A second preparation that is rejected must not steal
  // the installed pair's id: set-mode/cancel lines keep
  // tx-1. (Adoption happens only in the install paths;
  // a failed/dropped preparation likewise never adopts.)
  Track c = track("c", makeWav("tx_c", 3.0, 700), -1.0);
  c.auditId = "tx-2";
  CHECK(e->prepareNext(c) == Result::Failure);
  CHECK(e->setTransitionMode(TransitionMode::Crossfade, 1.0) ==
        Result::Success);
  CHECK(waitFor([&] {
    return ev.auditHas("tx=tx-2 ev=prepare_next_rejected ");
  }, 6000));
  CHECK(ev.auditHas("tx=tx-1 ev=set_transition_mode "));
  CHECK(!ev.auditHas("tx=tx-2 ev=set_transition_mode "));
  CHECK(e->transitionDiagnostics().hasPlan); // b still installed
  CHECK(e->cancelPrepareNext() == Result::Success);
  CHECK(waitFor([&] {
    return ev.auditHas("tx=tx-1 ev=cancel_applied ");
  }, 6000));
  CHECK(ev.auditHas("tx=tx-1 ev=planning_skipped "));
  CHECK(!ev.auditHas("tx=tx-2 ev=cancel_applied "));
  // Caller-supplied tx labels set-mode lines without being
  // adopted; auditMs clamps a huge fade instead of UB.
  CHECK(e->setTransitionMode(TransitionMode::Crossfade, 1e300,
                             "tx-9") == Result::Success);
  CHECK(waitFor([&] {
    return ev.auditHas(
        "tx=tx-9 ev=set_transition_mode mode=crossfade "
        "pairTx=none fadeMs=86400000");
  }, 6000));
  CHECK(e->setTransitionMode(TransitionMode::Off, 0.0) ==
        Result::Success);
  CHECK(waitFor([&] {
    return ev.auditHas("tx=none ev=set_transition_mode mode=off");
  }, 6000));
  CHECK(e->shutdown() == Result::Success);
}

// Callback purity: Mixer::render is noexcept, allocation-free by
// construction (pre-allocated scratch, atomics only). Verify with a
// global allocation counter armed only around render().
namespace {
std::atomic<bool> countAllocs{false};
std::atomic<std::uint64_t> allocCount{0};
} // namespace

TEST(mixer_render_no_allocation) {
  test::FakeSource a(48000 * 2, 0.5f), b(48000 * 2, 0.5f);
  a.setEof(true); b.setEof(true);
  auto plan = loma::planCrossfade(2.0, 1.0, loma::kSampleRate);
  CHECK(plan.has_value());
  loma::Mixer mixer(a, b, *plan, 0);
  std::vector<float> out(4096 * loma::kChannels);
  countAllocs.store(true);
  const auto before = allocCount.load();
  for (int i = 0; i < 20; ++i) mixer.render(out.data(), 4096);
  countAllocs.store(false);
  CHECK(allocCount.load() == before);
  CHECK(mixer.crossfadeStartedCount() >= 1);
}

// Global operator new override for the allocation test above.
void* operator new(std::size_t n) {
  if (countAllocs.load(std::memory_order_relaxed))
    allocCount.fetch_add(1, std::memory_order_relaxed);
  void* p = std::malloc(n ? n : 1);
  if (!p) throw std::bad_alloc();
  return p;
}
void operator delete(void* p) noexcept { std::free(p); }
void operator delete(void* p, std::size_t) noexcept { std::free(p); }
