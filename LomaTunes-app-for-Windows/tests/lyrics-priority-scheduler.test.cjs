const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const A = 'LomaTunes-app-for-Android/';

function loadScheduler() {
  const src = read(A + 'src/utils/priorityScheduler.js')
    .replace(/^export /gm, '');
  const sandbox = {};
  vm.runInNewContext(src + '\nthis.api = {createPriorityScheduler, PRIORITY};', sandbox);
  return sandbox.api;
}

// Fake clock + timers: advance(ms) fires due timers in order and
// flushes microtasks so job completions dispatch the next job.
function harness(options = {}) {
  const {createPriorityScheduler, PRIORITY} = loadScheduler();
  let now = 0;
  let timerSeq = 0;
  const timers = new Map();
  const events = [];
  const scheduler = createPriorityScheduler({
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++timerSeq;
      timers.set(id, {fn, at: now + ms});
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    onEvent: (event) => events.push({at: now, ...event}),
    ...options,
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      // Let job promise continuations run and schedule timers.
      await flush();
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
    }
    now = target;
    await flush();
  }
  return {scheduler, PRIORITY, advance, events, now: () => now};
}

test('same-tick submissions run by priority, one at a time, with rest', async () => {
  const h = harness();
  const starts = [];
  const mk = (label, priority) => h.scheduler.schedule({
    label, priority,
    run: () => { starts.push([label, h.now()]); return Promise.resolve(label); },
  });
  // Submitted in effect-declaration order (counterpart first),
  // as at track start; priority must decide.
  const all = Promise.all([
    mk('counterpart-0', h.PRIORITY.HIGH + 8),
    mk('cache-maintenance', h.PRIORITY.BACKGROUND),
    mk('prefetch-audio-1', h.PRIORITY.HIGH),
    mk('next-lyrics-1', h.PRIORITY.HIGH + 5),
    mk('prefetch-video-1', h.PRIORITY.LOW + 7),
    mk('romanization', h.PRIORITY.HIGH + 2),
  ]);
  await h.advance(32);
  // First job after the 32ms coalesce, not a fixed quiet window.
  assert.deepEqual(starts, [['prefetch-audio-1', 32]]);
  await h.advance(10000);
  await all;
  assert.deepEqual(starts.map(([label]) => label), [
    'prefetch-audio-1', 'romanization', 'next-lyrics-1',
    'counterpart-0', 'prefetch-video-1', 'cache-maintenance',
  ]);
  const times = starts.map(([, at]) => at);
  // Gradual release: starts are spaced, never a same-tick burst.
  for (let i = 1; i < times.length; i += 1) {
    assert.ok(times[i] > times[i - 1], `start ${i} spaced`);
  }
  // Every follower pays the rest (breathing room is the point);
  // only an exact HIGH/CRITICAL follower would skip it.
  assert.ok(times[1] - times[0] >= 400);
  assert.ok(times[4] - times[3] >= 400);
  assert.ok(times[5] - times[4] >= 400);
});

test('a running job is never preempted; waiting jobs age', async () => {
  const h = harness();
  const starts = [];
  let releaseFirst;
  const first = h.scheduler.schedule({
    label: 'long-extraction', priority: h.PRIORITY.LOW,
    run: () => {
      starts.push('long-extraction');
      return new Promise((resolve) => { releaseFirst = resolve; });
    },
  });
  await h.advance(32);
  const cache = h.scheduler.schedule({
    label: 'cache', priority: h.PRIORITY.BACKGROUND,
    run: () => { starts.push('cache'); return Promise.resolve(); },
  });
  await h.advance(60000);
  const urgent = h.scheduler.schedule({
    label: 'romanization', priority: h.PRIORITY.HIGH + 2,
    run: () => { starts.push('romanization'); return Promise.resolve(); },
  });
  releaseFirst();
  await h.advance(10000);
  await Promise.all([first, cache, urgent]);
  // Cache waited 60s: aging (boost 30 by then) puts it ahead of a
  // fresh high-priority job, so low work cannot starve.
  assert.deepEqual(starts, ['long-extraction', 'cache', 'romanization']);
});

test('dedupe shares work; stale pending work never runs nor swallows fresh work', async () => {
  const h = harness();
  let runs = 0;
  const mk = (stale) => h.scheduler.schedule({
    label: 'next-lyrics-1', priority: 15, key: 'next-lyrics:x', dedupe: true,
    isStale: () => stale, staleValue: 'stale',
    run: () => { runs += 1; return Promise.resolve('done'); },
  });
  const a = mk(true);
  const b = mk(false);
  assert.notEqual(a, b);
  await h.advance(1000);
  assert.equal(await a, 'stale');
  assert.equal(await b, 'done');
  assert.equal(runs, 1);

  const c = h.scheduler.schedule({
    label: 'cache', priority: 40, key: 'cache', dedupe: true,
    run: () => { runs += 1; return Promise.resolve('cached'); },
  });
  const d = h.scheduler.schedule({
    label: 'cache', priority: 40, key: 'cache', dedupe: true,
    run: () => { runs += 100; return Promise.resolve('other'); },
  });
  assert.equal(c, d);
  await h.advance(1000);
  assert.equal(await c, 'cached');
  assert.equal(runs, 2);
  assert.equal(h.scheduler.snapshot().deduped, 1);
});

test('job failure rejects its promise and the queue keeps moving', async () => {
  const h = harness();
  const starts = [];
  const bad = h.scheduler.schedule({
    label: 'bad', priority: 10,
    run: () => { starts.push('bad'); return Promise.reject(new Error('boom')); },
  });
  const good = h.scheduler.schedule({
    label: 'good', priority: 20,
    run: () => { starts.push('good'); return Promise.resolve('ok'); },
  });
  const badAssertion = assert.rejects(bad, /boom/);
  await h.advance(5000);
  await badAssertion;
  assert.equal(await good, 'ok');
  assert.deepEqual(starts, ['bad', 'good']);
  const finishes = h.events.filter((e) => e.type === 'finish');
  assert.equal(finishes.length, 2);
  assert.ok(finishes.every((e) => Number.isFinite(e.waitMs)
    && Number.isFinite(e.runMs)));
});

test('prefetch window, counterpart, extension and cache use the scheduler', () => {
  const prefetch = read(A + 'src/services/prefetchService.js');
  assert.match(prefetch, /scheduleBackgroundWork/);
  assert.doesNotMatch(prefetch, /TASK_GAP_MS/);
  // Next lyrics queued with the window, not fired in parallel.
  assert.match(prefetch, /label: `next-lyrics-\$\{task\.offset\}`/);
  assert.doesNotMatch(prefetch, /firstAudio\) prefetchLyricsForTrack/);
  // Audio before lyrics before clip, by priority numbers.
  assert.match(prefetch, /PRIORITY\.LOW \+ 6 \+ task\.offset/);

  const queue = read(A + 'src/screens/player/usePlayerQueue.js');
  assert.match(queue, /label: `counterpart-\$\{targetOffset\}`/);
  assert.match(queue, /label: 'cache-maintenance'/);
  assert.match(queue, /label: 'queue-extend'/);
  // Forced extension (end of queue) stays immediate.
  assert.match(queue, /options\.force === true\) return runMaybeExtendQueue/);

  const romanization = read(A + 'src/services/lyricsRomanization.js');
  assert.match(romanization, /label: 'romanization'/);
  // Whole-song call preserved (language detection semantics).
  assert.match(romanization, /romanizeLyrics\(lines, language\)/);
});

test('no fixed quiet window anywhere in the lyrics path', () => {
  for (const rel of [
    'src/services/prefetchService.js',
    'src/screens/player/usePlayerQueue.js',
    'src/services/lyricsRomanization.js',
    'src/utils/priorityScheduler.js',
  ]) {
    const src = read(A + rel);
    assert.doesNotMatch(src, /trackStartDeferMs|QUIET_WINDOW|quietWindow/, rel);
  }
});

test('lyrics rows do not animate opacity on mount; frame gaps are diagnosed', () => {
  const lines = read(A + 'src/components/LyricsLines.js');
  assert.match(lines, /shownTargetRef\.current === target\) return undefined/);
  const karaoke = read(A + 'src/components/LyricsKaraoke.js');
  assert.match(karaoke, /Karaokê: intervalos de quadro/);
  assert.match(karaoke, /over50/);
  // Karaoke sync drivers untouched: 0.5px threshold, smooth clock.
  assert.match(karaoke, /> 0\.5\)/);
  assert.match(karaoke, /smoothDisplayPosition/);
  const view = read(A + 'src/components/LyricsView.js');
  assert.match(view, /Letra montada/);
  // Scroll/D-pad surface untouched.
  assert.match(view, /scrollPage/);
  assert.match(view, /paddingTop: viewportHeight \* 0\.36/);
});
