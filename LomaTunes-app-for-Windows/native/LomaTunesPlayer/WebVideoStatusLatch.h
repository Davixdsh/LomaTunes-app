#pragma once
// Pure loaded/first-frame latch for the WebView2 videoclip (no
// WinRT types, so the Node test suite can compile and exercise it
// directly, like HttpRangeProbe.h).
//
// Davi 0.4.29Testing: the clip never played. The page reported
// loaded as the instantaneous readyState >= 3, and the native
// side overwrote its state with every status. The application
// seek that follows the load gate drops readyState to 2 while
// Chromium fetches the seek position, so the very next status
// said loaded:false again -- JS read that as a rejected clip,
// ran the 720p ladder and fell back to audio, every time.
// Loaded is a property of the load generation, not of the
// instant: once canplay (or the seek-settled paused current-data
// settle) proved the media open, a later buffering dip is
// buffering, never un-loaded. The same holds for the first
// frame: a frame was presented at the flip position, and a
// later status cannot un-present it. Only the existing resets
// clear the latch -- a new Load, an Attach requeue onto a fresh
// page, an error, or unload -- because those replace the state
// wholesale; this function only ever ORs within a generation.
namespace lomatunes::web_video {

struct LoadedLatch {
  bool loaded = false;
  bool firstFrameReady = false;
};

inline LoadedLatch LatchLoaded(LoadedLatch current,
                               bool reportedLoaded,
                               bool reportedFirstFrameReady) {
  return {current.loaded || reportedLoaded,
          current.firstFrameReady || reportedFirstFrameReady};
}

// Local-remux serve logging policy: one line for the first slice
// of a generation proves bytes flowed; logging every 4 MiB slice
// flooded the bounded log ring and evicted the stage evidence
// that separates transport from decode. Failures always log.
inline bool ShouldLogLocalSlice(bool firstSliceForGeneration,
                                int status) {
  return firstSliceForGeneration || status == 404 ||
         status == 416 || status == 502;
}

// Remote-proxy logging policy, the same discipline: the proxy
// serves the clip in 4 MiB slices exactly like the local path,
// and a line per slice evicted the ring just as fast on the
// remote (1080p flip) path. First successful slice of the
// generation + every failure. A HEAD carries no bytes, so a
// successful HEAD neither logs nor consumes the first-slice
// line (the caller only marks firstSlice on a non-HEAD
// 200/206); a failed HEAD is a failure and logs.
inline bool ShouldLogProxySlice(bool firstSliceForGeneration,
                                int status, bool head) {
  if (status >= 400) return true;
  if (head) return false;
  return firstSliceForGeneration &&
         (status == 200 || status == 206);
}

}  // namespace lomatunes::web_video
