/**
 * Gradual priority scheduler for heavy background work (Davi,
 * first lyrics lines stuttering at track start).
 *
 * The reverted quiet window deferred EVERYTHING for a fixed time
 * and then released it in one burst, which made the stutter last
 * longer. This scheduler instead admits work immediately but runs
 * ONE heavy job at a time, in priority order, with a short rest
 * between jobs so the karaoke fill always gets breathing room:
 *
 *   current lyrics romanization / next audio  (highest)
 *   next lyrics, current counterpart metadata
 *   further audios/lyrics, clip prefetch
 *   queue extension, cache maintenance        (lowest)
 *
 * Nothing waits for a fixed window: the first job starts after a
 * 32 ms coalesce (so same-tick submissions from different effects
 * are ordered by priority, not by effect declaration order), and
 * each following job starts as soon as the previous one finished
 * plus the rest. Waiting jobs age, so low-priority work cannot
 * starve behind a stream of higher-priority submissions.
 *
 * Pure and injectable (clock/timers) so tests can drive it with
 * fake time; the shared instance lives in
 * services/backgroundWorkScheduler.js.
 */

export const PRIORITY = Object.freeze({
  CRITICAL: 0,
  HIGH: 10,
  NORMAL: 20,
  LOW: 30,
  BACKGROUND: 40,
});

const DEFAULT_COALESCE_MS = 32;
const DEFAULT_REST_MS = 400;
const AGING_STEP_MS = 10000;
const AGING_MAX_BOOST = 35;

export function createPriorityScheduler(options = {}) {
  const now = options.now || (() => Date.now());
  const setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer || ((id) => clearTimeout(id));
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const restMs = options.restMs ?? DEFAULT_REST_MS;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  const pending = [];
  const byKey = new Map();
  let running = null;
  let dispatchTimer = null;
  let sequence = 0;
  const stats = { submitted: 0, started: 0, finished: 0, skippedStale: 0, deduped: 0 };

  function effectivePriority(job, atMs) {
    const waited = Math.max(0, atMs - job.submittedAt);
    const boost = Math.min(AGING_MAX_BOOST, Math.floor(waited / AGING_STEP_MS) * 5);
    return job.priority - boost;
  }

  function emit(type, job, extra = {}) {
    if (!onEvent) return;
    try {
      onEvent({
        type,
        label: job.label,
        priority: job.priority,
        waitMs: Math.max(0, Math.round((job.startedAt ?? now()) - job.submittedAt)),
        ...extra,
      });
    } catch (_) {
      // Diagnostics must never break scheduling.
    }
  }

  function scheduleDispatch(delayMs) {
    if (dispatchTimer !== null || running || !pending.length) return;
    dispatchTimer = setTimer(() => {
      dispatchTimer = null;
      dispatch();
    }, Math.max(0, delayMs));
  }

  function dispatch() {
    if (running || !pending.length) return;
    const atMs = now();
    pending.sort((a, b) => {
      const byPriority = effectivePriority(a, atMs) - effectivePriority(b, atMs);
      return byPriority !== 0 ? byPriority : a.sequence - b.sequence;
    });
    const job = pending.shift();
    if (job.isStale && job.isStale()) {
      stats.skippedStale += 1;
      if (job.key && byKey.get(job.key) === job) byKey.delete(job.key);
      emit('stale-skip', job);
      job.resolve(job.staleValue);
      // A skipped job did no work: no rest before the next one.
      scheduleDispatch(0);
      return;
    }
    running = job;
    job.state = 'running';
    job.startedAt = atMs;
    stats.started += 1;
    emit('start', job);
    let result;
    try {
      result = job.run();
    } catch (error) {
      result = Promise.reject(error);
    }
    Promise.resolve(result).then(
      (value) => finish(job, () => job.resolve(value)),
      (error) => finish(job, () => job.reject(error)),
    );
  }

  function finish(job, settle) {
    const endedAt = now();
    job.state = 'finished';
    stats.finished += 1;
    emit('finish', job, { runMs: Math.max(0, Math.round(endedAt - job.startedAt)) });
    if (job.key && byKey.get(job.key) === job) byKey.delete(job.key);
    running = null;
    settle();
    if (!pending.length) return;
    // Breathing room between heavy jobs; critical/high work that
    // is already waiting (e.g. romanization of the visible lyrics)
    // does not pay the rest.
    const nextPriority = Math.min(
      ...pending.map((item) => effectivePriority(item, endedAt)));
    scheduleDispatch(nextPriority <= PRIORITY.HIGH ? 0 : restMs);
  }

  /**
   * Queue one heavy job. Options:
   *  - label: diagnostics name (no track titles/URLs).
   *  - priority: lower runs first (see PRIORITY).
   *  - key + dedupe: identical pending/running work is shared.
   *  - isStale/staleValue: checked at start; stale work never runs.
   */
  function schedule({ label = 'background', priority = PRIORITY.NORMAL,
    key = null, dedupe = false, isStale = null, staleValue = undefined,
    run } = {}) {
    if (typeof run !== 'function') {
      return Promise.reject(new TypeError('priorityScheduler: run is required'));
    }
    if (dedupe && key && byKey.has(key)) {
      const existing = byKey.get(key);
      // A pending job that is already stale (its window was
      // superseded) must not swallow the fresh submission.
      if (existing.state === 'pending' && existing.isStale && existing.isStale()) {
        cancel(key);
      } else {
        stats.deduped += 1;
        return existing.promise;
      }
    }
    stats.submitted += 1;
    let resolveJob;
    let rejectJob;
    const promise = new Promise((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    const job = {
      label,
      priority: Number.isFinite(priority) ? priority : PRIORITY.NORMAL,
      key,
      isStale,
      staleValue,
      run,
      promise,
      resolve: resolveJob,
      reject: rejectJob,
      state: 'pending',
      submittedAt: now(),
      startedAt: null,
      sequence: sequence++,
    };
    if (key) byKey.set(key, job);
    pending.push(job);
    // Coalesce same-tick submissions so priority, not submission
    // order across effects, decides what runs first.
    scheduleDispatch(coalesceMs);
    return promise;
  }

  /** Drop a pending job by key (running jobs are never interrupted). */
  function cancel(key) {
    const index = pending.findIndex((job) => job.key === key);
    if (index < 0) return false;
    const [job] = pending.splice(index, 1);
    if (byKey.get(key) === job) byKey.delete(key);
    emit('cancel', job);
    job.resolve(job.staleValue);
    return true;
  }

  function snapshot() {
    return {
      ...stats,
      pending: pending.length,
      runningLabel: running ? running.label : null,
      pendingLabels: pending.map((job) => job.label),
    };
  }

  return { schedule, cancel, snapshot };
}
