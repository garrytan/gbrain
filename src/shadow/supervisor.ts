/**
 * Supervises the shadow child from the serving process (plan PR S1; decision D13 s3).
 *
 * The child is spawned lazily, on the first line to send, as `gbrain engine shadow __child <dir>`, with stdin as the
 * NDJSON pipe and stdout as the control channel (heartbeats, pause). Every handle is unref'd, so the child never keeps
 * a CLI process alive, and nothing here is awaited by a caller.
 *
 * Faults: a child exit is recorded and the next send respawns it after a backoff (1 s doubling to 60 s). A child with
 * no heartbeat for `hangMs` is killed and counts as an exit. After `maxRestarts` exits within `restartWindowMs`
 * mirroring stops for this process, and the reason is recorded in faults.jsonl. A `pause` from the child (a privacy
 * divergence) stops mirroring the same way. The state file is re-read at most every `stateCheckMs`, so
 * `gbrain engine shadow stop` reaches long-running processes too. `send` returns false whenever a line was not
 * accepted (no child yet, backoff, pipe over its byte budget); the queue counts it as shed.
 *
 * Write samples are owed before they are sent: `send()` stages a sample line in memory, and one `setImmediate` flush per event-loop turn first writes `write-owed.<session>.json` (what this process has accepted for the
 * child, durably: file and directory flushed), then hands the staged lines to the pipe in the order they came. The flush never runs inside a caller's request; a failed write keeps the lines staged and is retried.
 */
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { flushDirectory } from '../core/fs-durable.ts';
import { withoutReadDeadline } from '../core/read-deadline.ts';
import { withRequestSignal } from '../core/request-signal.ts';
import { spawn as defaultSpawn } from '../core/spawn.ts';
import { SHADOW_CHILD_EXIT_OPEN_TIMEOUT, SHADOW_CHILD_OPEN_DEADLINE_MS } from './child-exit.ts';
import { readEpochRaw } from './evidence-epoch.ts';
import { appendFault, type ShadowFault } from './ledger.ts';
import type { MirrorTransport } from './mirror.ts';
import { readShadowState } from './state.ts';
import { carriesKnownLoss, owedPath, pendingPath, readOwed, running, sampleQualifyingWeight, sampleWeight, sessionKey, withTallyLock, writeOwed, type OwedRecord } from './write-compare.ts';

/**
 * How long the owed record's flush window stays open (ms): the first plain write sample of a window writes a durable OPEN marker (`v: 2`, `open_until`), the samples of the window wait in memory, and ONE full record closes it (then the lines go to the pipe).
 * A save is then two durable records, not one per sample (about 37 per save at sample rate 1.0). A crash inside a window leaves the marker: the session is booked as a lost window (`write_window_lost`), never read as measured.
 */
export const OWED_WINDOW_MS = 100;
/** The most samples a window holds before it closes at once. */
export const OWED_WINDOW_SAMPLES = 256;

export interface ShadowSupervisorOptions {
  dir: string;
  /** argv of the child: `[...gbrain argv, 'engine', 'shadow', '__child', dir]`. */
  argv: string[];
  spawn?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;
  now?: () => number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  maxRestarts?: number;
  restartWindowMs?: number;
  /** A child that ran at least this long (default 5 minutes) was healthy: its exit starts the restart backoff over at `minBackoffMs`. */
  healthyMs?: number;
  hangMs?: number;
  stateCheckMs?: number;
  /** Bytes of write samples that may be staged or in the pipe, handed to it and not yet flushed, before a new sample is refused (the caller counts it `send_shed`). */
  maxBufferedBytes?: number;
  /** Bytes of large rpc lines (every rpc but `relationDirty` and `holdOwnerOnly`: replaceInterval, state, ...) that may be in the pipe beyond the data budget (default 1 MiB): the child stays controllable while it reads nothing, and this room is bounded too. */
  maxControlBytes?: number;
  /**
   * Bytes of small control lines (cancel, answer, seal, watermark, and the rpcs `relationDirty` and `holdOwnerOnly`) that may be staged or in the pipe unread (default 16 MiB). Below it each goes out as it is, never refused for size and never merged
   * with another. Past it the line is refused and the child is killed (fault `control_backlog`): the caller books the refusal (a follower watermark line through the follower's loss path), and an owner restart starts with a full obligation.
   */
  maxSmallControlBytes?: number;
  /** Bytes of lines of every kind that may be staged behind an owed write (default twice `maxBufferedBytes`): past it a new line is refused whatever it is, so a failing owed write cannot grow memory. */
  maxStagedBytes?: number;
  /** Seam for tests: how long a failed owed write waits before its retry (default 100 ms). */
  retryMs?: number;
  /** Seam for tests: writes the owed record (default: `writeOwed`, durable). Throws when it failed. */
  writeOwed?: typeof writeOwed;
  /** The flush window of the owed record in ms (default `OWED_WINDOW_MS`); 0 writes one record per event-loop turn that accepted a sample, with no open marker. */
  owedWindowMs?: number;
  /** How long `drain` waits at disconnect for the pipe to flush what it holds (default 2 s). */
  drainMs?: number;
  /** Seam for tests; default appends to faults.jsonl. */
  recordFault?: (fault: ShadowFault) => void;
  /** Seam for tests; default re-reads state.json. */
  stillEnabled?: () => boolean;
  /** The child's store displaced rows while applying a relation: it is dirty and wants a reconcile pass. */
  onDirty?: (relation: string) => void;
  /** The child asks the serving process a question (privacy check, stable rerun, vector reference; checks.ts); the value goes back as an `answer` line. */
  onAsk?: (ask: { id: number; kind: string; [key: string]: unknown }) => Promise<unknown>;
  /** A child was spawned (each restart too): attach.ts asks it whether the last session's seal holds (seal.ts). */
  onStart?: () => void;
  /**
   * A child was killed past `maxSmallControlBytes`: whatever its pipe held (follower watermark and apply lines among them) is gone, whichever line tripped the cap. attach.ts books it as a lost write for the owner (follow-child.ts), so a cap
   * tripped by an answer, cancel, seal or reconciler rpc over unread watermark lines is not a silent loss.
   */
  onBacklogKill?: () => void;
  /** At a disable, before the child's input ends: lets the samples still being read back finish (bounded), so one the disable refuses is recorded lost while the child can still fold it in its last save. */
  settle?: () => Promise<void>;
}

/** The longest one question of the child may hold the serving process (past the 30 s a stable rerun is allowed): its own signal cancels its reads then. */
export const ASK_DEADLINE_MS = 45_000;

/** The only codes an `ask` failure carries back to the child: never an exception message (it can hold content). */
export const ASK_CODES: ReadonlySet<string> = new Set([
  'epoch_changed', 'no_follower', 'not_a_read', 'busy', 'timeout', 'write_after_barrier', 'watermark_invalid', 'child_unavailable',
  'rate_limited', 'unsupported', 'sample_unknown', 'invalidation_pending', 'moved', 'failed', 'too_large',
]);
export const askCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ASK_CODES.has(code) ? code : 'failed';
};

export { sampleWeight };

/** The `t` of an NDJSON line the serving process writes (every producer puts it first), or '' for a line that is not one. */
const lineType = (line: string): string => /^\{"t":"([a-z_]+)"/.exec(line)?.[1] ?? '';
/**
 * Small control lines: they carry an obligation (a seal, a watermark, the reconciler's `relationDirty` and the owner-only veto `holdOwnerOnly`) or keep the child controllable (cancel, answer). They are never refused for size below
 * `maxSmallControlBytes`, so a large rpc that spent the control room cannot make one of them lost. Each is bounded by its producer: one cancel per timed-out rpc, one answer per child ask, one seal per close, one relationDirty or
 * holdOwnerOnly per relation per reconcile pass (each waits for its answer). Watermark lines (one per follower batch) are bounded only by `maxSmallControlBytes` (`pushSmall`).
 */
const SMALL_LINES: ReadonlySet<string> = new Set(['cancel', 'answer', 'seal', 'watermark']);
const SMALL_RPCS: ReadonlySet<string> = new Set(['relationDirty', 'holdOwnerOnly']);
/** The method of an rpc line `request` wrote (`{"t":"rpc","id":N,"method":"..."`), or ''. */
const rpcMethod = (line: string): string => /^\{"t":"rpc","id":\d+,"method":"([A-Za-z]+)"/.exec(line)?.[1] ?? '';
/** The fault detail of a child killed past `maxSmallControlBytes`. */
const BACKLOG_REASON = 'control_backlog';

/** A line handed to the pipe whose write callback has not fired. `control` marks a large rpc counted against the control room, `small` a small control line (`SMALL_LINES`). */
interface FlightEntry { bytes: number; weight: number; control: boolean; small: boolean }

/** Supervisors with a running child: a process that exits with one still unflushed loses lines (Bun drops what its pipe holds), so the exit hook closes each one's owed record with the exact count for the child to compare. */
const liveSupervisors = new Set<ShadowSupervisor>();
let exitWatched = false;
function watchProcessExit(): void {
  if (exitWatched) return;
  exitWatched = true;
  process.on('exit', closeAllOwedAtExit);
}
/** The process-exit hook (and a seam for tests): every live supervisor closes its owed record with everything it accepted, synchronously. */
export function closeAllOwedAtExit(): void { for (const supervisor of [...liveSupervisors]) { supervisor.closeOwed(); supervisor.publishKeptNow(); } }

/** How long this process waits for the tally lock when it publishes a kept record or clears a marker (a timeout defers to the next try; it runs in a flush turn, the exit callback, a timer or the exit hook, never inside a caller's request). */
const KEPT_LOCK_WAIT_MS = 200;
/** A record that could not be made durable, kept until it is: the exact record (null once it is durable and only its marker is left to clear), and whether its marker is published (linked and the directory flushed). */
interface Kept { rec: OwedRecord | null; marked: boolean }

export class ShadowSupervisor implements MirrorTransport {
  private child: ChildProcess | null = null;
  private disabledReason: string | null = null;
  private settling = false; // a disable is waiting for the sampler's read-backs: sends stay refused, but a count the sampler could not record is still owed
  private exits: number[] = [];
  private backoffMs: number;
  private nextSpawnAt = 0;
  private lastHeartbeat = 0;
  private spawnedAt = 0;
  private lastStateCheck = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private controlBuffer = '';
  /** Names the running child; asks and answers carry it, so an old child's answer can never reach a restarted one. */
  private session = '';
  private nextRequestId = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  /** Lines handed to the pipe whose write callback has not fired (flow control and the drain wait only: Bun fires a callback before and after the bytes are really in the kernel pipe, so it never says what the child received). */
  private readonly flight = new Set<FlightEntry>();
  private sampleBytes = 0;
  /** Bytes of the large rpc lines in `flight`: they have a room of their own, so the data budget is what is left (`flightBytes - sampleBytes - controlBytes - smallBytes`). */
  private controlBytes = 0;
  /** Bytes of the small control lines in `flight` (staged or in the pipe): never refused below `maxSmallControlBytes`. */
  private smallBytes = 0;
  /** Counts `flushStaged` runs, so a flush that a nested one (from a write callback) overtook stops writing. */
  private flushGen = 0;
  /** The newest `stats` line that arrived while the data budget was spent: counters are cumulative, so it replaces the one before it and goes out when the pipe drains. */
  private pendingStats: string | null = null;
  /** Bytes of every line in `flight` (lines of every kind; `sampleBytes` is the part that is write samples), so a child that is not reading yet (a slow store open) cannot make the serving process hold mirrored reads without bound. */
  private flightBytes = 0;
  /** Lines accepted but not yet handed to the pipe, in order: a sample waits here for its owed record (and every line behind it, so order holds). */
  private staged: Array<{ line: string; entry: FlightEntry }> = [];
  private stagedBytes = 0;
  private flushScheduled = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private strayTimer: ReturnType<typeof setTimeout> | null = null;
  /** Write samples (with the losses they carry) accepted for the current child, sent or staged: the count the owed record states, so the child can settle what its pipe never delivered. */
  private acceptedWeight = 0;
  /** The part of `acceptedWeight` that is page and link writes (`sampleQualifyingWeight`; samples owed with no line count as such): the owed record states it, so the child books only those lost against the share. */
  private acceptedQualifying = 0;
  private owedWritten = ''; // the record `writeOwedRecord` last made durable (session, count and flags)
  private oweDirty = false; // `owe` raised the accepted weight and the record is not durable yet
  // The flush window (see OWED_WINDOW_MS): open from its marker's write until a record that states everything accepted is durable.
  private windowOpen = false;
  private windowTimer: ReturnType<typeof setTimeout> | null = null;
  private stagedWeight = 0; // samples accepted into the open window (the cap closes it)
  /**
   * Reservation tokens (B1 item 11): a sample owed from the moment it is sampled, by token, with the session that owes it. A Postgres write capture sample is sent long after its write (after
   * the commit, up to the capture deadline), so it is owed at sampling time (`reserve`): a crash, a child restart or an exit between the write and its line leaves the owed record above what the
   * child received, and the child (or the next owner) books it as lost. Its line consumes the token (`send(line, token)`) and is not counted again.
   */
  private readonly tokens = new Map<number, string>();
  private nextToken = 1;
  private closing = false; // a close was tried and has not reported success: `writeOwed` renames before it flushes the directory, so a failed close may have made its record visible. No sample is accepted until a close is durable
  private markerStray = false; // a marker write failed after it may have renamed: a record this process never counted may stand on disk, and the closing record replaces it
  private readonly kept = new Map<string, Kept>(); // by session key: what no record on disk states yet, across worker exits, respawns and stops
  private keptTimer: ReturnType<typeof setTimeout> | null = null;
  private keptDelay: number;
  private keptDue = 0; // when the keeper's timer fires (epoch ms)
  private refusal = ''; // the session whose kept record holds the samples refused while no worker ran (`oweRefused`)
  private childExited = false;
  private closedRecord = false; // a closed record was made durable for this session: later records stay closed
  private stdinRef: (NodeJS.WritableStream & { writableFinished?: boolean }) | null = null;
  private readonly drainWaiters = new Set<() => void>();
  private readonly o: Required<Omit<ShadowSupervisorOptions, 'spawn' | 'recordFault' | 'stillEnabled' | 'onDirty' | 'onAsk' | 'onStart' | 'onBacklogKill' | 'settle'>> & Pick<ShadowSupervisorOptions, 'spawn' | 'recordFault' | 'stillEnabled' | 'onDirty' | 'onAsk' | 'onStart' | 'onBacklogKill' | 'settle'>;

  constructor(opts: ShadowSupervisorOptions) {
    this.o = {
      now: Date.now, minBackoffMs: 1_000, maxBackoffMs: 60_000, maxRestarts: 5, restartWindowMs: 10 * 60_000, healthyMs: 5 * 60_000,
      hangMs: 60_000, stateCheckMs: 30_000, maxBufferedBytes: 8 * 1024 * 1024, maxControlBytes: 1024 * 1024, maxSmallControlBytes: 16 * 1024 * 1024, maxStagedBytes: 0, retryMs: 100, writeOwed, drainMs: 2_000, owedWindowMs: OWED_WINDOW_MS,
      ...opts,
    };
    if (!this.o.maxStagedBytes) this.o.maxStagedBytes = 2 * this.o.maxBufferedBytes;
    this.backoffMs = this.o.minBackoffMs; this.keptDelay = this.o.retryMs;
    this.lastStateCheck = this.o.now();
  }

  /** Mirroring continues in this process. */
  active(): boolean { return this.disabledReason === null; }
  get disabled(): string | null { return this.disabledReason; }
  get childPid(): number | null { return this.child?.pid ?? null; }
  get restarts(): number { return this.exits.length; }

  send(line: string, token?: number): boolean {
    const owner = token === undefined ? undefined : this.tokens.get(token);
    if (token !== undefined) this.tokens.delete(token); // consumed whatever happens next: a refusal leaves it owed, and the child books it as pipe_unflushed at the end of its input
    if (this.disabledReason) return false;
    const now = this.o.now();
    if (now - this.lastStateCheck >= this.o.stateCheckMs) {
      this.lastStateCheck = now;
      const enabled = this.o.stillEnabled ? this.o.stillEnabled() : readShadowState(this.o.dir)?.enabled === true;
      if (!enabled) { this.disable('stopped', 'shadow mode was turned off (state.json)', false); return false; }
    }
    if (!this.child) {
      if (now < this.nextSpawnAt) return false;
      this.start();
      if (!this.child) return false;
    }
    // A token another session owes (its worker exited or restarted, a stop) is settled by that session (pipe_unflushed, receipt_orphaned): sent to this worker it would count twice.
    if (token !== undefined && (owner === undefined || owner !== this.session)) return true;
    const owedAlready = token !== undefined;
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    const weight = sampleWeight(line);
    const type = weight === 0 ? lineType(line) : '';
    if (weight === 0 && (SMALL_LINES.has(type) || (type === 'rpc' && SMALL_RPCS.has(rpcMethod(line))))) return this.pushSmall(line);
    if (stdin.writableLength > this.o.maxBufferedBytes) return false;
    // Under Bun `writableLength` reads 0 and `drain` never fires while megabytes are queued, so the pipe is watched through the write callbacks. `write()` returning false is \"queued\", not \"refused\". Every kind of line is bounded
    // by what the pipe holds, because a child that is still opening its store reads nothing yet heartbeats for hours, and the serving process must not grow with it:
    // a write sample over the budget of samples still in the pipe is refused (the caller counts it `send_shed`);
    // a small control line (cancel, answer, seal, watermark, relationDirty, holdOwnerOnly) is never refused for size below its hard cap (`pushSmall`), and a large rpc has a room of its own, so the child stays controllable when the data budget is spent;
    // every other line (a mirrored read, a follower apply or depth line, stats) is refused once the pipe holds more than the budget of them, which is what keeps a refused apply owed to the reconciler (the follower's apply_shed path);
    // a stats line is replaced, not refused: only the newest waits in memory, and it goes out when the pipe drains.
    if (weight > 0 && this.closing) return false; // a close is in doubt: the accepted count is fixed until one is durable; the refused sample is counted `send_shed` by the caller, like one the pipe refused
    if (weight > 0 && this.sampleBytes > this.o.maxBufferedBytes) return false;
    const control = type === 'rpc';
    if (control) { if (this.controlBytes > this.o.maxControlBytes) return false; }
    else if (weight === 0 && this.dataBytes() > this.o.maxBufferedBytes) {
      if (type !== 'stats') return false;
      this.pendingStats = line; return true;
    }
    // Lines wait behind a staged one, whatever they are, so order holds; behind a failing owed write that wait is bounded for lines of every kind, not for samples alone.
    if (this.staged.length > 0 && this.stagedBytes > this.o.maxStagedBytes) return false;
    const entry: FlightEntry = { bytes: line.length, weight, control, small: false };
    const counted = owedAlready ? Math.max(0, weight - 1) : weight; // a reserved sample was counted when it was reserved; only the losses its line carries are new
    if (owedAlready && counted === 0) {
      this.flight.add(entry); this.flightBytes += entry.bytes; if (weight > 0) this.sampleBytes += entry.bytes; if (control) this.controlBytes += entry.bytes;
      if (this.staged.length === 0 && !this.oweDirty && !this.windowOpen) { // the record that owes it is durable: nothing to write first
        try { stdin.write(line, () => this.forget(entry)); } catch { this.forget(entry); return false; }
        return true;
      }
      this.staged.push({ line, entry }); this.stagedBytes += line.length;
      if (!this.windowOpen) this.scheduleFlush(); // an open window's close sends it
      return true;
    }
    if (weight === 0 && this.staged.length === 0) {
      this.flight.add(entry); this.flightBytes += entry.bytes; if (control) this.controlBytes += entry.bytes;
      try { stdin.write(line, () => this.forget(entry)); } catch { this.forget(entry); return false; }
      return true;
    }
    // A plain sample (weight 1, no loss it carries) joins the flush window; with no window open its first sample writes the durable open marker HERE, before it is accepted (a refused marker refuses the sample). Known-loss lines, `owe`
    // and a sample behind a flush that is already scheduled keep the per-turn flush; a window is never opened over staged lines or a pending retry (an older record kept for retry could replace its marker).
    let windowed = false;
    if (weight === 1 && this.o.owedWindowMs > 0 && !this.flushScheduled && !carriesKnownLoss(line)) {
      if (this.windowOpen) windowed = true;
      else if (this.staged.length === 0 && !this.retryTimer && !this.closedRecord && !this.childExited) { if (!this.openWindow()) return false; windowed = true; }
    }
    this.flight.add(entry); this.flightBytes += entry.bytes; if (weight > 0) this.sampleBytes += entry.bytes; if (control) this.controlBytes += entry.bytes;
    this.staged.push({ line, entry }); this.stagedBytes += line.length;
    this.acceptedWeight += counted; this.acceptedQualifying += Math.max(0, sampleQualifyingWeight(line) - (owedAlready ? 1 : 0));
    if (!windowed) { if (weight === 0 && this.windowOpen) return true; this.scheduleFlush(); return true; } // a line that is no sample waits behind the window's samples for its close (order holds)
    this.stagedWeight += weight;
    if (!this.windowTimer) { this.windowTimer = setTimeout(() => { this.windowTimer = null; this.flushStaged(); }, this.o.owedWindowMs); (this.windowTimer as { unref?: () => void }).unref?.(); }
    if (this.stagedWeight >= OWED_WINDOW_SAMPLES) this.scheduleFlush();
    return true;
  }

  /** Bytes of the lines in `flight` that are neither samples nor control lines (mirrored reads, follower applies, depth and stats lines). */
  private dataBytes(): number { return this.flightBytes - this.sampleBytes - this.controlBytes - this.smallBytes; }

  /** Hands a small control line to the pipe, or stages it behind a staged line (order holds). Past `maxSmallControlBytes` the child is not reading: it is killed and the line refused. */
  private pushSmall(line: string): boolean {
    const child = this.child; const stdin = child?.stdin;
    if (!child || !stdin || stdin.destroyed || !stdin.writable) return false;
    if (this.smallBytes + line.length > this.o.maxSmallControlBytes) {
      this.fault('child_hung', `${BACKLOG_REASON}: ${this.smallBytes} bytes of small control lines unread in the pipe (bound ${this.o.maxSmallControlBytes})`);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      this.onExit(child, null, 'SIGKILL'); // the next session starts with a full obligation (follow-child.ts), so nothing refused here is owed by a line
      try { this.o.onBacklogKill?.(); } catch { /* best effort: the caller of a refused watermark line books it too */ } // after onExit: a line it sends goes to the next child, never into the killed one
      return false;
    }
    const entry: FlightEntry = { bytes: line.length, weight: 0, control: false, small: true };
    this.flight.add(entry); this.flightBytes += entry.bytes; this.smallBytes += entry.bytes;
    if (this.staged.length === 0) {
      try { stdin.write(line, () => this.forget(entry)); } catch { this.forget(entry); return false; }
      return true;
    }
    this.staged.push({ line, entry }); this.stagedBytes += line.length;
    if (!this.windowOpen) this.scheduleFlush(); // with a window open it waits for the window's close, behind its samples
    return true;
  }

  /**
   * Reserves one page or link write sample (B1 item 11): it is owed from now, before its line exists, and the returned token is handed back with its line (`send`) or to `release`.
   * Inside an open flush window the window's durable marker covers it (a crash books the window lost); with no window open it opens one (a durable marker written here, before the
   * write runs), and otherwise (a flush pending) the owed record is written here too, so the sample is on disk before the write runs. Null when it could not be owed (no running worker, a close in doubt, a marker that
   * failed): the sample's line is then counted when it is sent, as before.
   */
  reserve(): number | null {
    if (this.disabledReason || this.closing) return null;
    if (!this.child) { if (this.o.now() < this.nextSpawnAt) return null; this.start(); } // as `send` does: the first sample of a session starts its worker
    if (!this.session || !this.child) return null;
    let windowed = false;
    if (this.o.owedWindowMs > 0 && !this.flushScheduled) {
      if (this.windowOpen) windowed = true;
      else if (this.staged.length === 0 && !this.retryTimer && !this.closedRecord && !this.childExited) { if (!this.openWindow()) return null; windowed = true; }
    }
    this.acceptedWeight += 1; this.acceptedQualifying += 1; this.oweDirty = true;
    if (windowed) {
      this.stagedWeight += 1;
      if (!this.windowTimer) { this.windowTimer = setTimeout(() => { this.windowTimer = null; this.flushStaged(); }, this.o.owedWindowMs); (this.windowTimer as { unref?: () => void }).unref?.(); }
      if (this.stagedWeight >= OWED_WINDOW_SAMPLES) this.scheduleFlush();
    } else this.flushStaged(); // durable before the write runs: a crash right after this returns finds the sample owed (a failed write keeps the record, marked, and retries)
    const token = this.nextToken++;
    this.tokens.set(token, this.session);
    return token;
  }

  /** A reserved sample whose line will never be sent (abandoned at disconnect, its sampler gone): it stays owed, and the child books it as pipe_unflushed at the end of its input. */
  release(token: number): void { this.tokens.delete(token); }

  /** Reserved samples whose line has not come yet (a seam for tests and status). */
  get reserved(): number { return this.tokens.size; }

  /**
   * Makes `n` more samples owed with no line behind them: samples the sampler could not send (a loss-only line the pipe refused) and could not record. The owed record is made durable in a later turn like any other, so status reads the session as unsettled
   * (owed above settled) until the worker books them, as `pipe_unflushed` at the end of its input or as `receipt_orphaned` by the next owner. False when there is no running worker to owe them to.
   */
  owe(n: number): boolean {
    if (!this.session || !this.child || (this.disabledReason && !this.settling) || !Number.isInteger(n) || n < 1) return false;
    this.acceptedWeight += n; this.acceptedQualifying += n; this.oweDirty = true; // which write each was is not known: counted as page and link writes, never as fewer
    if (this.closing) { this.flushStaged(); return true; } // a close is in doubt: the debt is published at once with the record that closes it (the keeper retains the larger record on a failure), never held where an exit-time record could discharge a lower count
    this.scheduleFlush();
    return true;
  }

  /** Writes the window's open marker (durable, through the `writeOwed` seam): `owed` is one more than accepted so far, which is the sample about to be accepted. False when the write threw (the sample is then refused). */
  private openWindow(): boolean {
    if (!this.session) return false;
    const rec: OwedRecord = { v: 2, session: this.session, serving_pid: process.pid, ...(this.child?.pid ? { child_pid: this.child.pid } : {}), owed: this.acceptedWeight + 1, owed_qualifying: this.acceptedQualifying + 1, closed: false, child_exited: false, open_until: this.o.now() + this.o.owedWindowMs };
    try { this.putOwed(rec); } catch { this.markerStray = true; this.owedWritten = ''; this.armStrayRepair(); return false; } // the marker may stand: a retry replaces it with a record that states what was accepted, with or without another sample
    this.markerStray = false; this.owedWritten = `${this.session}:open:${rec.owed}`; this.windowOpen = true;
    return true;
  }

  /** The window is over (its record is durable or the lines it covered were dropped): back to per-sample state. */
  private endWindow(): void {
    this.windowOpen = false; this.closing = false; this.stagedWeight = 0;
    if (this.windowTimer) { clearTimeout(this.windowTimer); this.windowTimer = null; }
  }

  /**
   * Makes `n` refused samples owed whose refusal could not be written down (the sampler's lost-line append failed, or there is no epoch to write it under): with a running worker that is `owe(n)`; with none (backoff, a failed spawn, mirroring turned off) they become a kept record of a session of their own (closed, child gone), published
   * under the tally lock like any record and marked while it cannot be, so no refused sample lives only in memory. The next owner worker books them once, as `receipt_orphaned`.
   */
  oweRefused(n: number): boolean {
    if (!Number.isInteger(n) || n < 1) return false; // mirroring that is off (a stop the send found) still owes the samples it refused: the record is published like any kept one
    if (this.session && this.child) return this.owe(n);
    const session = this.refusal ||= `r${randomBytes(8).toString('hex')}`;
    const key = sessionKey(session);
    const entry: Kept = this.kept.get(key) ?? { rec: { v: 1, session, serving_pid: process.pid, owed: 0, closed: true, child_exited: true }, marked: false };
    entry.rec!.owed += n; this.kept.set(key, entry);
    // On disk before this returns (a hard exit runs no timer): the session's pending marker blocks status until the record is published, or else the record now.
    if (!(entry.marked ||= this.markPending(session))) this.tickKept();
    if (this.kept.size) { this.holdForExit(); this.armKept(true); }
    return true;
  }

  /** One flush per event-loop turn, after the caller's synchronous work: the durable owed write never runs inside a request. Not held open for: an exit with lines staged is covered by the exit hook's owed record. */
  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    (setImmediate(() => { this.flushScheduled = false; this.flushStaged(); }) as { unref?: () => void }).unref?.();
  }

  /**
   * Writes the owed record (everything accepted so far, durable), then hands the staged lines to the pipe in order. A failed record write sends nothing: the lines stay staged and the write is retried, so no sample reaches the child
   * unless the record that owes it is on disk. True when nothing is left staged.
   */
  private flushStaged(closed = false): boolean {
    if (this.staged.length === 0 && !this.oweDirty && !this.markerStray) return true; // a stray marker is replaced even when nothing is staged
    if (this.windowOpen) this.closing = true; // before the write: it may rename and then throw (see `closing`)
    if (!this.writeOwedRecord(closed)) { this.scheduleRetry(); return false; }
    this.oweDirty = false; this.markerStray = false; this.endWindow();
    const stdin = this.child?.stdin;
    // Lines leave `staged` one at a time: Bun can fire a write callback inside `write()`, and a line sent from it (a pending stats line, `forget`) is then staged behind the rest of this batch instead of overtaking it. Only the lines staged
    // when the record was written go out here: one staged during the loop waits for its own flush (a sample is never sent before the record that owes it). A nested flush or a drop (`dropStaged`) takes over what is left.
    const gen = ++this.flushGen; const lines = this.staged;
    for (let n = lines.length; n > 0 && this.staged === lines && this.flushGen === gen && lines.length > 0; n--) {
      const { line, entry } = lines.shift()!; this.stagedBytes -= line.length;
      try {
        if (!stdin || stdin.destroyed || !stdin.writable) throw new Error('closed'); // the child is gone: the record owes these samples, and the child that settles the session books them
        stdin.write(line, () => this.forget(entry));
      } catch { this.forget(entry); }
    }
    if (this.staged.length > 0 && this.flushGen === gen) this.scheduleFlush();
    return this.staged.length === 0;
  }

  /** A marker that may stand with nothing staged behind it has no flush coming: this timer replaces it with the record of what was accepted (nothing), so a quiet process does not stay unsettled. It keeps its own timer: a pending retry makes `send` skip the window. */
  private armStrayRepair(): void {
    if (this.strayTimer) return;
    this.strayTimer = setTimeout(() => { this.strayTimer = null; if (this.markerStray && !this.windowOpen) this.flushStaged(); } /* a failed write schedules its own retry */, this.o.retryMs);
    (this.strayTimer as { unref?: () => void }).unref?.();
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.flushStaged(); }, this.o.retryMs);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Makes the owed record for the current session durable (once per distinct content). False when it could not be written: the exact record is then kept (`keep`) and its marker is made, so status blocks and the record is retried until it is on disk, whatever
   * the worker does. Every write takes the tally lock and judges the file read again there (`putOwed`).
   */
  private writeOwedRecord(closed = false, childExited = false): boolean {
    if (!this.session) return true;
    const kept = this.kept.get(sessionKey(this.session))?.rec; // a retained record's lifecycle flags only ever go up: a later write for the session cannot take back an exit or a close
    const exited = childExited || this.childExited || kept?.child_exited === true;
    closed ||= this.closedRecord || kept?.closed === true;
    const mark = `${this.session}:${this.acceptedWeight}:${this.acceptedQualifying}:${closed}:${exited}`;
    if (this.owedWritten === mark) return true;
    const rec: OwedRecord = { v: 1, session: this.session, serving_pid: process.pid, ...(this.child?.pid ? { child_pid: this.child.pid } : {}), owed: this.acceptedWeight, owed_qualifying: this.acceptedQualifying, closed, child_exited: exited };
    try {
      this.putOwed(rec);
      this.owedWritten = mark; this.closedRecord = closed; this.childExited = exited; this.markerStray = false; // a full record replaced any marker this process left
      const entry = this.kept.get(sessionKey(this.session));
      if (entry) { entry.rec = null; this.armKept(true); } // the record is durable: only its marker is left to clear
      return true;
    } catch { this.keep(rec); return false; }
  }

  /**
   * The one way this process writes the session's owed file (the open marker, every full record, the keeper's publication). While the session's worker is running nothing can book its marker (an owner books it only once the worker exited or its pid is gone),
   * so the file is ours alone and the write takes no lock: a worker saving every few milliseconds holds the lock too often for a close at the end of the CLI to wait for it. Otherwise (no live worker, its exit seen, a record kept for the session) the write takes the
   * tally lock and judges the file read again there: a tombstone an older build left in the session's own file (v:2, `booked_epoch`) is never replaced by a record of ours, it stays v:2 with the larger `owed`. This version keeps the older-reader blocker of a booked window in a file of its own
   * (`write-owed.window-lost-<session>.json`), which this process never writes and no path of it can replace, so the lock-free write above cannot drop it. The next owner pass books
   * the rest. A file that is there and cannot be read is a failed write (the caller keeps the record and retries): it may be a tombstone. A lock that stays held is a failed write too.
   */
  private putOwed(rec: OwedRecord): void {
    const live = this.child?.pid !== undefined && this.child.pid > 1 && !rec.child_exited && !this.kept.has(sessionKey(rec.session)) && running(this.child.pid);
    if (live) this.o.writeOwed(this.o.dir, rec); else withTallyLock(this.o.dir, () => this.publishLocked(rec), KEPT_LOCK_WAIT_MS);
  }

  /** `putOwed` with the caller already holding the tally lock. */
  private publishLocked(rec: OwedRecord): void {
    const cur = readOwed(this.o.dir, rec.session);
    if (cur === 'unreadable') throw new Error(`the owed record of ${rec.session} cannot be read: not written over`);
    if (cur !== null && cur.v === 2 && cur.booked_epoch !== undefined) this.o.writeOwed(this.o.dir, { ...cur, owed: Math.max(cur.owed, rec.owed), owed_qualifying: Math.min(Math.max(cur.owed, rec.owed), Math.max(cur.owed_qualifying ?? cur.owed, rec.owed_qualifying ?? rec.owed)), child_exited: cur.child_exited || rec.child_exited });
    else this.o.writeOwed(this.o.dir, rec);
  }

  /** Keeps `rec` until it is durable and publishes its marker now (the first failure, live worker or not). */
  private keep(rec: OwedRecord): void {
    const key = sessionKey(rec.session);
    const entry = this.kept.get(key) ?? { rec: null, marked: false };
    entry.rec = rec; entry.marked ||= this.markPending(rec.session); this.kept.set(key, entry);
    this.holdForExit(); this.armKept(true);
  }

  /**
   * Publishes the marker: a hard link, to the session's last record or else any file the shadow directory already holds (a link copies no data; it still needs a directory entry), then the directory flushed. Only a flushed link counts as published
   * (an `EEXIST` after an unconfirmed flush flushes again); false is retried on the keeper's timer. The link syscall itself failing is a named limit.
   */
  private markPending(session: string): boolean {
    for (const target of [owedPath(this.o.dir, session), join(this.o.dir, 'child.log'), join(this.o.dir, 'state.json')]) {
      try { linkSync(target, pendingPath(this.o.dir, session)); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        if (code !== 'EEXIST') return false;
      }
      try { flushDirectory(this.o.dir); return true; } catch { return false; }
    }
    return false;
  }

  /** A supervisor that keeps a record stays reachable by the exit hook until nothing is kept. */
  private holdForExit(): void { liveSupervisors.add(this); watchProcessExit(); }

  /** One try at every kept record: marked if it is not, then (under the tally lock, in one hold) written, and its marker removed. A record already durable only has its marker cleared, never rewritten. True when nothing is kept. */
  private tickKept(): boolean {
    for (const [key, entry] of [...this.kept]) {
      try {
        withTallyLock(this.o.dir, () => {
          if (entry.rec) {
            const rec = entry.rec; this.publishLocked(rec); entry.rec = null; if (key === this.refusal) this.refusal = '';
            if (this.session === rec.session) { this.owedWritten = `${rec.session}:${rec.owed}:${rec.owed_qualifying ?? rec.owed}:${rec.closed}:${rec.child_exited}`; this.closedRecord = rec.closed; this.childExited = rec.child_exited; } // the live session's own record: not written again by its next flush
          }
          rmSync(pendingPath(this.o.dir, key), { force: true }); entry.marked = false; flushDirectory(this.o.dir); // unlinked: if the flush throws the entry is retried, and a later failed write makes its marker again
        }, KEPT_LOCK_WAIT_MS);
        this.kept.delete(key);
      } catch { if (entry.rec && !entry.marked) entry.marked = this.markPending(entry.rec.session); } // kept: the next try (backoff) goes again
    }
    if (this.kept.size === 0 && !this.child) liveSupervisors.delete(this);
    return this.kept.size === 0;
  }

  /** The exit hook's try: now, without waiting for the timer. */
  publishKeptNow(): void { this.tickKept(); }

  /** Arms the keeper's timer. A deadline already set that falls within one retry interval is never pushed back: samples that keep arriving cannot postpone the attempt (`soon` only ever brings it forward). */
  private armKept(soon = false): void {
    if (soon) {
      if (this.keptTimer && this.keptDue <= Date.now() + this.o.retryMs) return;
      this.keptDelay = this.o.retryMs;
    } else if (this.keptTimer) return;
    if (this.keptTimer) clearTimeout(this.keptTimer);
    this.keptDue = Date.now() + this.keptDelay;
    this.keptTimer = setTimeout(() => {
      this.keptTimer = null;
      if (!this.tickKept()) { this.keptDelay = Math.min(this.keptDelay * 2, this.o.retryMs * 50); this.armKept(); } // backoff from retryMs (100 ms) to 5 s while it keeps failing; nothing is ever dropped to bound memory
    }, this.keptDelay);
    (this.keptTimer as { unref?: () => void }).unref?.();
  }

  private forget(entry: FlightEntry): void {
    if (!this.flight.delete(entry)) return;
    this.flightBytes -= entry.bytes;
    if (entry.weight > 0) this.sampleBytes -= entry.bytes;
    if (entry.control) this.controlBytes -= entry.bytes;
    if (entry.small) this.smallBytes -= entry.bytes;
    if (this.pendingStats !== null && this.child && !this.disabledReason && this.dataBytes() <= this.o.maxBufferedBytes) { const stats = this.pendingStats; this.pendingStats = null; if (!this.send(stats) && this.pendingStats === null) this.pendingStats = stats; } // the pipe drained: the newest counters go out (before the drain waiters are woken, so a drain waits for them); refused (a flush still holds a batch past `maxStagedBytes`), they stay pending for the next callback
    if (this.flight.size === 0) for (const wake of [...this.drainWaiters]) wake();
  }

  /**
   * Closes the owed record of the current session with everything this process accepted for the child (`closed: true`), then hands any lines still staged to the pipe. The child counts the samples it read; at the end of its input it books
   * the difference as lost (`pipe_unflushed`), so a sample the pipe never delivered (Bun drops what it still holds when the process exits) is settled once by the child, whether the pipe was slow, the process exited at once or the
   * exit came from anywhere else. A record that cannot be written leaves the older one on disk: the child that settles the session books only what that one owes (a count that is too low, never a hidden mismatch).
   */
  closeOwed(): void {
    if (!this.session || !this.child || (this.acceptedWeight === 0 && !this.markerStray)) return; // a session whose worker is gone has its record kept (`keep`), not closed again here
    this.flushStaged(true);
    this.writeOwedRecord(true);
  }

  /** Lines that never reached the pipe (the child is gone or stopped) are forgotten here; the owed record already counts them, so the session's child books them as lost. */
  private dropStaged(): void {
    this.pendingStats = null; // before the forgets below: a replaced or stopped child is sent nothing (a new session starts with a full obligation)
    const lines = this.staged; this.staged = []; this.stagedBytes = 0;
    for (const { entry } of lines) this.forget(entry);
    this.endWindow();
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.strayTimer) { clearTimeout(this.strayTimer); this.strayTimer = null; }
  }

  /**
   * At disconnect, before `stop()`: the CLI process is about to exit, and Bun drops what its pipe still holds then. Waits up to `ms` (default `drainMs`) for the write callbacks, then ends the
   * child's stdin and waits within the same bound for it to say it finished writing, so a child that is only slightly behind gets everything. Returns at once when nothing is in flight. What
   * is still in the pipe after that is not delivered, and the child counts it from the owed record `stop()` closes.
   */
  async drain(ms: number = this.o.drainMs): Promise<void> {
    const stdin = this.stdinRef;
    if (!stdin || !this.child || this.flight.size === 0) return;
    this.flushStaged(); // lines still waiting for their owed record go to the pipe now, in order, so they can drain too
    const until = Date.now() + ms;
    const wait = (register: (wake: () => void) => () => void): Promise<void> => new Promise<void>((resolve) => {
      let off = (): void => {};
      const wake = (): void => { clearTimeout(timer); off(); this.drainWaiters.delete(wake); resolve(); };
      const timer = setTimeout(wake, Math.max(0, until - Date.now()));
      this.drainWaiters.add(wake); off = register(wake);
    });
    await wait(() => () => {});
    if (this.flight.size > 0 || (stdin as { writableFinished?: boolean }).writableFinished === true) return;
    this.closeOwed(); // before the input ends: the child reads it when it sees the end
    try { stdin.end(); } catch { /* already gone */ }
    await wait((wake) => { stdin.once('finish', wake); stdin.once('close', wake); return () => { stdin.off('finish', wake); stdin.off('close', wake); }; });
  }

  /**
   * Calls a follow method in the child (`{t:'rpc'}` out, `{t:'resp'}` back). Rejects with the child's error code, or
   * `child_unavailable` (not accepted, child exit) or `timeout`.
   */
  request<T = unknown>(method: string, args: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
    const id = ++this.nextRequestId;
    return new Promise<T>((resolve, reject) => {
      let sentTo: { child: ChildProcess; session: string } | null = null;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('timeout')); if (sentTo) this.cancelRequest(id, sentTo.child, sentTo.session); }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      if (!this.send(JSON.stringify({ t: 'rpc', id, method, args }) + '\n')) this.settleRequest(id, null, new Error('child_unavailable'));
      else if (this.child) sentTo = { child: this.child, session: this.session };
    });
  }

  /** The caller stopped waiting for rpc `id`: tells the child that got it, if it is still the running one, so it skips the call when it is still queued. Best effort; it never starts a child. */
  private cancelRequest(id: number, child: ChildProcess, session: string): void {
    if (this.child !== child || this.session !== session) return; // gone or replaced: the call died with it, and a successor was never sent it
    try { this.send(JSON.stringify({ t: 'cancel', id }) + '\n'); } catch { /* the child finishes the call and its answer is dropped */ }
  }

  private settleRequest(id: number, value: unknown, error?: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(error); else entry.resolve(value);
  }

  private rejectRequests(reason: string): void {
    for (const id of [...this.pending.keys()]) this.settleRequest(id, null, new Error(reason));
  }

  /** Ends the child's stdin (it flushes and exits) without waiting. */
  stop(): void {
    this.disabledReason ??= 'stopped';
    this.rejectRequests('child_unavailable');
    this.clearWatchdog();
    const child = this.child;
    if (child) this.closeOwed(); // before the input ends: the child counts what it was never sent
    this.dropStaged();
    this.child = null; if (this.kept.size === 0) liveSupervisors.delete(this);
    if (child) {
      child.removeAllListeners('exit');
      try { child.stdin?.end(); } catch { /* already gone */ }
      // A child stuck in native work never sees the end of its input: kill it after the hang window, not never.
      const reaper = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, this.o.hangMs);
      (reaper as { unref?: () => void }).unref?.();
      child.once('exit', () => clearTimeout(reaper));
    }
  }

  private fault(kind: ShadowFault['kind'], detail: string): void {
    // The epoch current when the fault happened (evidence-epoch.ts), so the status counts child exits per epoch.
    const epoch_id = readEpochRaw(this.o.dir)?.epoch_id;
    const fault: ShadowFault = { ts: new Date(this.o.now()).toISOString(), kind, detail, ...(epoch_id ? { epoch_id } : {}) };
    try { (this.o.recordFault ?? ((f: ShadowFault) => appendFault(this.o.dir, f)))(fault); } catch { /* disk */ }
  }

  private disable(reason: string, detail: string, record = true): void {
    if (this.disabledReason) return;
    this.disabledReason = reason;
    if (record) this.fault(reason === 'privacy_diverged' ? 'privacy_pause' : 'mirroring_disabled', `${reason}: ${detail}`);
    this.settling = !!this.o.settle; // set before the settle runs: its final handoff may owe what it could not record
    const settled = this.o.settle?.(); // every send is refused from here; a read-back still running records its sample lost before the input ends
    const end = (): void => { this.settling = false; this.stop(); };
    if (settled) void settled.then(end, end); else end();
  }

  private start(): void {
    const [command, ...args] = this.o.argv;
    let errFd: number | null = null;
    try {
      errFd = openSync(join(this.o.dir, 'child.log'), 'a', 0o600);
      const session = randomBytes(8).toString('hex');
      const child = (this.o.spawn ?? (defaultSpawn as unknown as NonNullable<ShadowSupervisorOptions['spawn']>))(command, args, {
        stdio: ['pipe', 'pipe', errFd],
        detached: false,
        env: { ...process.env, GBRAIN_SHADOW_CHILD: '1', GBRAIN_SHADOW_SESSION: session },
      });
      this.child = child;
      this.stdinRef = child.stdin as never;
      this.dropStaged(); this.flight.clear(); this.flightBytes = 0; this.sampleBytes = 0; this.controlBytes = 0; this.smallBytes = 0; // the pipe of an earlier child is gone with it: its unfired callbacks must not count against the new one
      this.oweDirty = false; this.markerStray = false; this.session = session; this.tokens.clear(); this.acceptedWeight = 0; this.acceptedQualifying = 0; this.owedWritten = ''; this.childExited = false; this.closedRecord = false;
      liveSupervisors.add(this); watchProcessExit();
      this.controlBuffer = '';
      this.lastHeartbeat = this.spawnedAt = this.o.now();
      child.unref();
      const stdin = child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null;
      stdin?.on('error', () => { /* EPIPE: the exit handler restarts */ });
      (stdin as { unref?: () => void } | null)?.unref?.();
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => this.onControl(chunk, child));
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      child.on('error', (error) => { this.fault('spawn_failed', error instanceof Error ? error.name : 'unknown'); this.onExit(child, null, 'error'); });
      child.on('exit', (code, signal) => this.onExit(child, code, signal));
      this.armWatchdog();
      try { this.o.onStart?.(); } catch { /* best effort */ }
    } catch (error) {
      this.child = null;
      this.fault('spawn_failed', error instanceof Error ? error.name : 'unknown');
      this.onExit(null, null, 'spawn_failed');
    } finally {
      if (errFd !== null) { try { closeSync(errFd); } catch { /* the child holds its own copy */ } }
    }
  }

  private onControl(chunk: string, from: ChildProcess): void {
    if (from !== this.child) return; // a child that was replaced or stopped speaks to nobody
    this.controlBuffer += chunk;
    let nl: number;
    while ((nl = this.controlBuffer.indexOf('\n')) >= 0) {
      const line = this.controlBuffer.slice(0, nl);
      this.controlBuffer = this.controlBuffer.slice(nl + 1);
      let msg: { t?: string; reason?: string; relation?: string; id?: number; kind?: string; session?: string; ok?: boolean; value?: unknown; error?: { code?: string; message?: string } };
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.t === 'hb') this.lastHeartbeat = this.o.now();
      else if (msg.t === 'resp' && typeof msg.id === 'number') {
        const err = msg.ok ? undefined : new Error(msg.error?.message ?? 'rpc failed') as Error & { code?: string }; if (err) err.code = msg.error?.code ?? 'rpc_failed'; this.settleRequest(msg.id, msg.value, err);
      }
      else if (msg.t === 'ask' && typeof msg.id === 'number' && msg.session === this.session) void this.answerAsk(msg as { id: number; kind: string }, from, this.session);
      else if (msg.t === 'dirty' && msg.relation) { try { this.o.onDirty?.(msg.relation); } catch { /* best effort */ } }
      else if (msg.t === 'pause') this.disable('privacy_diverged', msg.reason ?? 'child requested a pause');
    }
    // A `resp` line can carry thousands of digest entries; only a runaway partial line is dropped.
    if (this.controlBuffer.length > 16 * 1024 * 1024) this.controlBuffer = '';
  }

  /** Answers one `ask` line: the handler's value, or its error code. A refused write is the child's timeout. */
  private async answerAsk(ask: { id: number; kind: string }, from: ChildProcess, session: string): Promise<void> {
    let line: Record<string, unknown>;
    try {
      if (!this.o.onAsk) throw Object.assign(new Error('no handler'), { code: 'unsupported' });
      // This callback runs in the context of whichever request spawned the child (its stdout listener was made there): a cancelled request's
      // signal and a preparation's read deadline must not reach a later ask. Each ask gets a signal and a deadline of its own.
      const onAsk = this.o.onAsk;
      line = { t: 'answer', id: ask.id, session, ok: true, value: await withoutReadDeadline(() => withRequestSignal(AbortSignal.timeout(ASK_DEADLINE_MS), () => onAsk(ask))) };
    } catch (error) {
      line = { t: 'answer', id: ask.id, session, ok: false, error: { code: askCode(error) } }; // a code from the allowlist, never an exception message
    }
    if (this.child !== from || this.session !== session) return; // the asking child is gone or replaced: its answer is dropped, never sent to a successor
    try { this.send(JSON.stringify(line) + '\n'); } catch { /* the child times out */ }
  }

  private onExit(child: ChildProcess | null, code: number | null, signal: string | null): void {
    if (child && this.child !== child) return;
    if (child && (this.acceptedWeight > 0 || this.markerStray)) this.writeOwedRecord(false, true); // durable before anything about this session is reset (or kept, marked and retried): the next owner worker settles what the dead child never did
    this.dropStaged(); this.oweDirty = false; // nothing queued is left for a flush to write: the exit-time record (written or kept) already states everything accepted
    this.child = null; if (this.kept.size === 0) liveSupervisors.delete(this);
    this.clearWatchdog();
    this.rejectRequests('child_unavailable');
    if (this.disabledReason) return;
    const now = this.o.now();
    if (code === SHADOW_CHILD_EXIT_OPEN_TIMEOUT) { // the child gave up on opening its store: another child would repeat the same open, so mirroring stops (the store is kept)
      this.disable('store_open_timeout', `the child's store open had not finished ${now - this.spawnedAt} ms after it started (deadline ${SHADOW_CHILD_OPEN_DEADLINE_MS} ms)`);
      return;
    }
    this.fault('child_exit', `code=${code ?? 'none'} signal=${signal ?? 'none'}`);
    this.exits = [...this.exits.filter((t) => now - t < this.o.restartWindowMs), now];
    if (this.exits.length >= this.o.maxRestarts) {
      this.disable('restart_budget_spent', `${this.exits.length} child exits within ${Math.round(this.o.restartWindowMs / 60_000)} minutes`);
      return;
    }
    if (child && now - this.spawnedAt >= this.o.healthyMs) this.backoffMs = this.o.minBackoffMs; // a real child ran long enough: one crash after days is not a crash loop (a launch that failed has no child and no run time)
    this.nextSpawnAt = now + this.backoffMs;
    this.backoffMs = Math.min(this.o.maxBackoffMs, this.backoffMs * 2);
  }

  private armWatchdog(): void {
    this.clearWatchdog();
    const every = Math.max(250, Math.min(5_000, Math.floor(this.o.hangMs / 4)));
    this.watchdog = setInterval(() => this.checkHang(), every);
    (this.watchdog as { unref?: () => void }).unref?.();
  }

  /** Kills a child that sent no heartbeat within hangMs. Public for tests. */
  checkHang(): void {
    const child = this.child;
    if (!child || this.o.now() - this.lastHeartbeat < this.o.hangMs) return;
    this.fault('child_hung', `no heartbeat for ${Math.round((this.o.now() - this.lastHeartbeat) / 1000)}s`);
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    this.onExit(child, null, 'SIGKILL');
  }

  private clearWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }
}
