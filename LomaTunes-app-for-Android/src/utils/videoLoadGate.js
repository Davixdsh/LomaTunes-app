/**
 * Staged videoclip load gate: isLoaded is NOT firstFrameReady.
 *
 * A resolved URL / loaded player can still present no frame
 * (grey surface with the clip's audio). The gate therefore
 * settles in stages, each with its own watchdog:
 *   1. loaded   -- the player opened the source;
 *   2. first frame -- a frame was actually presented
 *      (firstFrameReady status or onReadyForDisplay);
 *   3. surface visible (Windows, requireSurfaceVisible) --
 *      the native surface acked at a real size in the tree.
 *      A first frame without it is a clip playing under grey
 *      (Davi 0.4.111: firstFrame + ack 1366x768, no image --
 *      and earlier flips stopped the audio on firstFrame
 *      alone while the surface never acked).
 * Only then may the caller stop the audio and declare the flip
 * a success. A stage that never arrives rejects with a
 * stage-specific code so recovery (720p alternate, then audio)
 * runs instead of an opaque overlay forever.
 *
 * Paused flips (requireFirstFrame=false) settle on loaded: a
 * paused clip may legitimately present its first frame only on
 * play, and the bounded overlay covers it until then.
 *
 * Generation-safe: every note carries the load generation and
 * stale notes from a previous clip are ignored.
 */
// Budget above the native worst case (adaptive creation 15s +
// MediaOpened wait 30s): the old 20s gate always fired first on a
// slow HLS open, the retry unloaded the engine, and the real
// native verdict (MediaFailed/adaptive status) was destroyed.
export const VIDEO_LOAD_TIMEOUT_MS = 50000;
export const VIDEO_FIRST_FRAME_TIMEOUT_MS = 20000;
export const VIDEO_SURFACE_TIMEOUT_MS = 8000;

export function createVideoLoadGate(options = {}) {
  const {
    timeoutMs = VIDEO_LOAD_TIMEOUT_MS,
    firstFrameTimeoutMs = VIDEO_FIRST_FRAME_TIMEOUT_MS,
    requireFirstFrame = true,
    requireSurfaceVisible = false,
    surfaceTimeoutMs = VIDEO_SURFACE_TIMEOUT_MS,
    generation = null,
  } = typeof options === 'number' ? { timeoutMs: options } : options;
  let settle;
  let fail;
  let finished = false;
  let loadedStatus = null;
  let firstFrameStatus = null;
  let surfaceStatus = null;
  let surfaceWatchdogArmed = false;
  let stage = 'loaded';
  const promise = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let timer = null;
  const armWatchdog = (ms, code, message) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      reject(Object.assign(new Error(message), {
        code, stage: `video-load-gate:${stage}`,
      }));
    }, ms);
  };
  function finish(fn, value) {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    fn(value);
  }
  function resolve(status) { finish(settle, status); }
  function reject(error) { finish(fail, error); }
  const generationMatches = (noteGeneration) => generation == null
    || noteGeneration == null || noteGeneration === generation;
  const maybeResolve = () => {
    if (finished || !loadedStatus) return;
    if (requireFirstFrame && !firstFrameStatus) return;
    if (requireSurfaceVisible && !surfaceStatus) {
      // Arm the surface watchdog once, when every earlier
      // stage is done: repeated status notes must not push
      // the deadline out forever over a grey surface.
      if (!surfaceWatchdogArmed) {
        surfaceWatchdogArmed = true;
        stage = 'surface-visible';
        armWatchdog(surfaceTimeoutMs, 'PLAYER_SURFACE_TIMEOUT',
          'O videoclipe carregou, mas a superfície de vídeo não foi confirmada na tela.');
      }
      return;
    }
    resolve({
      ...loadedStatus,
      ...(firstFrameStatus || {}),
      ...(surfaceStatus || {}),
      isLoaded: true,
      firstFrameReady: Boolean(firstFrameStatus)
        || loadedStatus.firstFrameReady === true,
      surfaceVisible: Boolean(surfaceStatus)
        || loadedStatus.surfaceVisible === true
        || firstFrameStatus?.surfaceVisible === true,
    });
  };
  const noteSurface = (status) => {
    if (status?.surfaceVisible === true) {
      surfaceStatus = status;
    } else if (status?.surfaceVisible === false && surfaceStatus) {
      // Layout invalidated the ack before the gate settled:
      // the earlier ack no longer proves this size paints.
      surfaceStatus = null;
    }
  };
  armWatchdog(timeoutMs, 'PLAYER_LOAD_TIMEOUT',
    'O player não confirmou o carregamento do vídeo no tempo limite.');
  return {
    promise,
    resolve,
    reject,
    generation,
    get stage() { return stage; },
    get finished() { return finished; },
    /** Player opened the source (isLoaded sample / onLoad). */
    noteLoaded(status, noteGeneration) {
      if (finished || !generationMatches(noteGeneration)) return false;
      // isLoaded+error is a failure, not a success sample --
      // unless playback is actually sounding, when the error
      // field is stale and playback is the truth (same rule as
      // classifyPlaybackStatus). Rejecting here starts the
      // recovery ladder instead of stopping the audio for a
      // clip the player already refused.
      if ((status?.error || status?.errorCode)
          && status?.isPlaying !== true) {
        reject(Object.assign(
          new Error(String(status.error || status.errorCode)),
          { code: status.errorCode || status.code
              || 'PLAYER_LOAD_ERROR',
            diagnostic: status.diagnostic || null,
            httpStatus: status.httpStatus || 0,
            nativeLog: status.nativeLog || '' }));
        return false;
      }
      const firstLoadedNote = !loadedStatus;
      loadedStatus = status || { isLoaded: true };
      if (loadedStatus.firstFrameReady) {
        firstFrameStatus = loadedStatus;
      }
      noteSurface(loadedStatus);
      if (requireFirstFrame && !firstFrameStatus && firstLoadedNote) {
        // Arm the first-frame watchdog ONCE, on the
        // loaded -> first-frame transition. Status samples
        // arrive every ~50ms; re-arming on every repeated
        // noteLoaded pushed the deadline out forever and a
        // frameless clip never timed out.
        stage = 'first-frame';
        armWatchdog(firstFrameTimeoutMs, 'PLAYER_FIRST_FRAME_TIMEOUT',
          'O videoclipe carregou, mas nenhum frame foi apresentado.');
      }
      maybeResolve();
      return true;
    },
    /** A frame was presented (status flag or onReadyForDisplay). */
    noteFirstFrame(status, noteGeneration) {
      if (finished || !generationMatches(noteGeneration)) return false;
      if ((status?.error || status?.errorCode)
          && status?.isPlaying !== true) {
        reject(Object.assign(
          new Error(String(status.error || status.errorCode)),
          { code: status.errorCode || status.code
              || 'PLAYER_LOAD_ERROR',
            diagnostic: status.diagnostic || null,
            httpStatus: status.httpStatus || 0,
            nativeLog: status.nativeLog || '' }));
        return false;
      }
      firstFrameStatus = status || { firstFrameReady: true };
      if (!loadedStatus && firstFrameStatus.isLoaded) {
        loadedStatus = firstFrameStatus;
      }
      noteSurface(firstFrameStatus);
      maybeResolve();
      return true;
    },
    /** Native surface acked visible at a real size (Windows). */
    noteSurfaceVisible(status, noteGeneration) {
      if (finished || !generationMatches(noteGeneration)) return false;
      if ((status?.error || status?.errorCode)
          && status?.isPlaying !== true) return false;
      noteSurface(status === true ? { surfaceVisible: true }
        : status === false ? { surfaceVisible: false }
        : status || { surfaceVisible: true });
      if (!loadedStatus && status?.isLoaded) loadedStatus = status;
      if (!firstFrameStatus && status?.firstFrameReady) {
        firstFrameStatus = status;
      }
      maybeResolve();
      return true;
    },
  };
}
