/** A resolved URL is not a loaded player; settle only from native callbacks. */
export function createVideoLoadGate(timeoutMs = 20000) {
  let settle, fail, finished = false;
  const promise = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  const timer = setTimeout(() => reject(Object.assign(new Error('O player não confirmou o carregamento do vídeo no tempo limite.'), { code: 'PLAYER_LOAD_TIMEOUT' })), timeoutMs);
  function resolve(status) { if (!finished) { finished = true; clearTimeout(timer); settle(status); } }
  function reject(error) { if (!finished) { finished = true; clearTimeout(timer); fail(error); } }
  return { promise, resolve, reject };
}
