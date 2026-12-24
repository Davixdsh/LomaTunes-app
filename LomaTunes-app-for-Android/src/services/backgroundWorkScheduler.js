/**
 * Shared gradual scheduler for heavy background work competing
 * with the first lyrics lines at track start: next-track audio/
 * clip extraction, next-track lyrics, counterpart metadata, queue
 * extension, cache maintenance and current-lyrics romanization.
 *
 * One job at a time, priority order, short rest between jobs —
 * never a fixed quiet window that releases everything in a burst
 * (the reverted 0.1.22Testing approach). Playback itself, the
 * current track's lyrics fetch and user-initiated queue rebuilds
 * are NOT scheduled here: they are essential and immediate.
 *
 * Every finished job is logged once with its wait/run times so a
 * stutter report can be matched against what actually ran during
 * the first lines.
 */

import { createPriorityScheduler, PRIORITY } from '../utils/priorityScheduler';
import { logEvent, monotonicNowMs } from './diagnosticsService';

export { PRIORITY };

export const backgroundWork = createPriorityScheduler({
  now: monotonicNowMs,
  onEvent: (event) => {
    if (event.type !== 'finish' && event.type !== 'stale-skip') return;
    logEvent('PREFETCH', `Trabalho de fundo: ${event.label}`, {
      detail: {
        scheduler: true,
        outcome: event.type,
        priority: event.priority,
        waitMs: event.waitMs,
        runMs: event.runMs ?? 0,
      },
    });
  },
});

export function scheduleBackgroundWork(job) {
  return backgroundWork.schedule(job);
}
