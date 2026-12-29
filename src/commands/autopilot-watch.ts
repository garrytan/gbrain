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
 *
 * With `stop`, a process that has not answered for `stop.afterMs` is ended with SIGKILL: nothing gentler reaches it. A
 * long statement on PGLite blocks the process too, so it is left alone while the files of the database change, and during
 * the statements that can work long without a write (`duringSilentWork`: index builds, VACUUM, ALTER TABLE). A read that
 * takes over an hour is not told apart from a freeze. PostgreSQL's log replays what was committed before the kill.
 */
import { Worker } from 'node:worker_threads';
import { onForwardProgress, onSilentWork, silentWorkRunning } from '../core/forward-progress.ts';
import { currentProgress } from '../core/progress.ts';
import { autopilotStopsPath } from '../core/autopilot-paths.ts';
import { clearAutopilotStops } from '../core/autopilot-stops.ts';
import { VERSION } from '../version.ts';

const REPORT_MS = Number(process.env.GBRAIN_TEST_AUTOPILOT_REPORT_MS) || 60_000;
/** Quiet this many report intervals: five minutes. */
const QUIET_REPORTS = 5;
/** Frozen this many report intervals: one hour. */
export const STOP_AFTER_MS = 60 * REPORT_MS;

export interface AutopilotWatch {
  /** A cycle starts: from here the thread reports it until `cycleDone`. */
  cycleStarted(): void;
  /** `ran`: it went through its steps, so earlier stops no longer count. A cycle skipped because the ended process still holds its lock did not. */
  cycleDone(ran: boolean): void;
  dispose(): void;
}

export interface AutopilotWatchOpts {
  reportMs?: number;
  quietMs?: number;
  /** Runs on the main thread, at most once per `reportMs`, while a cycle finishes items or reaches new steps. */
  onMoved?: () => void;
  /** End a frozen process. `dataDir`: the PGLite database whose files show that a blocked process still works. */
  stop?: { afterMs: number; dataDir: string | null };
}

const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync, readdirSync, renameSync, statSync, writeFileSync, writeSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { reportMs, quietMs, checkMs, pid } = workerData;
let stop = workerData.stop;
let answered = Date.now(), moved = answered, checked = answered, reported = answered, saidFrozen = 0, saidStill = 0;
let cycleAt = 0, seen = null, key = '', looked = 0, wrote = '', wroteAt = 0, sawWrite = 0, silentWork = false;
const span = (ms) => { const s = Math.round(ms / 1000); return s < 120 ? s + 's' : s < 7200 ? Math.round(s / 60) + 'm' : (s / 3600).toFixed(1) + 'h'; };
const at = (p) => !p ? 'the start' : p.phase + (p.done > 0 ? ' ' + p.done + (p.total > 0 ? '/' + p.total + ' (' + Math.floor(p.done / p.total * 100) + '%)' : '') : '');
const say = (m) => { try { writeSync(1, new Date().toISOString().slice(0, 19) + 'Z [autopilot] ' + m + '\\n'); } catch (e) {} };
// The size and time of every file of the database: any change means that it works. A folder that cannot be read counts as
// changing, so it never gets the process killed. Not the newest time alone: a file dated ahead would hide all other writes.
const files = () => {
  const hash = createHash('sha256');
  try {
    for (const name of readdirSync(stop.dataDir, { recursive: true }).map(String).sort()) {
      try { const s = statSync(join(stop.dataDir, name)); hash.update(name + ':' + s.size + ':' + s.mtimeMs + ';'); } catch (e) { /* removed meanwhile */ }
    }
  } catch (e) { return String(Date.now()); }
  return hash.digest('hex');
};
const look = (now) => {
  const state = files();
  looked = now;
  if (state !== wrote) { if (wrote) sawWrite = now; wrote = state; wroteAt = now; }
};
const due = (now) => stop && !silentWork && now - Math.max(answered, wroteAt) >= stop.afterMs;
// No record, no stop: without it, the start after this one could not count the stops.
const record = () => {
  const step = seen ? seen.phase : 'between steps';
  let steps = [];
  try { const old = JSON.parse(readFileSync(stop.path, 'utf-8')); if (old.version === stop.version && Array.isArray(old.steps)) steps = old.steps; } catch (e) { /* first stop */ }
  try { writeFileSync(stop.path + '.tmp', JSON.stringify({ version: stop.version, steps: [...steps, step] }), { mode: 0o600 }); renameSync(stop.path + '.tmp', stop.path); return true; } catch (e) { say('this frozen process is not ended by itself, because that could not be recorded: ' + e); stop = null; return false; }
};
parentPort.on('message', (m) => {
  const now = Date.now();
  answered = now;
  saidFrozen = 0;
  if (m.cycleAt !== cycleAt) { cycleAt = m.cycleAt; moved = reported = now; saidStill = 0; key = ''; }
  seen = m.progress;
  silentWork = m.silentWork;
  const next = seen ? seen.phase + ':' + seen.done : '';
  if (m.ticked || next !== key) { key = next; moved = now; saidStill = 0; }
});
setInterval(() => {
  const now = Date.now(), gap = now - checked;
  checked = now;
  if (gap > Math.max(5 * checkMs, 2000)) { answered += gap; moved += gap; reported += gap; wroteAt += gap; return; }
  const silent = now - answered, still = now - moved;
  if (silent >= quietMs) {
    if (stop && stop.dataDir && now - looked >= reportMs) look(now);
    // Look once more right before the end: it may have begun to write since the last look.
    if (due(now) && stop.dataDir) look(now);
    if (due(now) && record()) {
      say('frozen at ' + at(seen) + ': no answer for ' + span(silent) + (stop.dataDir ? ' and no write to the database' : '') + '. Ending this process (pid ' + pid + ') now; the next start goes on from the files already finished.');
      process.kill(pid, 'SIGKILL');
      return;
    }
    if (silent < quietMs * (saidFrozen + 1)) return;
    saidFrozen = Math.floor(silent / quietMs); reported = now;
    if (silentWork || (stop && stop.dataDir && now - sawWrite < quietMs)) { say('busy at ' + at(seen) + ': one long step on the database for ' + span(silent) + (silentWork ? ', building or cleaning up a table or an index.' : '; its files still change, so it is working.')); return; }
    say('WARNING: this process (pid ' + pid + ') has not answered for ' + span(silent) + '; it was last at ' + at(seen) + '. A step that long is possible but unusual. If this repeats, it is frozen and ignores a normal stop: kill -9 ' + pid + ' ends it, and the next start goes on from the files already finished.' + (stop ? ' After ' + span(stop.afterMs) + ' it is ended by itself.' : ''));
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
    worker = new Worker(WORKER_SRC, { eval: true, workerData: { reportMs, quietMs, checkMs, pid: process.pid, stop: opts.stop && { ...opts.stop, path: autopilotStopsPath(), version: VERSION } } });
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
    try { worker.postMessage({ cycleAt, ticked, progress, silentWork: silentWorkRunning() }); } catch { /* the thread is gone */ }
    const moved = ticked || (progress?.phase ?? '') !== step;
    step = progress?.phase ?? '';
    ticked = false;
    if (cycleAt && moved && lastPost - lastMoved >= reportMs) { lastMoved = lastPost; opts.onMoved?.(); }
  };
  // A PGLite import can finish thousands of files without giving timers a turn, so finished items post as well.
  const unsubscribe = onForwardProgress(() => { ticked = true; if (Date.now() - lastPost >= checkMs) post(); });
  onSilentWork(post);
  const timer = setInterval(() => post(), checkMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    cycleStarted() { cycleAt = Date.now(); post(); },
    cycleDone(ran) { cycleAt = 0; post(); if (ran) clearAutopilotStops(); },
    dispose() { clearInterval(timer); unsubscribe(); onSilentWork(null); void worker.terminate(); },
  };
}
