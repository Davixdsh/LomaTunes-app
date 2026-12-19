/** A resolved URL is not a loaded player; settle only from native callbacks. */
// Budget above the native worst case (adaptive creation 15s +
// MediaOpened wait 30s): the old 20s gate always fired first on a
// slow HLS open, the retry unloaded the engine, and the real
// native verdict (MediaFailed/adaptive status) was destroyed.
export function createVideoLoadGate(timeoutMs = 50000) {
  let settle, fail, finished = false;
  const promise = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  const timer = setTimeout(() => reject(Object.assign(new Error('O player não confirmou o carregamento do vídeo no tempo limite.'), { code: 'PLAYER_LOAD_TIMEOUT', stage: 'video-load-gate' })), timeoutMs);
  function resolve(status) { if (!finished) { finished = true; clearTimeout(timer); settle(status); } }
  function reject(error) { if (!finished) { finished = true; clearTimeout(timer); fail(error); } }
  return { promise, resolve, reject };
}
