/**
 * #14386: what `gbrain autopilot` is doing, written to stdout (autopilot.log) from a separate OS thread.
 *
 * On a PGLite brain, and with --inline, a cycle runs inside the daemon's own process. Its progress lines go to stderr
 * (autopilot.err), so a long import looked silent in the log `--status` and the install output name. And when the
 * process is stuck in synchronous code (a PGLite checkpoint that spins, #5449), nothing on its event loop can write at
 * all: a laptop burned a full core for a day without a word. The thread has its own event loop and writes to fd 1
 * itself, so it still reports then.
 *
 * Three cases, told apart because the remedy differs:
 *   - items are finishing: one line per `reportMs` with the step, the count and the time;
 *   - the process answers, but the step has reported no finished item for `quietMs`: said once per `quietMs`;
 *   - the process does not answer at all for `quietMs`: said once per `quietMs`, with what it was last doing.
 * Time during which the computer slept counts for none of them.
 */
import { Worker } from 'node:worker_threads';
import { onForwardProgress } from '../core/forward-progress.ts';
import { currentProgress } from '../core/progress.ts';

const REPORT_MS = Number(process.env.GBRAIN_TEST_AUTOPILOT_REPORT_MS) || 60_000;
/** Quiet this many report intervals: five minutes. */
const QUIET_REPORTS = 5;

export interface AutopilotWatch {
  /** A cycle starts: from here the thread reports it until `cycleDone`. */
  cycleStarted(): void;
  cycleDone(): void;
  dispose(): void;
}

export interface AutopilotWatchOpts {
  reportMs?: number;
  quietMs?: number;
  /** Runs on the main thread, at most once per `reportMs`, while a cycle finishes items or reaches new steps. */
  onMoved?: () => void;
}

const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const { reportMs, quietMs, checkMs, pid } = workerData;
let answered = Date.now(), moved = answered, checked = answered, reported = answered, saidFrozen = 0, saidStill = 0;
let cycleAt = 0, seen = null, key = '';
const span = (ms) => { const s = Math.round(ms / 1000); return s < 120 ? s + 's' : s < 7200 ? Math.round(s / 60) + 'm' : (s / 3600).toFixed(1) + 'h'; };
const at = (p) => !p ? 'before its first step' : p.phase + (p.done > 0 ? ' ' + p.done + (p.total > 0 ? '/' + p.total + ' (' + Math.floor(p.done / p.total * 100) + '%)' : '') : '');
const say = (m) => { try { writeSync(1, new Date().toISOString().slice(0, 19) + 'Z [autopilot] ' + m + '\\n'); } catch (e) {} };
parentPort.on('message', (m) => {
  const now = Date.now();
  answered = now;
  saidFrozen = 0;
  if (m.cycleAt !== cycleAt) { cycleAt = m.cycleAt; moved = reported = now; saidStill = 0; key = ''; }
  seen = m.progress;
  const next = seen ? seen.phase + ':' + seen.done : '';
  if (m.ticked || next !== key) { key = next; moved = now; saidStill = 0; }
});
setInterval(() => {
  const now = Date.now(), gap = now - checked;
  checked = now;
  if (gap > Math.max(5 * checkMs, 2000)) { answered += gap; moved += gap; reported += gap; return; }
  const silent = now - answered, still = now - moved;
  if (silent >= quietMs) {
    if (silent < quietMs * (saidFrozen + 1)) return;
    saidFrozen = Math.floor(silent / quietMs); reported = now;
    say('WARNING: this process (pid ' + pid + ') has not answered for ' + span(silent) + '; it was last at ' + at(seen) + '. A step that long is possible but unusual. If this repeats, it is frozen and ignores a normal stop: kill -9 ' + pid + ' ends it, and the next start goes on from the files already finished.');
    return;
  }
  if (!cycleAt) return;
  if (still >= quietMs) {
    if (still < quietMs * (saidStill + 1)) return;
    saidStill = Math.floor(still / quietMs); reported = now;
    say('still at ' + at(seen) + ', ' + span(now - cycleAt) + ' into this run; the step has reported no finished item for ' + span(still) + '.');
    return;
  }
  if (now - reported < reportMs) return;
  reported = now;
  say('working: ' + at(seen) + ', ' + span(now - cycleAt) + ' into this run.');
}, checkMs);
`;

const INERT: AutopilotWatch = { cycleStarted() {}, cycleDone() {}, dispose() {} };

export function startAutopilotWatch(opts: AutopilotWatchOpts = {}): AutopilotWatch {
  const reportMs = opts.reportMs ?? REPORT_MS;
  const quietMs = opts.quietMs ?? reportMs * QUIET_REPORTS;
  const checkMs = Math.max(20, Math.min(5_000, Math.floor(Math.min(reportMs, quietMs) / 4)));
  let worker: Worker;
  try {
    worker = new Worker(WORKER_SRC, { eval: true, workerData: { reportMs, quietMs, checkMs, pid: process.pid } });
  } catch (error) {
    console.log(`[autopilot] no progress lines in this log: the reporting thread did not start (${error instanceof Error ? error.message : String(error)}).`);
    return INERT;
  }
  (worker as unknown as { unref?: () => void }).unref?.();
  worker.on('error', error => console.log(`[autopilot] progress lines stopped: ${error instanceof Error ? error.message : String(error)}`));

  let cycleAt = 0;
  let lastPost = 0;
  let lastMoved = 0;
  let step = '';
  let ticked = false;
  const post = () => {
    lastPost = Date.now();
    const progress = cycleAt ? currentProgress() : null;
    try { worker.postMessage({ cycleAt, ticked, progress }); } catch { /* the thread is gone */ }
    const moved = ticked || (progress?.phase ?? '') !== step;
    step = progress?.phase ?? '';
    ticked = false;
    if (cycleAt && moved && lastPost - lastMoved >= reportMs) { lastMoved = lastPost; opts.onMoved?.(); }
  };
  // A PGLite import can finish thousands of files without giving timers a turn, so finished items post as well.
  const unsubscribe = onForwardProgress(() => { ticked = true; if (Date.now() - lastPost >= checkMs) post(); });
  const timer = setInterval(() => post(), checkMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    cycleStarted() { cycleAt = Date.now(); post(); },
    cycleDone() { cycleAt = 0; post(); },
    dispose() { clearInterval(timer); unsubscribe(); void worker.terminate(); },
  };
}
