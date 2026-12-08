/**
 * Reconcile (shadow follow, plan PR 1): compares the Rust store with the primary and repairs what differs.
 *
 * One pass walks the seeded relations in sort-key order, cutting each into intervals of 500 rows. Every interval is read
 * from the primary in its own short read-only transaction (read-pool.ts), with the pass's pause between intervals, and
 * nothing is held open while the pass talks to the Rust store. An interval's digest (follow-digest.ts) is compared with
 * the store's; for an interval that differs the pass lists the store's entries, counts the rows that are changed,
 * missing or extra, and rewrites the interval (`replaceInterval`). The generation is taken just before each interval's
 * read, so a row the follower wrote after that read is neither counted nor overwritten. The intervals of a pass are
 * therefore not one snapshot: consistency across them rests on those generations.
 *
 * A repaired row is a follower miss when the coverage watermark was valid at the pass start: the follower claimed
 * coverage and was wrong. A pass that repaired everything restores the watermark by naming the time it started; the
 * child settles only the obligations older than that (follow-child.ts). A relation whose rewrite displaced rows
 * (the store moved a row off a natural key another row took) is marked dirty for another pass and is not restored by
 * this one. The owner-only held flag is a catalog comment no row shows: a pass over `owner_only_marks` or `sources` reads it
 * and, when the store does not hold yet, holds it and counts one repaired row of `owner_only_marks`. A login whose reads of
 * a table row-level security limits leaves that relation unrepaired, with the pass unverified and the child told it is
 * dirty (`owner_only_marks_unreadable` for the marks, `reads_limited` for any other relation): what it cannot see is not
 * proof of a delete. Every relation's interval reads its rows in the same statement as that test.
 * The `facts` rows an interval repairs (changed or missing in the store) are fingerprint-checked as the follower
 * checks the rows it applies, into the same epoch counts, before the interval is rewritten; a failed check leaves the
 * interval for the next pass (a resume point stays at or before it) and restores no coverage. Not done: reconcile
 * cannot see drift that begins on the Rust side after an import (the digests it compares are the ones the store was
 * given).
 *
 * A full pass saves its progress (`reconcile/progress.json`) after every interval. A process that closes in the middle
 * of one records no pass (closing is not a failed pass) and leaves the progress; the next process's first check resumes
 * it only under the same follower continuity (follow-child.ts: an unbroken run of owner sessions, each confirmed to
 * continue the one before it), so a brain served only in short sessions still completes full passes. A stopped pass
 * that repaired rows or found misses goes on record at once; if that record cannot be appended, its resume point holds
 * it, status and writer coverage count it (follow-status.ts `unrecordedStoppedPass`), and the next full pass that does
 * not continue it puts it on record before removing it.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { quoteIdent, type DigestPlan, type KeysetRow } from '../core/persistence/graduation-digest.ts';
import type { SeedEntry, SeedFollowResult, SeedIntervalDigest, SeedPlan, SeedRelationPlan } from '../core/rust-engine/store.ts';
import { hasFingerprintFunctions, probeOnPrimary, sqlFingerprints } from './fingerprints.ts';
import { appendPass, NIGHTLY_MS, progressPath, readFollowerFile, readPasses, unrecordedStoppedPass, type PassRecord, type Watermark } from './follow-status.ts';
import { intervalDigest, rowDigest, sortKey, sortKeyUnsupported } from './follow-digest.ts';
import { closureMarkRow, nextGeneration, type ShadowFollower } from './follower.ts';
import { primaryTables } from './seed-gaps.ts';
import { ACTIVE_REFRESH_STATES_SQL } from '../core/persistence/worktree-refresh-schema.ts';
import type { ReadSource } from './read-pool.ts';
import { marksUnreadableInSnapshot, primaryOwnerOnlyHeld, readMarksGuarded, readSeedRecord, relationRead } from './seed.ts';
import { readRelationGuarded, readRelationMax, relationReadsLimited, relationTables } from './seed-reads.ts';
import { readEpochRaw } from './evidence-epoch.ts';

export const RECONCILE_INTERVAL_ROWS = 500;
/** One interval's repair: rows changed, missing or extra; rows displaced; a failed fact check; the closure mark it kept. */
interface IntervalResult { repaired: number; displaced: number; fingerprintError?: string; closure?: { stored: number; at: number } }
const ENTRY_PAGE = 5000;
const INVALID_RETRY_MS = 3_600_000;
const DEBOUNCE_MS = 2_000;
/** How long a close waits for the dirty repairs it still owes (`drainThenStop`); a store that is slower leaves them owed to the next session. */
export const DRAIN_AT_CLOSE_MS = 2_000;
/** A PGLite close's drain starts a primary read only when the slowest read of that drain so far, plus this, fits before its bound. */
export const READ_FIT_MARGIN_MS = 100;
/** The retry of a dirty pass whose fact check failed: first after the debounce, then doubling, at most every 15 minutes. */
const FACT_RETRY_MS = { first: DEBOUNCE_MS, max: 15 * 60_000 };
const TICK_MS = 15 * 60_000;
/** The wait after a pass found no child or timed out at a barrier call: first 1 s, doubling, at most 60 s (the supervisor's own restart backoff). */
const CHILD_WAIT = { first: 1_000, max: 60_000 };
/** The barrier calls (`state`, `seedPlan`, the watermark restore) wait 30 s plus 250 ms per request the child has queued, at most 300 s. */
const BARRIER_MS = { base: 30_000, perQueued: 250, max: 300_000 };

/** The child is gone or cannot serve at all: no child, a restart in progress, or no Rust addon. */
const childGone = (error: unknown): boolean => {
  const e = error as { code?: string; message?: string } | null;
  return e?.message === 'child_unavailable' || e?.message === 'addon_unavailable' || e?.code === 'addon_unavailable';
};

/**
 * An interval the store refused because its page was deleted after the interval was read is read again, this many more
 * times (four writes in all), each time under a new generation. Any other error, and the last refusal, ends the pass.
 */
export const REPLACE_RETRIES = 3;
/**
 * A full pass that did not end clean (`retryEligible`) is tried again after `first`, then twice as long each time in a
 * row, never longer than `max`: the cause is usually a one-off (a page deleted mid-repair), and a store that is really
 * broken is not hammered. The delay counts from the end of the failed pass. The hourly check and the tick stay behind it.
 */
export const FULL_RETRY_MS = { first: 60_000, max: 900_000 };

/**
 * What the pass's last step, the watermark restore, came to: not asked for, not asked for because a write invalidated the
 * whole watermark during the pass (`invalidated`), the call failed, the child answered invalid, or valid.
 */
export type RestoreOutcome = 'skipped' | 'invalidated' | 'failed' | 'invalid' | 'valid';

/**
 * Whether a full pass that has ended should be tried again soon. Decided from its outcome: an error in its record (a
 * failed repair, allocator check, probe or refresh count), a restore that failed, a restore the child acknowledged as
 * invalid, or a write that invalidated the whole watermark during the pass (a retry cannot be refused for that cause
 * forever, only while writes keep arriving). A stopped pass is not a failed one, and a restore that was never asked for
 * because a key cannot be verified is left to the hourly check. Which errors block the restore is not decided here.
 */
export function retryEligible(rec: Pick<PassRecord, 'kind' | 'error'>, restored: RestoreOutcome): boolean {
  if (rec.kind !== 'full' || rec.error === 'stopped') return false;
  return rec.error !== undefined || restored === 'failed' || restored === 'invalid' || restored === 'invalidated';
}

/**
 * True when `ms` has passed since `at`. A time that cannot be read, or one in the future (the clock was set back, or the
 * file was written by a host whose clock ran ahead), counts as passed: a doubt about age runs the pass, never skips it.
 */
export function elapsed(at: string | undefined, ms: number, now = Date.now()): boolean {
  if (at === undefined) return true;
  const age = now - Date.parse(at);
  return !Number.isFinite(age) || age < 0 || age >= ms;
}

/**
 * The one rule for "a full pass is due", shared by the first check and the 15-minute tick: by age, or because the
 * last full pass was stopped (it did not finish, so the next one is due whatever its age).
 */
export const fullPassDue = (lastFull: PassRecord | undefined, now = Date.now()): boolean => lastFull?.error === 'stopped' || elapsed(lastFull?.finished_at, NIGHTLY_MS, now);
/**
 * A process that has run this long after it started checks whether its watermark needs a full pass. Short: an MCP
 * client keeps a stdio serve session for seconds, and a pass that cannot finish in one resumes in the next.
 */
export const FIRST_CHECK_MS = 5_000;

export interface ReconcilerOptions {
  dir: string;
  reads: ReadSource;
  rpc: <T>(method: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  /** The serving follower, when this process has one: a pass waits for it to drain and reads its invalidations. */
  follower?: ShadowFollower | null;
  /** Rows per interval; tests make it small to walk several intervals. */
  intervalRows?: number;
  /**
   * Awaited before the first check: the serving process's seal confirmation (seal.ts), so the check sees its outcome.
   * A `doubt` (a confirmation the child may hold that no acknowledged revoke withdrew) makes the first check withdraw it
   * and run a fresh full pass, never one resumed from before.
   */
  ready?: () => Promise<{ doubt: string | null } | void>;
  /**
   * Reads the basis (seal.ts `readBasis`): the database's counters, just before a fresh full pass starts. Null, or an
   * error, means that pass leaves no verified point (the close does not seal).
   */
  basis?: () => Promise<string | null>;
  /** Hands over a full pass's basis once its watermark restore was acknowledged: the session's verified point. */
  onBasis?: (token: string) => void;
  /** The retry delay after a dirty pass's failed fact check (`FACT_RETRY_MS`); tests make it small. */
  retryMs?: { first: number; max: number };
}

/** What the child's `state` call answers: the watermark, and the continuity a half-done pass may resume under. */
type StateReply = Watermark & { continuity?: string | null };

/** A full pass in progress, saved after each interval so a later process with the same continuity can finish it. */
interface PassProgress {
  version: 1;
  id: string;
  started_at: string;
  pass_start: number;
  valid_at_start: boolean;
  continuity: string;
  seed_id: string | null;
  epoch_id: string | null;
  verified: boolean;
  settled: string[];
  maxima: Record<string, string>;
  repaired_rows: number;
  repaired_by_relation: Record<string, number>;
  follower_misses: number;
  /** Relations walked to the end. */
  done: string[];
  /** Where the relation being walked continues: the next interval's lower bound, the last key read, rows displaced so far. */
  cursor: { relation: string; lo: string; after: string[]; displaced: number } | null;
  /** The basis read before the pass started (seal.ts `readBasis`); absent in a point an older build wrote: no basis. */
  db_at?: string | null;
  /** Rows were displaced in this pass so far (restore_displaced). Absent in a point an older build wrote: that point is not continued. */
  displaced?: boolean;
  /**
   * Present when this pass could not read a relation in full (the owner-only marks, or a table row-level security limits):
   * whether it is verified apart from it. That relation is never done then, so a resumed pass reads it again and is
   * verified when that read is clean and this is true.
   */
  verified_without_marks?: boolean;
  /**
   * Every relation was walked, and only the closing checks and the watermark restore are left (set when a close arrives
   * while the restore is pending). A resumed pass keeps it. Absent in a point an older build wrote, and in one stopped
   * mid-walk: such a point is continued as before and never counts as a finished walk.
   */
  walk_complete?: true;
}


function readProgress(dir: string): PassProgress | null {
  // silent-read-ok: a missing or torn progress file only means the next full pass starts from the beginning.
  try { const p = JSON.parse(readFileSync(progressPath(dir), 'utf8')) as PassProgress; return p?.version === 1 ? p : null; } catch { return null; }
}

function writeProgress(dir: string, p: PassProgress): boolean {
  try {
    mkdirSync(join(dir, 'reconcile'), { recursive: true, mode: 0o700 });
    const tmp = `${progressPath(dir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(p) + '\n', { mode: 0o600 });
    renameSync(tmp, progressPath(dir));
    return true;
  } catch { return false; } // silent-read-ok: false tells the caller the resume point is not saved; a pass that repaired rows then records them another way
}

function clearProgress(dir: string): void {
  try { rmSync(progressPath(dir), { force: true }); } catch { /* the next pass checks the continuity anyway */ }
}

/** Postgres refused a read for want of a privilege (SQLSTATE 42501): the login's reads of that table are limited. */
const permissionDenied = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === '42501';

const unref = (timer: unknown): void => { (timer as { unref?: () => void }).unref?.(); };
const pause = (ms: number): Promise<void> => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** A PGLite close drain's read budget: the bound, the slowest read so far, and whether a read was skipped for not fitting. */
type ReadFit = { deadline: number; slowest: number; skipped: boolean };

export class Reconciler {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dirty = new Set<string>();
  /** Dirty passes queued or running: the debounce timer takes `dirty` before it queues its pass, so the set alone does not say one is owed. */
  private dirtyPasses = 0;
  /** Whether the primary has the fact fingerprint functions; read once, at the first repaired fact. */
  private fingerprintFunctions?: boolean;
  /** Fingerprint checks of repaired fact rows that failed (the store or the primary refused); a pass with one restores no coverage. */
  private factCheckFailures = 0;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  /** The pending retry of relations whose dirty pass failed its fact check, and how many retries in a row failed it. */
  private retry: ReturnType<typeof setTimeout> | null = null;
  private factRetries = 0;
  private nightly: ReturnType<typeof setInterval> | null = null;
  private firstCheck: ReturnType<typeof setTimeout> | null = null;
  /** The one pending retry of a full pass that did not end clean, and the run of failures it follows. */
  private fullRetry: ReturnType<typeof setTimeout> | null = null;
  private fullFailures = 0;
  /** Whole full passes queued or running (not counting a pass for named relations): a retry is set only by the last of them. */
  private fullQueued = 0;
  private stopped = false;
  /** The wait after a pass found no child (or its barrier call timed out): no pass starts until it fires; the dirty relations stay owed. */
  private childWait: ReturnType<typeof setTimeout> | null = null;
  /** How many waits in a row; a pass that ends without arming a wait sets it to 0, so a call after `state` that keeps timing out keeps doubling it. */
  private childFailures = 0;
  /** Passes that are waiting for `childWait` to fire. */
  private readonly waiting: Array<() => void> = [];
  /** A dirty pass is queued and has not started: at most one is, and it reads the dirty set when it starts. */
  private dirtyQueued = false;
  /** A seal confirmation the child may hold that no revoke was acknowledged for (seal.ts), until a check withdraws it. */
  private doubt: string | null = null;
  /** The basis of the resumable full pass in progress (or stopped, its resume point kept): what a close seals with. */
  private progressBasis: string | null = null;

  constructor(private readonly o: ReconcilerOptions) {}

  /**
   * Runs one pass after any pass already running. Never rejects: failures are in the record's `error`. `resume` lets a
   * full pass continue the one a closed process left half done (same continuity, seed and evidence epoch).
   */
  run(kind: 'full' | 'dirty', relations?: string[], o: { resume?: boolean; fromDirty?: boolean } = {}): Promise<PassRecord> {
    const whole = kind === 'full' && !relations;
    if (whole) { this.fullQueued++; this.clearFullRetry(); } // a full pass queued for any reason takes the pending retry over
    const next = this.chain.then(() => this.pass(kind, relations, o.resume === true, o.fromDirty === true)).finally(() => { if (whole) this.fullQueued--; });
    this.chain = next.catch(() => undefined);
    if (kind === 'dirty') { this.dirtyPasses++; void next.then(() => { this.dirtyPasses--; }, () => { this.dirtyPasses--; }); }
    return next;
  }

  /** Waits, at most `ms`, for the passes queued so far to end (after `stop()` one ends at its next read). */
  async idle(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.chain, new Promise((resolve) => { timer = setTimeout(resolve, ms); unref(timer); })]);
    if (timer) clearTimeout(timer);
  }

  /** A relation the follower could not describe: repair it soon (debounced). */
  markDirty(relation: string): void {
    this.dirty.add(relation);
    if (this.debounce) return;
    this.debounce = setTimeout(() => { this.debounce = null; this.runDirty(); }, DEBOUNCE_MS);
    unref(this.debounce);
  }

  /**
   * Queues one dirty pass for the relations marked so far, which it reads when it starts; nothing when one is already queued
   * (it takes what is marked by then), when nothing is marked, or while a pass waits for the child (the wait's timer calls this).
   */
  private runDirty(): void {
    if (this.dirty.size === 0 || this.dirtyQueued || this.childWait) return;
    this.dirtyQueued = true;
    void this.run('dirty', undefined, { fromDirty: true });
  }

  /** Reads the dirty set as a dirty pass starts. */
  private takeDirty(): string[] {
    this.dirtyQueued = false;
    const relations = [...this.dirty];
    this.dirty.clear();
    return relations;
  }

  /** Starts the wait after a pass found no child, or timed out at a barrier call: 1 s, then doubling, at most 60 s. */
  private waitForChild(): void {
    if (this.stopped || this.childWait) return;
    const delay = Math.min(CHILD_WAIT.first * 2 ** Math.min(this.childFailures, 30), CHILD_WAIT.max);
    this.childFailures++;
    this.childWait = setTimeout(() => {
      this.childWait = null;
      for (const wake of this.waiting.splice(0)) wake();
      this.runDirty();
    }, delay);
    unref(this.childWait);
  }

  /** Resolves true when it had to wait for the child's wait to end. */
  private async untilChildWait(): Promise<boolean> {
    if (!this.childWait) return false;
    await new Promise<void>((resolve) => { this.waiting.push(resolve); });
    return true;
  }

  /** A barrier call: its timeout grows with the child's queue, and a timeout means a busy child, so the next pass waits. */
  private async barrier<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const depth = readFollowerFile(this.o.dir)?.queue_depth;
    const ms = typeof depth === 'number' && Number.isFinite(depth) && depth > 0 ? Math.min(BARRIER_MS.base + BARRIER_MS.perQueued * depth, BARRIER_MS.max) : BARRIER_MS.base;
    try { return await this.o.rpc<T>(method, args, ms); } catch (error) {
      if ((error as Error | null)?.message === 'timeout') this.waitForChild();
      throw error;
    }
  }

  /**
   * Queues the relations of a dirty pass whose fact check failed for another pass, so a transient failure restores
   * coverage without waiting for the next write or full pass. The delay doubles with each failure in a row, up to its
   * cap, so a store that keeps refusing is retried a few times an hour, never in a loop.
   */
  private retryAfterFactFailure(relations: string[]): void {
    for (const relation of relations) this.dirty.add(relation);
    if (this.stopped || this.retry) return;
    const { first, max } = this.o.retryMs ?? FACT_RETRY_MS;
    const delay = Math.min(first * 2 ** Math.min(this.factRetries, 30), max);
    this.factRetries++;
    this.retry = setTimeout(() => { this.retry = null; this.runDirty(); }, delay);
    unref(this.retry);
  }

  /**
   * A full pass when one has not run for 24 h, or an hour after the last pass while the watermark is invalid; and one
   * FIRST_CHECK_MS after start when the watermark is invalid then (once a seal is confirmed or refused), a pass is
   * left half done, or the last full pass is 24 h old. A confirmation left in doubt makes both run a fresh full pass
   * after withdrawing it (`checkedFull`). A command that exits sooner never runs it.
   */
  startNightly(): void {
    if (this.nightly) return;
    this.nightly = setInterval(() => { void this.tick(); }, TICK_MS);
    this.firstCheck = setTimeout(() => { void this.firstRun(); }, FIRST_CHECK_MS);
    unref(this.nightly);
    unref(this.firstCheck);
  }

  private async firstRun(): Promise<void> {
    try {
      const confirmed = await this.o.ready?.();
      if (confirmed?.doubt) this.doubt = confirmed.doubt;
      if (this.stopped) return;
      const w = await this.o.rpc<StateReply>('state', {}, 10_000);
      const lastFull = readPasses(this.o.dir).filter((p) => p.kind === 'full').at(-1);
      const due = this.doubt !== null || !w.valid || readProgress(this.o.dir) !== null || fullPassDue(lastFull);
      if (due && !this.stopped) await this.checkedFull(true);
    } catch { /* the nightly tick tries again */ } // silent-read-ok: no pass runs, so the watermark stays as it was (invalid until a full pass, or in doubt until a check withdraws it) and the nightly tick retries
  }

  /**
   * The full pass of a check. A confirmation left in doubt is withdrawn first (`revokeSeal`): the child is then invalid
   * with a full obligation that only a pass starting after it settles, under a new continuity. And the pass is fresh: a
   * resume point written under the continuity that confirmation failed to prove is never continued (it would skip what
   * it had already walked). A withdrawal that fails runs no pass and keeps the doubt for the next tick.
   */
  private async checkedFull(resume: boolean): Promise<void> {
    if (this.doubt !== null) {
      await this.o.rpc('revokeSeal', { reason: this.doubt }, 10_000);
      this.doubt = null;
      resume = false;
      // The withdrawal's obligation is settled only by a pass that starts after it, never in the same millisecond.
      const at = Date.now();
      while (Date.now() <= at) await pause(1);
    }
    await this.run('full', undefined, { resume });
  }

  /**
   * The close's last repair, then `stop()`. Waits at most `ms` in all, and only when a dirty repair is owed: relations still
   * waiting on the debounce (cancelled and coalesced into ONE final pass, queued after what is running, never alongside it) or
   * a dirty pass already queued or running (its set is empty already). With nothing owed it just stops, so a quiet close
   * costs nothing. On the deadline `stop()` ends the pass at its next read, keeping its progress; the relation stays owed to
   * the child (its obligation is kept until a pass starting after it settles it), so the next session repairs it. A drain that
   * ends on its deadline with relations coalesced also appends an `exit_cap` pass record naming them (`recordExitCap`). Returns whether it ended on the deadline: the pass is then
   * blocked on a store call, and the caller must not wait for it again (only `stop()` ends it), or the close takes the bound twice.
   * `fitReads` (a PGLite close): PGLite cannot cut short a primary read it has admitted, and the close waits for that read
   * before it lets go of the database. So a read starts only when the slowest read of this drain so far, plus
   * READ_FIT_MARGIN_MS, fits before the bound; one that does not fit stops the drain there, as the bound would (the rest
   * stays owed, `exit_cap` names the relations this close took, and it returns true, so no seal is written). Known limit:
   * a read slower than every read before it in the drain (the first read has none before it) can still run past the bound.
   */
  async drainThenStop(ms: number, o: { fitReads?: boolean } = {}): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let capped = false;
    try {
      if (this.stopped) return false;
      if (this.debounce) clearTimeout(this.debounce);
      this.debounce = null;
      const relations = [...this.dirty];
      this.dirty.clear();
      if (relations.length === 0 && this.dirtyPasses === 0) return false;
      // No budget left: start no pass (its first primary read cannot be cut short). What it took stays owed, as on the deadline.
      if (ms <= 0) {
        if (relations.length > 0) this.recordExitCap(relations);
        return true;
      }
      const fit: ReadFit | null = o.fitReads === true ? (this.readFit = { deadline: Date.now() + ms, slowest: 0, skipped: false }) : null;
      const owed = relations.length > 0 ? this.run('dirty', relations) : this.chain;
      const outcome = await Promise.race([owed, new Promise<'cap'>((resolve) => { timer = setTimeout(() => resolve('cap'), ms); unref(timer); })]);
      capped = outcome === 'cap' || fit?.skipped === true;
      if (capped && relations.length > 0) this.recordExitCap(relations);
      return capped;
    } finally {
      if (timer) clearTimeout(timer);
      this.stop();
    }
  }

  /**
   * The line the close leaves when its drain hit the bound: a dirty pass with `error: 'exit_cap'` that names the relations
   * still owed (`unreconciled`). The same record PR 10623's `drainDirty` writes: same fields, same order, same values.
   * Only the relations this close took from the dirty set are named; a dirty pass already running (its set empty) is not.
   * Its id is new, so the pass log is not read to check it (`fresh`): that read grows with the log and the close has no time for it.
   */
  private recordExitCap(relations: string[]): void {
    const at = new Date().toISOString();
    const rec: PassRecord = { id: `pass-${at.replace(/[-:.]/g, '')}-${randomUUID().slice(0, 4)}`, kind: 'dirty', started_at: at, finished_at: at, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, error: 'exit_cap', unreconciled: relations };
    try { appendPass(this.o.dir, rec, { fresh: true }); } catch { /* a full disk loses the record; the next session's full obligation repairs the relation anyway */ } // silent-read-ok: the record only names the relations; the obligation the child keeps is what makes the next session repair them
  }

  /**
   * A closing process's exit step as PR 10623 built it. The close no longer calls it: attach.ts runs `drainThenStop` once instead,
   * and this stays with its unit tests. It runs before `stop()`. A short command exits before the debounce above fires,
   * so the relations the follower marked dirty would wait for the next full pass, and that pass would then find them
   * repaired-not-clean: this runs their dirty pass now, after any pass already running, and gives up at `capMs`. At the
   * cap it stops the reconciler (the pass ends at its next read) and appends an `exit_cap` record naming the relations
   * it left. It never restores coverage by itself: a dirty pass settles only its relations and moves no verified point,
   * so the close still refuses a seal over this process's writes (`writes_since_verified`, attach.ts) and the next
   * session owes a full pass. With nothing dirty it does nothing and adds no time.
   */
  async drainDirty(capMs: number): Promise<{ relations: string[]; capped: boolean }> {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    const relations = [...this.dirty];
    this.dirty.clear();
    if (this.stopped || relations.length === 0) return { relations, capped: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<'cap'>((resolve) => { timer = setTimeout(() => resolve('cap'), capMs); });
    const outcome = await Promise.race([this.run('dirty', relations), cap]);
    clearTimeout(timer);
    if (outcome !== 'cap') return { relations, capped: false };
    this.stop();
    const at = new Date().toISOString();
    const rec: PassRecord = { id: `pass-${at.replace(/[-:.]/g, '')}-${randomUUID().slice(0, 4)}`, kind: 'dirty', started_at: at, finished_at: at, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, error: 'exit_cap', unreconciled: relations };
    try { appendPass(this.o.dir, rec); } catch { /* a full disk loses the record; the close still refuses the seal */ } // silent-read-ok: the record only names the relations; the refused seal is what makes the next session repair them
    return { relations, capped: true };
  }

  stop(): void {
    this.stopped = true; // a pass in flight ends at its next read, so it cannot reopen what the caller is closing
    if (this.nightly) clearInterval(this.nightly);
    if (this.debounce) clearTimeout(this.debounce);
    if (this.retry) clearTimeout(this.retry);
    if (this.firstCheck) clearTimeout(this.firstCheck);
    if (this.childWait) clearTimeout(this.childWait);
    this.nightly = this.debounce = this.retry = this.firstCheck = this.childWait = null;
    this.clearFullRetry();
    for (const wake of this.waiting.splice(0)) wake(); // a pass waiting for the child ends as stopped
  }

  private clearFullRetry(): void {
    if (this.fullRetry) clearTimeout(this.fullRetry);
    this.fullRetry = null;
  }

  /**
   * After a full pass: a clean one ends the run of failures; one that is `retryEligible` sets the one retry timer. Only a
   * process that serves for a long time (`startNightly`) has a timer; a one-shot caller never does. Queuing any full pass
   * (`run`) clears the timer, and a pass that ends while another full pass is queued behind it (`fullQueued` counts the
   * pass itself) sets none, so the timer never fires over a full pass that is queued or running: the last pass sets the
   * next retry from its own outcome.
   */
  private planFullRetry(eligible: boolean): void {
    if (!eligible) { this.fullFailures = 0; return; }
    this.fullFailures++;
    if (this.stopped || !this.nightly || this.fullQueued > 1) return;
    this.clearFullRetry();
    const delay = Math.min(FULL_RETRY_MS.max, FULL_RETRY_MS.first * 2 ** (this.fullFailures - 1));
    this.fullRetry = setTimeout(() => {
      this.fullRetry = null;
      if (this.stopped) return;
      // Fresh, not resumed: a failed pass removes its resume point, so there is nothing to continue.
      void this.checkedFull(false).catch(() => undefined); // silent-read-ok: a withdrawal that failed keeps the doubt, and the 15-minute tick runs the pass
    }, delay);
    unref(this.fullRetry);
  }

  /** Set by a drain with `fitReads`: its bound, the slowest read it has timed, and whether it skipped a read that did not fit. */
  private readFit: ReadFit | null = null;

  private readonly read: ReadSource['read'] = (fn, opts) => {
    if (this.stopped) return Promise.reject(new Error('reconciler stopped'));
    const fit = this.readFit;
    if (!fit) return this.o.reads.read(fn, opts);
    // A read that would not end before the drain's bound is not started: the drain stops here, keeping its progress.
    if (Date.now() + fit.slowest + READ_FIT_MARGIN_MS > fit.deadline) { fit.skipped = true; this.stop(); return Promise.reject(new Error('reconciler stopped')); }
    const started = Date.now();
    return this.o.reads.read(fn, opts).finally(() => { fit.slowest = Math.max(fit.slowest, Date.now() - started); });
  };

  private async tick(): Promise<void> {
    try {
      const passes = readPasses(this.o.dir);
      const lastFull = passes.filter((p) => p.kind === 'full').at(-1);
      const last = passes.at(-1);
      let due = this.doubt !== null || fullPassDue(lastFull);
      if (!due && last && elapsed(last.finished_at, INVALID_RETRY_MS)) due = !(await this.o.rpc<Watermark>('state', {}, 10_000)).valid;
      if (due) await this.checkedFull(false);
    } catch { /* the next tick tries again */ }
  }

  private async pass(kind: 'full' | 'dirty', only?: string[], resume = false, fromDirty = false): Promise<PassRecord> {
    const startedAt = new Date().toISOString();
    const rec: PassRecord = { id: `pass-${startedAt.replace(/[-:.]/g, '')}-${randomUUID().slice(0, 4)}`, kind, started_at: startedAt, finished_at: startedAt, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0 };
    let verified = true;
    let displacedRows = false; // a rewrite moved rows aside: this pass cannot vouch for them (restore_displaced)
    // A relation (the marks, or a table row-level security limits) could not be read in full by this run. Kept apart from `verified`: a resumed pass reads that relation again.
    let relationUnread = false;
    // A relation that keeps an id counter was skipped, so its highest id is missing from the maxima: the store reads a missing maximum as an empty table.
    let maximumMissing = false;
    let repairFailed = false;
    let probeFailed = false;
    const factCheckFailuresAtStart = this.factCheckFailures;
    let passStart = Date.now();
    const settled: string[] = [];
    const resumable = kind === 'full' && !only;
    let progress: PassProgress | null = null;
    let lastCursor: PassProgress['cursor'] = null;
    let countsSaved = true;
    // Every relation was walked and only the restore is left: written into the resume point (`walk_complete`) when a close cuts the restore.
    let walkComplete = false;
    let saveCounts: () => boolean = () => false;
    // Whether this pass took the resume point on disk over (continued it, or put what it owed on record and removed it).
    // A pass that did not never removes it: it may be another pass's only record of a repair (`unrecordedStoppedPass`).
    let owns = false;
    // The counters this pass's state is proven from: read before it starts, so any write they do not hold is read by
    // the pass, and any write after moves them (seal.ts). A resumed pass keeps the basis of the pass it continues.
    let basis: string | null = null;
    // The process is closing: the pass ends as a stopped pass (below), never as a failed one. Used by the walk's catch and by
    // the restore, whose call a close can reject.
    const stoppedPass = (): PassRecord => {
      rec.error = 'stopped'; rec.finished_at = new Date().toISOString();
      // Rows this pass repaired are evidence the store had drifted, and the store now holds the repair: a pass that
      // reads them again finds nothing. So a stopped pass that saw any repair or miss goes on record at once, as a
      // stopped pass (not clean, so the clean streak ends, and counted by writer coverage), and its resume point is
      // removed only after that record landed. If the append fails, the resume point keeps the counts, which are
      // counted from there until a later pass puts them on record (`unrecordedStoppedPass`).
      // A stopped pass that saw nothing keeps only its resume point, and the next process finishes it.
      if (rec.repaired_rows > 0 || rec.follower_misses > 0) {
        let recorded = false;
        try { appendPass(this.o.dir, rec); recorded = true; } catch { /* kept in the resume point below */ } // silent-read-ok: the counts stay in the resume point, and the next full pass is due (a stopped pass did not finish)
        if (recorded) { if (owns) { clearProgress(this.o.dir); this.progressBasis = null; } } else if (resumable) this.keepCounts(rec, saveCounts);
        return rec;
      }
      if (resumable && saveCounts()) return rec;
      if (!countsSaved) {
        if (owns) { clearProgress(this.o.dir); this.progressBasis = null; }
        try { appendPass(this.o.dir, rec); } catch { /* a full disk loses the record */ } // silent-read-ok: nothing else can hold it; the next full pass is due anyway (the watermark was not restored)
      }
      return rec;
    };
    if (resumable) this.progressBasis = null;
    try {
      if (await this.untilChildWait() && this.stopped) throw new Error('reconciler stopped');
      if (fromDirty) only = this.takeDirty();
      await this.o.follower?.settle();
      const barrier = await this.barrier<StateReply>('state');
      const plan = await this.barrier<SeedPlan>('seedPlan');
      if (resumable && this.o.basis) { try { basis = await this.o.basis(); } catch { basis = null; } } // silent-read-ok: no basis only means this pass leaves no verified point, so the close does not seal
      passStart = Date.now();
      let validAtStart = barrier.valid && (this.o.follower?.lastInvalidatedAt ?? 0) < passStart;
      const tables = new Set(await this.read((_, query) => primaryTables(query)));
      const maxima: Record<string, string> = {};
      const done = new Set<string>();
      let cursor: PassProgress['cursor'] = null;
      if (resumable) {
        const continuity = typeof barrier.continuity === 'string' && barrier.continuity ? barrier.continuity : null;
        const seedId = readSeedRecord(this.o.dir)?.seed_id ?? null;
        const epochId = readEpochRaw(this.o.dir)?.epoch_id ?? null;
        const prior = resume && continuity ? readProgress(this.o.dir) : null;
        // A resume point whose pass is already in the log is left over from a finished pass whose removal failed: that
        // pass is never continued (it would be counted again with no new scan), and an unreadable log refuses it too.
        let finished = true;
        if (prior) { try { finished = readPasses(this.o.dir).some((p) => p.id === prior.id); } catch { finished = true; } } // silent-read-ok: an unreadable pass log refuses the resume (a fresh scan)
        if (prior && !finished && typeof prior.displaced === 'boolean' && prior.continuity === continuity && prior.seed_id === seedId && prior.epoch_id === epochId) {
          // The same pass, continued: its start (what its restore settles), its counts and where it stopped.
          Object.assign(rec, { id: prior.id, started_at: prior.started_at, repaired_rows: prior.repaired_rows, repaired_by_relation: { ...prior.repaired_by_relation }, follower_misses: prior.follower_misses });
          passStart = prior.pass_start; validAtStart = prior.valid_at_start; verified = typeof prior.verified_without_marks === 'boolean' ? prior.verified_without_marks : prior.verified;
          settled.push(...prior.settled); Object.assign(maxima, prior.maxima); displacedRows = prior.displaced === true;
          for (const relation of prior.done) done.add(relation);
          cursor = prior.cursor;
          lastCursor = prior.cursor;
          basis = typeof prior.db_at === 'string' ? prior.db_at : null;
          walkComplete = prior.walk_complete === true;
          owns = true;
        } else {
          // A resume point that is not continued but holds a repair or miss no record carries (its stopped record could
          // not be appended) is that pass's only evidence: it goes on record first, stamped now. A pass that cannot put
          // it there keeps the resume point and fails, named; nothing is dropped.
          let owed: PassRecord | null = null;
          try {
            owed = unrecordedStoppedPass(this.o.dir);
            if (owed) appendPass(this.o.dir, { ...owed, finished_at: new Date().toISOString() });
          } catch (error) {
            throw Object.assign(new Error(`a stopped pass's repair could not be put on record: ${error instanceof Error ? error.message.slice(0, 120) : 'failed'}`), { code: 'pending_repair_unrecorded' });
          }
          clearProgress(this.o.dir);
          owns = true;
        }
        if (continuity) {
          progress = {
            version: 1, id: rec.id, started_at: rec.started_at, pass_start: passStart, valid_at_start: validAtStart, continuity, seed_id: seedId, epoch_id: epochId,
            verified, settled, maxima, repaired_rows: 0, repaired_by_relation: {}, follower_misses: 0, done: [], cursor: null, db_at: basis,
          };
          this.progressBasis = basis;
        }
      }
      // `at` is where a resumed pass continues; it is always at or before the interval being walked, so a resume reads
      // that interval again. `countsSaved` is false from a repair until a save that holds it lands.
      const save = (at: PassProgress['cursor']): boolean => {
        lastCursor = at;
        if (!progress) return false;
        const ok = writeProgress(this.o.dir, { ...progress, verified: verified && !relationUnread, ...(relationUnread ? { verified_without_marks: verified } : {}), ...(walkComplete ? { walk_complete: true as const } : {}), displaced: displacedRows, settled: [...settled], maxima: { ...maxima }, repaired_rows: rec.repaired_rows, repaired_by_relation: { ...rec.repaired_by_relation }, follower_misses: rec.follower_misses, done: [...done], cursor: at });
        if (ok) countsSaved = true;
        return ok;
      };
      saveCounts = () => save(lastCursor);
      for (const rp of plan.relations) {
        if (only && !only.includes(rp.relation)) continue;
        if (done.has(rp.relation)) continue;
        if (!tables.has(rp.relation)) { settled.push(rp.relation); done.add(rp.relation); continue; }
        const read = await this.read((tx) => relationRead(tx, rp.relation, rp.key));
        if (sortKeyUnsupported(read.key)) { verified = false; done.add(rp.relation); save(null); continue; }
        // A login whose reads of a table row-level security limits sees only some of its rows: a row it cannot see would read
        // as deleted and be erased from the store. The pass leaves the relation as it is, is not verified, and says why
        // (`owner_only_marks_unreadable` for the marks, `reads_limited` for any other relation). The relation is not done: a
        // resumed pass reads it again, and a later dirty pass takes it with what else is dirty.
        // The child is told at once, so the coverage watermark does not stay valid over rows this pass could not verify:
        // the relation stays dirty there until a pass that reads it in full (this one resumed, or a later one) restores it.
        const marksRelation = rp.relation === 'owner_only_marks';
        const reason = marksRelation ? 'owner_only_marks_unreadable' : 'reads_limited';
        // The held flag is a catalog comment no row shows, so no digest above sees it: a pass over the marks or the sources
        // (a source made owner-only and open again in one transaction leaves only the flag) reads it too. A positive hold only
        // makes the copy stricter, so it is copied whether or not this login reads the relation's rows.
        const copyHold = async (): Promise<void> => {
          if (rp.relation !== 'owner_only_marks' && rp.relation !== 'sources') return;
          if (!await this.read((_, query) => primaryOwnerOnlyHeld(query)) || !await this.o.rpc<boolean>('holdOwnerOnly', {}, 30_000)) return;
          rec.repaired_rows += 1;
          rec.repaired_by_relation.owner_only_marks = (rec.repaired_by_relation.owner_only_marks ?? 0) + 1;
          if (validAtStart) rec.follower_misses += 1;
          countsSaved = false;
          save(lastCursor);
        };
        const [k] = read.key;
        const keepsMaximum = kind === 'full' && read.key.length === 1 && k!.name === 'id' && ['smallint', 'integer', 'bigint'].includes(k!.type);
        const unreadable = async (): Promise<void> => {
          relationUnread = true; maximumMissing ||= keepsMaximum; rec.error ??= reason; this.dirty.add(rp.relation); save(null);
          await copyHold(); // after the save: a close that rejects this read must not lose that the relation was left unread
          await this.o.rpc('relationDirty', { relation: rp.relation, reason, at: passStart - 1 }, 30_000);
        };
        if (await this.read((_, query, state) => (marksRelation ? marksUnreadableInSnapshot(query, state) : relationReadsLimited(query, rp.relation)))) { await unreadable(); continue; }
        const from = cursor?.relation === rp.relation ? cursor : null;
        cursor = null;
        const factFailuresBefore = this.factCheckFailures;
        // A failed fact check leaves the interval unrewritten, so the child is told at once that the facts are not covered. It
        // may never have seen the failure (the primary's fingerprint read failed, or the call timed out), so the child's own
        // note of a failed check cannot be what keeps coverage honest. `at` is as for the marks above: a later pass settles it.
        const factsUnchecked = async (): Promise<void> => {
          try { await this.o.rpc('relationDirty', { relation: rp.relation, reason: 'fact_fingerprint_failed', at: passStart - 1 }, 30_000); } catch { /* the child may be unreachable too */ } // silent-read-ok: the pass error already names the failed check
        };
        const displaced = await this.relation(rp, read, validAtStart, rec, from, (lo, after, displaced) => save({ relation: rp.relation, lo, after, displaced }), () => { countsSaved = false; save(lastCursor); }, factsUnchecked);
        // The relation turned unreadable after the check above: the interval that saw it replaced nothing.
        if (displaced === null) { await unreadable(); continue; }
        await copyHold();
        if (keepsMaximum) {
          // The SELECT can be withdrawn after the walk, and a policy can limit what the login reads of it: the relation is then
          // limited, and nothing of it counts as settled. The read takes the table's lock and carries its own completeness
          // test, as every interval of the walk does, so a policy changed after the walk never yields a smaller or empty maximum
          // that the allocator check would take for the primary's.
          const row = await this.read((_, query) => readRelationMax(query, rp.relation), { lock: [quoteIdent(rp.relation)] }).catch((error: unknown) => {
            if (permissionDenied(error)) return null;
            throw error;
          });
          if (row === null) { await unreadable(); continue; }
          if (row.max !== null && /^\d+$/.test(row.max)) maxima[rp.relation] = row.max;
        }
        if (displaced > 0) { verified = false; displacedRows = true; this.markDirty(rp.relation); } else settled.push(rp.relation);
        // A failed fact check leaves the relation not done, its resume point at or before the unrewritten interval
        // (`relation` stops moving it), so a pass resumed by the next process repairs and checks those rows again.
        if (this.factCheckFailures > factFailuresBefore) continue;
        done.add(rp.relation);
        save(null);
      }
      // The probe's answer depends on the stored facts and purge tombstones: a dirty pass for either runs it again, so a tombstone
      // added after a passing probe cannot be covered by a cached pass.
      // A probe that fails here leaves the obligation open: the cached verdict is cleared and coverage is not restored, so the
      // old pass cannot vouch for the new rows. The invalid watermark makes the next full pass run the probe again.
      if (kind === 'dirty' && only?.some((relation) => relation === 'facts' || relation === 'fact_purges')) {
        try { await this.probe(); } catch (error) {
          probeFailed = true;
          rec.error ??= `probe:${(error as { code?: string }).code ?? 'failed'}`;
          for (const relation of only) this.dirty.add(relation);
          try { await this.o.rpc('probeReset', {}, 30_000); } catch { /* the watermark stays invalid either way */ }
        }
      }
      if (kind === 'full') {
        // A pass that skipped a counted relation has no maximum to compare for it: the check is not run, and the result an earlier
        // pass left (failed, or never run) stands until a pass reads every maximum.
        if (!maximumMissing) {
          try { await this.o.rpc('allocatorCheck', { primaryMax: maxima }, 60_000); } catch (error) { rec.error = `allocator_check:${(error as { code?: string }).code ?? 'failed'}`; }
        }
        try { await this.probe(); } catch (error) { rec.error ??= `probe:${(error as { code?: string }).code ?? 'failed'}`; }
        try { rec.nonterminal_refresh_rows = !tables.has('persistence_worktree_refreshes') ? 0 : Number((await this.read((_, query) => query(`SELECT count(*)::int AS n FROM persistence_worktree_refreshes WHERE state IN ${ACTIVE_REFRESH_STATES_SQL}`)))[0]?.n); } catch (error) { rec.error ??= `refresh_count:${(error as { code?: string }).code ?? 'failed'}`; }
      }
      // Stopped during the closing checks: the walked relations are saved as done, and the next process runs only these.
      if (this.stopped) throw new Error('reconciler stopped');
    } catch (error) {
      // The process is closing (its reads were stopped): that is no failed pass. Nothing is restored, and the progress
      // (with the counts up to here) stays for the next process to resume.
      if (this.stopped) return stoppedPass();
      repairFailed = true;
      if (childGone(error)) this.waitForChild();
      // The child still holds what it was told is dirty; a later pass for these relations repairs it.
      for (const relation of only ?? []) this.dirty.add(relation);
      rec.error = `${(error as { code?: string }).code ?? (error instanceof Error ? error.name : 'failed')}: ${error instanceof Error ? error.message.slice(0, 200) : ''}`;
    }
    // Allocator and full-pass probe failures are reported but do not decide whether the rows are covered; a failed probe of a dirty
    // pass for facts or purge tombstones does, because those rows are what it checks.
    // A full pass whose restore the child acknowledged hands its basis over: the session's verified point.
    // A repaired fact row whose fingerprint check failed is unverified: coverage is not restored, so the next full pass runs.
    const factCheckFailed = this.factCheckFailures > factCheckFailuresAtStart;
    const restored: RestoreOutcome = repairFailed || probeFailed || factCheckFailed ? 'skipped' : await this.restore(kind, passStart, verified && !relationUnread, settled);
    // A close that arrived while the restore was pending (the read source refuses, and the supervisor rejects the call) is no
    // failed restore: the walk is done, so the pass is a stopped one. Its resume point says so, and the next process asks again
    // for the restore of this pass's own start, with no walk. A restore the child acknowledged stands, whatever came after.
    if (restored === 'failed' && this.stopped) {
      lastCursor = null; walkComplete = true;
      return stoppedPass();
    }
    // Whether a retry is due is decided before the restore code lands in the record: rows moved aside alone do not start one.
    const retryDue = retryEligible(rec, restored);
    // A full pass that did not restore coverage is not a clean pass: a fixed code in its record keeps it out of the clean streak (follow-status.ts).
    // A skipped restore has a code only for displaced rows; a sort key that cannot be verified stays error-free (a named open loss).
    const restoreCode = restored === 'skipped' ? (displacedRows ? 'displaced' : null) : restored === 'valid' ? null : restored;
    if (resumable && restoreCode) rec.error ??= `restore_${restoreCode}`;
    if (kind === 'full' && basis !== null && (restored === 'valid' || restored === 'invalid')) this.o.onBasis?.(basis);
    if (resumable) { this.progressBasis = null; this.planFullRetry(retryDue); } // finished (or failed): no pass in progress
    if (!this.childWait) this.childFailures = 0; // a pass that ended without a wait: the next wait starts at 1 s again
    rec.finished_at = new Date().toISOString();
    // A dirty pass whose fact check failed runs again by itself (capped backoff), and so does a dirty pass for facts
    // that failed for any other reason (a call before its fact check, its repair, its probe): its relations are queued
    // again, and nothing else may come to run them. A pass that checked facts cleanly starts the backoff over. A full
    // pass that failed one leaves the watermark invalid, so the hourly retry covers it.
    if (kind === 'dirty' && (factCheckFailed || ((repairFailed || probeFailed) && (only ?? []).includes('facts')))) this.retryAfterFactFailure(only ?? []);
    else if (!factCheckFailed && !repairFailed && (kind === 'full' || only?.includes('facts'))) this.factRetries = 0;
    // The record first, then the resume point: removed only once the record landed. A record that could not be
    // appended and holds a repair or miss (its own, or one it continued) leaves the counts in the resume point instead,
    // counted from there until a later pass records them (`unrecordedStoppedPass`).
    let recorded = false;
    try { appendPass(this.o.dir, rec); recorded = true; } catch { /* the counts are kept below; a pass without any loses only its record */ } // silent-read-ok: a repair or miss stays in the resume point; a clean pass loses only its record, never the pass
    if (resumable && owns) {
      if (recorded || (rec.repaired_rows <= 0 && rec.follower_misses <= 0)) clearProgress(this.o.dir);
      else this.keepCounts(rec, saveCounts);
    }
    return rec;
  }

  /**
   * Keeps a pass's repair and miss counts on disk when its record could not be appended: in its own resume point, or,
   * when it has none (no continuity) or that save fails, in a resume point that names no continuity, so it is never
   * continued and only counted and put on record by a later pass.
   */
  private keepCounts(rec: PassRecord, saveCounts: () => boolean): void {
    if (saveCounts()) return;
    writeProgress(this.o.dir, {
      version: 1, id: rec.id, started_at: rec.started_at, pass_start: Date.parse(rec.started_at), valid_at_start: false, continuity: '',
      seed_id: null, epoch_id: readEpochRaw(this.o.dir)?.epoch_id ?? null, verified: false, settled: [], maxima: {},
      repaired_rows: rec.repaired_rows, repaired_by_relation: { ...rec.repaired_by_relation }, follower_misses: rec.follower_misses, done: [], cursor: null, db_at: null,
    });
  }

  /** Asks the child to restore the watermark: `valid` or `invalid` when it acknowledged (and what its answer says), `failed` when it did not, `invalidated` or `skipped` when no restore was asked for. */
  private async restore(kind: 'full' | 'dirty', passStart: number, verified: boolean, relations: string[]): Promise<RestoreOutcome> {
    if ((this.o.follower?.lastInvalidatedAt ?? 0) >= passStart) return 'invalidated';
    if (kind === 'full' ? !verified : relations.length === 0) return 'skipped';
    try {
      const answer = await this.barrier<Partial<Watermark> | undefined>('watermark', { valid: true, since: passStart, ...(kind === 'dirty' ? { relations } : {}) });
      return answer?.valid === false ? 'invalid' : 'valid';
    } catch (error) { // silent-read-ok: no acknowledgement leaves the watermark invalid and hands no basis over
      if (childGone(error) || (error as Error | null)?.message === 'timeout') {
        this.waitForChild();
        if (kind === 'dirty') for (const relation of relations) this.dirty.add(relation); // the wait's end runs them again; the pass took them off the list
      }
      return 'failed';
    }
  }

  /** The basis of the resumable full pass in progress, or of one stopped whose resume point was kept; null otherwise. */
  inProgressBasis(): string | null { return this.progressBasis; }

  /** Evaluates the fingerprint probe corpus on the primary and in the store; the store records the result. */
  async probe(): Promise<void> {
    const probe = await this.read(async (tx) => ((await hasFingerprintFunctions(tx)) ? probeOnPrimary(tx) : null));
    if (!probe) return;
    const { sql, ...meta } = probe;
    await this.o.rpc('probe', { sql, ...meta }, 30_000);
  }

  /**
   * Walks one relation interval by interval; returns how many rows the store displaced while rewriting, or null when the
   * relation turned unreadable. Every interval reads its rows in the same statement as the reads-complete test of its
   * tables (`readRelationGuarded`), so a role membership that changes after the pass's check replaces nothing. The marks
   * check that in their own read too, before their rows. Each read locks every table it selects from (`relationTables`, and
   * the marks) before its snapshot, so a policy change waits for the read, and the policy the check reads is the one the
   * rows were read under.
   */
  private async relation(
    rp: SeedRelationPlan, read: DigestPlan, validAtStart: boolean, rec: PassRecord,
    from: { lo: string; after: string[]; displaced: number } | null = null, onInterval?: (lo: string, after: string[], displaced: number) => void,
    onRepaired?: () => void, onFactCheckFailed?: () => Promise<void>,
  ): Promise<number | null> {
    const size = this.o.intervalRows ?? RECONCILE_INTERVAL_ROWS;
    const marks = rp.relation === 'owner_only_marks';
    let lo: string | null = from?.lo ?? null;
    let after: readonly string[] | null = from?.after ?? null;
    let displaced = from?.displaced ?? 0;
    let checkFailed = false;
    // The closure mark (`* shadow_closure`) the follower stores when it cannot tell which rows the marks protect: every interval
    // keeps it, and the walk removes it only at its end (`clearClosure`), once every interval was read after the closure was
    // stored. `start` is the generation of this walk's first interval; a walk that continues another's (`from`) has none.
    let start: number | null = null;
    let first = true;
    let closure: { stored: number; at: number } | null = null;
    for (;;) {
      // A write still on its way to the follower when the interval is read (or sent while it is repaired) is not a miss: the store had not been told yet.
      // The mark is taken before the first read, so it also covers a reread after a page_not_found refusal.
      const quiet = this.o.follower?.quietMark() ?? 0;
      const interval = await this.repairInterval(rp.relation, lo, after, read, size, marks);
      if (interval === null) return null; // the relation turned unreadable after the check above: the interval that saw it replaced nothing
      const { rows, hi, result, generation } = interval;
      if (first) { start = from ? null : generation; first = false; }
      if (result.closure) closure = result.closure;
      displaced += result.displaced;
      if (result.fingerprintError) {
        rec.error ??= result.fingerprintError; this.factCheckFailures++;
        if (!checkFailed) await onFactCheckFailed?.(); // once per walk of the relation: one failed check is one mark
        checkFailed = true;
      }
      if (result.repaired) {
        rec.repaired_rows += result.repaired;
        rec.repaired_by_relation[rp.relation] = (rec.repaired_by_relation[rp.relation] ?? 0) + result.repaired;
        if (validAtStart && (this.o.follower?.quietSince(quiet) ?? true)) rec.follower_misses += result.repaired;
        onRepaired?.(); // saved before anything else is read: the interval's own checkpoint below does not come after the last one
      }
      if (hi === null) {
        if (marks && closure && start !== null && !checkFailed && closure.stored < start) await this.clearClosure(read, closure.at);
        return displaced;
      }
      lo = hi;
      after = rows[rows.length - 1]!.key;
      // Past a failed fact check the resume point stays where it was, so a resumed pass reads that interval again.
      if (!checkFailed) onInterval?.(lo, [...after], displaced);
      await pause(this.o.reads.pauseMs);
    }
  }

  /**
   * Reads the interval after `after` and repairs it. A page deleted after the read and followed into the store before the
   * write makes the store refuse the whole write (`page_not_found`): the interval is then read again, under a new
   * generation, so it no longer holds the deleted page's rows. At most `REPLACE_RETRIES` times; any other error, and the
   * last refusal, go to the caller unchanged.
   * Returns null when the relation turned unreadable in the read (see `relation`).
   */
  private async repairInterval(relation: string, lo: string | null, after: readonly string[] | null, read: DigestPlan, size: number, marks: boolean, attempt = 0): Promise<{ rows: KeysetRow[]; hi: string | null; generation: number; result: IntervalResult } | null> {
    const generation = nextGeneration();
    // A login whose SELECT was withdrawn after the pass's own check is refused by Postgres (42501) before the guard can answer:
    // that is a limited read, the same as a guard that says no.
    const rows: KeysetRow[] | null = await (this.read(async (tx, query, state) => {
      // The marks are checked before their rows: a login whose SELECT was revoked since the pass's own check has no rows to
      // read (a read of them would fail with 42501, which the catch below turns into the same answer), and the read holds the lock that
      // keeps the policy the check sees the one the rows are read under. The lock does not hold role membership: the rows
      // are read in the same statement as the check again (`readMarksGuarded`), so a membership revoked after the check
      // above leaves the marks unreadable instead of reading the ones it hides as deleted.
      if (!marks) return readRelationGuarded(tx, read, relation, after, size);
      if (await marksUnreadableInSnapshot(query, state)) return null;
      return readMarksGuarded(tx, query, read, after, size);
    }, { lock: relationTables(relation) })).catch((error: unknown) => {
      if (permissionDenied(error)) return null;
      throw error;
    });
    if (rows === null) return null;
    // A full interval ends just past its last key (the next possible sort key); a short one is the end of the relation.
    const hi = rows.length === size ? `${sortKey(read.key, rows[rows.length - 1]!.key).toString('hex')}00` : null;
    try { return { rows, hi, generation, result: await this.interval(relation, lo, hi, read, rows, generation) }; } catch (error) {
      if ((error as { code?: string }).code !== 'page_not_found' || attempt >= REPLACE_RETRIES) throw error;
    }
    return this.repairInterval(relation, lo, after, read, size, marks, attempt + 1);
  }

  /** Repairs `[lo, hi)` when its digest differs; returns the rows changed, missing or extra, and the rows displaced. A clean interval is rewritten too, so its fence stops a follower read that started before this pass from overwriting what it verified. */
  private async interval(relation: string, lo: string | null, hi: string | null, read: DigestPlan, rows: KeysetRow[], generation: number): Promise<IntervalResult> {
    const sorts = rows.map((r) => sortKey(read.key, r.key));
    const digests = rows.map((r) => rowDigest(r.values));
    const local = intervalDigest(sorts.map((sort, i) => ({ sort, digest: digests[i]! }))).toString('hex');
    const remote = await this.o.rpc<SeedIntervalDigest>('relationDigest', { relation, lo, hi }, 60_000);
    // `kept`: the closure mark, when the store holds it in this interval; it is rewritten with the rows, never deleted here.
    let kept: { sort: string; values: Record<string, string | null>; digest: string } | null = null;
    const replace = () => this.o.rpc<SeedFollowResult>('replaceInterval', {
      relation, generation, lo, hi, rows: [...rows.map((r) => r.values), ...(kept ? [kept.values] : [])],
      digests: [...sorts.map((sort, i) => ({ sort: sort.toString('hex'), digest: digests[i]!.toString('hex') })), ...(kept ? [{ sort: kept.sort, digest: kept.digest }] : [])],
    }, 120_000);
    if (remote.rows === rows.length && remote.digest === local) return { repaired: 0, displaced: (await replace()).displaced };
    const entries = new Map<string, SeedEntry>();
    for (let from = lo; ;) {
      const page = await this.o.rpc<SeedEntry[]>('relationEntries', { relation, lo: from, hi, limit: ENTRY_PAGE }, 60_000);
      for (const e of page) entries.set(e.sort, e);
      if (page.length < ENTRY_PAGE) break;
      from = `${page.at(-1)!.sort}00`;
    }
    let differing = 0;
    const seen = new Set<string>();
    const repairedFacts: string[] = [];
    sorts.forEach((sort, i) => {
      const hex = sort.toString('hex');
      seen.add(hex);
      const e = entries.get(hex);
      if (!e || (e.digest !== digests[i]!.toString('hex') && e.generation <= generation)) {
        differing++;
        if (relation === 'facts') repairedFacts.push(rows[i]!.values.fact ?? '');
      }
    });
    const closureRow = relation === 'owner_only_marks' ? closureMarkRow(read) : null;
    const closureSort = closureRow ? sortKey(read.key, closureRow.key).toString('hex') : null;
    const storedClosure = closureSort !== null && !seen.has(closureSort) ? entries.get(closureSort) : undefined;
    // A closure stored after this interval's read is newer than the call, so the store keeps it whether or not it is sent.
    if (storedClosure && storedClosure.generation <= generation) {
      kept = { sort: closureSort!, values: closureRow!.values, digest: rowDigest(closureRow!.values).toString('hex') };
    }
    for (const e of entries.values()) if (!seen.has(e.sort) && e.sort !== closureSort && e.generation <= generation) differing++;
    // Before the rewrite (the check reads only the texts, not the store's rows), and never thrown. A failed check leaves the
    // interval unrewritten, so its digest still differs and the next pass repairs and checks these rows again, after a
    // restart too; a rewrite first would make the next pass see equal digests and skip the check for good. The pass records
    // the error and restores no coverage.
    if (repairedFacts.length) {
      try { await this.checkFacts(repairedFacts); } catch (error) {
        return { repaired: 0, displaced: 0, fingerprintError: `fact_fingerprint:${(error as { code?: string }).code ?? 'failed'}` };
      }
    }
    const closure = storedClosure ? { stored: storedClosure.generation, at: Math.max(generation, storedClosure.generation) } : undefined;
    return { repaired: differing, displaced: (await replace()).displaced, ...(closure ? { closure } : {}) };
  }

  /**
   * Removes the closure mark at the end of a walk of the marks that read every interval after the closure was stored. The
   * call carries the generation the walk last stored the closure at: a closure the follower stored again since (a newer
   * whole-table batch) is newer than the call, so the store keeps it, and the table stays closed for the next walk.
   */
  private async clearClosure(read: DigestPlan, at: number): Promise<void> {
    const row = closureMarkRow(read);
    if (!row) return;
    const lo = sortKey(read.key, row.key).toString('hex');
    await this.o.rpc<SeedFollowResult>('replaceInterval', { relation: 'owner_only_marks', generation: at, lo, hi: `${lo}00`, rows: [], digests: [] }, 120_000);
  }

  /**
   * Fingerprint-checks the `facts` rows an interval rewrote, as the follower checks the rows it applies: the primary's
   * `gbrain_fact_fingerprint*` of each fact text against the store's (follow-child.ts `factCheck`). A primary without the
   * functions (an older schema) checks nothing. A row the store only had (deleted by the rewrite) has nothing to check.
   */
  private async checkFacts(texts: string[]): Promise<void> {
    // Only a yes is kept: a primary upgraded while this runs gains the functions, and the facts repaired after are checked.
    if (!this.fingerprintFunctions) this.fingerprintFunctions = await this.read((tx) => hasFingerprintFunctions(tx));
    if (!this.fingerprintFunctions) return;
    const sql = await this.read((tx) => sqlFingerprints(tx, texts));
    await this.o.rpc('factCheck', { texts, sql }, 60_000);
  }
}
