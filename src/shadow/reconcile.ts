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
 * `owner_only_marks` row-level security limits leaves the marks unrepaired (`owner_only_marks_unreadable`): what it cannot
 * see is not proof of a delete.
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
import { quoteIdent, readKeysetRows, type DigestPlan, type KeysetRow } from '../core/persistence/graduation-digest.ts';
import type { SeedEntry, SeedFollowResult, SeedIntervalDigest, SeedPlan, SeedRelationPlan } from '../core/rust-engine/store.ts';
import { hasFingerprintFunctions, probeOnPrimary, sqlFingerprints } from './fingerprints.ts';
import { appendPass, NIGHTLY_MS, progressPath, readFollowerFile, readPasses, unrecordedStoppedPass, type PassRecord, type Watermark } from './follow-status.ts';
import { intervalDigest, rowDigest, sortKey, sortKeyUnsupported } from './follow-digest.ts';
import { nextGeneration, type ShadowFollower } from './follower.ts';
import { primaryTables } from './seed-gaps.ts';
import { ACTIVE_REFRESH_STATES_SQL } from '../core/persistence/worktree-refresh-schema.ts';
import type { ReadSource } from './read-pool.ts';
import { ownerOnlyMarksUnreadable, primaryOwnerOnlyHeld, readSeedRecord, relationRead } from './seed.ts';
import { readEpoch } from './evidence-epoch.ts';

export const RECONCILE_INTERVAL_ROWS = 500;
const ENTRY_PAGE = 5000;
const INVALID_RETRY_MS = 3_600_000;
const DEBOUNCE_MS = 2_000;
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
  /**
   * Present when this pass could not read every owner-only mark: whether it is verified apart from them. The marks are
   * never done then, so a resumed pass reads them again and is verified when that read is clean and this is true.
   */
  verified_without_marks?: boolean;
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

const unref = (timer: unknown): void => { (timer as { unref?: () => void }).unref?.(); };
const pause = (ms: number): Promise<void> => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

export class Reconciler {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dirty = new Set<string>();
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
    const next = this.chain.then(() => this.pass(kind, relations, o.resume === true, o.fromDirty === true));
    this.chain = next.catch(() => undefined);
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

  stop(): void {
    this.stopped = true; // a pass in flight ends at its next read, so it cannot reopen what the caller is closing
    if (this.nightly) clearInterval(this.nightly);
    if (this.debounce) clearTimeout(this.debounce);
    if (this.retry) clearTimeout(this.retry);
    if (this.firstCheck) clearTimeout(this.firstCheck);
    if (this.childWait) clearTimeout(this.childWait);
    this.nightly = this.debounce = this.retry = this.firstCheck = this.childWait = null;
    for (const wake of this.waiting.splice(0)) wake(); // a pass waiting for the child ends as stopped
  }

  private readonly read: ReadSource['read'] = (fn) => (this.stopped ? Promise.reject(new Error('reconciler stopped')) : this.o.reads.read(fn));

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
    // The marks could not be read in full by this run. Kept apart from `verified`: a resumed pass reads the marks again.
    let marksUnread = false;
    let repairFailed = false;
    let probeFailed = false;
    const factCheckFailuresAtStart = this.factCheckFailures;
    let passStart = Date.now();
    const settled: string[] = [];
    const resumable = kind === 'full' && !only;
    let progress: PassProgress | null = null;
    let lastCursor: PassProgress['cursor'] = null;
    let countsSaved = true;
    let saveCounts: () => boolean = () => false;
    // Whether this pass took the resume point on disk over (continued it, or put what it owed on record and removed it).
    // A pass that did not never removes it: it may be another pass's only record of a repair (`unrecordedStoppedPass`).
    let owns = false;
    // The counters this pass's state is proven from: read before it starts, so any write they do not hold is read by
    // the pass, and any write after moves them (seal.ts). A resumed pass keeps the basis of the pass it continues.
    let basis: string | null = null;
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
        const epochId = readEpoch(this.o.dir)?.epoch_id ?? null;
        const prior = resume && continuity ? readProgress(this.o.dir) : null;
        // A resume point whose pass is already in the log is left over from a finished pass whose removal failed: that
        // pass is never continued (it would be counted again with no new scan), and an unreadable log refuses it too.
        let finished = true;
        if (prior) { try { finished = readPasses(this.o.dir).some((p) => p.id === prior.id); } catch { finished = true; } } // silent-read-ok: an unreadable pass log refuses the resume (a fresh scan)
        if (prior && !finished && prior.continuity === continuity && prior.seed_id === seedId && prior.epoch_id === epochId) {
          // The same pass, continued: its start (what its restore settles), its counts and where it stopped.
          Object.assign(rec, { id: prior.id, started_at: prior.started_at, repaired_rows: prior.repaired_rows, repaired_by_relation: { ...prior.repaired_by_relation }, follower_misses: prior.follower_misses });
          passStart = prior.pass_start; validAtStart = prior.valid_at_start; verified = typeof prior.verified_without_marks === 'boolean' ? prior.verified_without_marks : prior.verified;
          settled.push(...prior.settled); Object.assign(maxima, prior.maxima);
          for (const relation of prior.done) done.add(relation);
          cursor = prior.cursor;
          lastCursor = prior.cursor;
          basis = typeof prior.db_at === 'string' ? prior.db_at : null;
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
        const ok = writeProgress(this.o.dir, { ...progress, verified: verified && !marksUnread, ...(marksUnread ? { verified_without_marks: verified } : {}), settled: [...settled], maxima: { ...maxima }, repaired_rows: rec.repaired_rows, repaired_by_relation: { ...rec.repaired_by_relation }, follower_misses: rec.follower_misses, done: [...done], cursor: at });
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
        // A login whose reads of the marks row-level security limits sees only some of them: a mark it cannot see would read
        // as deleted and be erased from the store. The pass leaves the marks as they are, is not verified, and says why. The
        // marks are not done: a resumed pass reads them again, and a later dirty pass takes them with what else is dirty.
        // The child is told at once, so the coverage watermark does not stay valid over marks this pass could not verify:
        // the relation stays dirty there until a pass that reads them in full (this one resumed, or a later one) restores it.
        const unreadable = async (): Promise<void> => {
          marksUnread = true; rec.error ??= 'owner_only_marks_unreadable'; this.dirty.add(rp.relation); save(null);
          await this.o.rpc('relationDirty', { relation: rp.relation, reason: 'owner_only_marks_unreadable', at: passStart - 1 }, 30_000);
        };
        if (rp.relation === 'owner_only_marks' && await this.read((_, query) => ownerOnlyMarksUnreadable(query))) { await unreadable(); continue; }
        const from = cursor?.relation === rp.relation ? cursor : null;
        cursor = null;
        const factFailuresBefore = this.factCheckFailures;
        const displaced = await this.relation(rp, read, validAtStart, rec, from, (lo, after, displaced) => save({ relation: rp.relation, lo, after, displaced }), () => { countsSaved = false; save(lastCursor); });
        // The marks turned unreadable after the check above: the interval that saw it replaced nothing.
        if (displaced === null) { await unreadable(); continue; }
        // The held flag is a catalog comment no row shows, so no digest above sees it: a pass over the marks or the sources
        // (a source made owner-only and open again in one transaction leaves only the flag) reads it too.
        if ((rp.relation === 'owner_only_marks' || rp.relation === 'sources') && await this.read((_, query) => primaryOwnerOnlyHeld(query)) && await this.o.rpc<boolean>('holdOwnerOnly', {}, 30_000)) {
          rec.repaired_rows += 1;
          rec.repaired_by_relation.owner_only_marks = (rec.repaired_by_relation.owner_only_marks ?? 0) + 1;
          if (validAtStart) rec.follower_misses += 1;
          countsSaved = false;
          save(lastCursor);
        }
        if (displaced > 0) { verified = false; this.markDirty(rp.relation); } else settled.push(rp.relation);
        const [k] = read.key;
        if (kind === 'full' && read.key.length === 1 && k!.name === 'id' && ['smallint', 'integer', 'bigint'].includes(k!.type)) {
          const [row] = await this.read((_, query) => query(`SELECT max("id")::text AS m FROM ${quoteIdent(rp.relation)}`));
          if (typeof row?.m === 'string' && /^\d+$/.test(row.m)) maxima[rp.relation] = row.m;
        }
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
        try { await this.o.rpc('allocatorCheck', { primaryMax: maxima }, 60_000); } catch (error) { rec.error = `allocator_check:${(error as { code?: string }).code ?? 'failed'}`; }
        try { await this.probe(); } catch (error) { rec.error ??= `probe:${(error as { code?: string }).code ?? 'failed'}`; }
        try { rec.nonterminal_refresh_rows = !tables.has('persistence_worktree_refreshes') ? 0 : Number((await this.read((_, query) => query(`SELECT count(*)::int AS n FROM persistence_worktree_refreshes WHERE state IN ${ACTIVE_REFRESH_STATES_SQL}`)))[0]?.n); } catch (error) { rec.error ??= `refresh_count:${(error as { code?: string }).code ?? 'failed'}`; }
      }
      // Stopped during the closing checks: the walked relations are saved as done, and the next process runs only these.
      if (this.stopped) throw new Error('reconciler stopped');
    } catch (error) {
      // The process is closing (its reads were stopped): that is no failed pass. Nothing is restored, and the progress
      // (with the counts up to here) stays for the next process to resume.
      if (this.stopped) {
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
      }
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
    if (!repairFailed && !probeFailed && !factCheckFailed && await this.restore(kind, passStart, verified && !marksUnread, settled) && kind === 'full' && basis !== null) this.o.onBasis?.(basis);
    if (resumable) this.progressBasis = null; // finished (or failed): no pass in progress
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
      seed_id: null, epoch_id: readEpoch(this.o.dir)?.epoch_id ?? null, verified: false, settled: [], maxima: {},
      repaired_rows: rec.repaired_rows, repaired_by_relation: { ...rec.repaired_by_relation }, follower_misses: rec.follower_misses, done: [], cursor: null, db_at: null,
    });
  }

  /** Asks the child to restore the watermark; true only when it acknowledged. */
  private async restore(kind: 'full' | 'dirty', passStart: number, verified: boolean, relations: string[]): Promise<boolean> {
    if ((this.o.follower?.lastInvalidatedAt ?? 0) >= passStart) return false;
    if (kind === 'full' ? !verified : relations.length === 0) return false;
    try { await this.barrier('watermark', { valid: true, since: passStart, ...(kind === 'dirty' ? { relations } : {}) }); return true; } catch (error) { // silent-read-ok: no acknowledgement leaves the watermark invalid and hands no basis over
      if (childGone(error) || (error as Error | null)?.message === 'timeout') {
        this.waitForChild();
        if (kind === 'dirty') for (const relation of relations) this.dirty.add(relation); // the wait's end runs them again; the pass took them off the list
      }
      return false;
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
   * owner-only marks turned unreadable: each interval of the marks checks that in its own read, after its rows, so a
   * policy that takes effect after the pass's check replaces nothing. Each read locks the marks before its snapshot
   * (`lockOwnerOnlyMarks`), so a policy change waits for the read, and the policy the check reads is the one the rows
   * were read under.
   */
  private async relation(
    rp: SeedRelationPlan, read: DigestPlan, validAtStart: boolean, rec: PassRecord,
    from: { lo: string; after: string[]; displaced: number } | null = null, onInterval?: (lo: string, after: string[], displaced: number) => void,
    onRepaired?: () => void,
  ): Promise<number | null> {
    const size = this.o.intervalRows ?? RECONCILE_INTERVAL_ROWS;
    const marks = rp.relation === 'owner_only_marks';
    let lo: string | null = from?.lo ?? null;
    let after: readonly string[] | null = from?.after ?? null;
    let displaced = from?.displaced ?? 0;
    let checkFailed = false;
    for (;;) {
      const generation = nextGeneration();
      const from: readonly string[] | null = after;
      const rows: KeysetRow[] | null = await this.read(async (tx, query) => {
        const got = await readKeysetRows(tx, read, from, size);
        return marks && await ownerOnlyMarksUnreadable(query) ? null : got;
      });
      if (rows === null) return null;
      // A full interval ends just past its last key (the next possible sort key); a short one is the end of the relation.
      const hi = rows.length === size ? `${sortKey(read.key, rows[rows.length - 1]!.key).toString('hex')}00` : null;
      const result = await this.interval(rp.relation, lo, hi, read, rows, generation);
      displaced += result.displaced;
      if (result.fingerprintError) { rec.error ??= result.fingerprintError; this.factCheckFailures++; checkFailed = true; }
      if (result.repaired) {
        rec.repaired_rows += result.repaired;
        rec.repaired_by_relation[rp.relation] = (rec.repaired_by_relation[rp.relation] ?? 0) + result.repaired;
        if (validAtStart) rec.follower_misses += result.repaired;
        onRepaired?.(); // saved before anything else is read: the interval's own checkpoint below does not come after the last one
      }
      if (hi === null) return displaced;
      lo = hi;
      after = rows[rows.length - 1]!.key;
      // Past a failed fact check the resume point stays where it was, so a resumed pass reads that interval again.
      if (!checkFailed) onInterval?.(lo, [...after], displaced);
      await pause(this.o.reads.pauseMs);
    }
  }

  /** Repairs `[lo, hi)` when its digest differs; returns the rows changed, missing or extra, and the rows displaced. A clean interval is rewritten too, so its fence stops a follower read that started before this pass from overwriting what it verified. */
  private async interval(relation: string, lo: string | null, hi: string | null, read: DigestPlan, rows: KeysetRow[], generation: number): Promise<{ repaired: number; displaced: number; fingerprintError?: string }> {
    const sorts = rows.map((r) => sortKey(read.key, r.key));
    const digests = rows.map((r) => rowDigest(r.values));
    const local = intervalDigest(sorts.map((sort, i) => ({ sort, digest: digests[i]! }))).toString('hex');
    const remote = await this.o.rpc<SeedIntervalDigest>('relationDigest', { relation, lo, hi }, 60_000);
    const replace = () => this.o.rpc<SeedFollowResult>('replaceInterval', {
      relation, generation, lo, hi, rows: rows.map((r) => r.values),
      digests: sorts.map((sort, i) => ({ sort: sort.toString('hex'), digest: digests[i]!.toString('hex') })),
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
    for (const e of entries.values()) if (!seen.has(e.sort) && e.generation <= generation) differing++;
    // Before the rewrite (the check reads only the texts, not the store's rows), and never thrown. A failed check leaves the
    // interval unrewritten, so its digest still differs and the next pass repairs and checks these rows again, after a
    // restart too; a rewrite first would make the next pass see equal digests and skip the check for good. The pass records
    // the error and restores no coverage.
    if (repairedFacts.length) {
      try { await this.checkFacts(repairedFacts); } catch (error) {
        return { repaired: 0, displaced: 0, fingerprintError: `fact_fingerprint:${(error as { code?: string }).code ?? 'failed'}` };
      }
    }
    return { repaired: differing, displaced: (await replace()).displaced };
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
