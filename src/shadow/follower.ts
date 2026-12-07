/**
 * The shadow follower, serving side (shadow follow, plan PR 1). The mirrored engine publishes one invalidation batch
 * per committed primary write (invalidations.ts). This sink re-reads what each batch names from the primary, in one
 * read-only snapshot, and sends the rows to the shadow child (`{t:'apply'}`), which applies them to the Rust store
 * with a generation (follow-child.ts). Nothing here ever fails or slows a write: publishing only queues, and any
 * failure marks the coverage watermark invalid so a reconcile pass repairs the gap.
 *
 * Generations are microsecond clock readings taken BEFORE the read transaction, so a read that started later always
 * carries a later generation and the store keeps the newer one.
 */
import type { BrainEngine } from '../core/engine.ts';
import { quoteIdent, type DigestPlan } from '../core/persistence/graduation-digest.ts';
import type { SeedFollowKey, SeedPlan, SeedRelationPlan } from '../core/rust-engine/store.ts';
import { hasFingerprintFunctions, type FingerprintPair } from './fingerprints.ts';
import { rowDigest, sortKey, sortKeyUnsupported } from './follow-digest.ts';
import { mergeItems, nextSeq, type Invalidation, type InvalidationBatch, type InvalidationSink, type SeatFill } from './invalidations.ts';
import type { ReadSource } from './read-pool.ts';
import { marksReadableExpr, marksUnreadableInSnapshot, primaryOwnerOnlyGuard, primaryOwnerOnlyHeld, relationRead } from './seed.ts';
import { relationReadsExpr, relationTables } from './seed-reads.ts';
import { FOLDER_RULE_TABLES } from './seed-gaps.ts';
import { primaryHoldsFolderRules } from './folder-rules-written.ts';
import { bookkeepingMember } from './write-capture.ts';

export const FOLLOW_QUEUE_BOUND = 1024;
export const FOLLOW_CHUNK_KEYS = 500;
/** How long a pended write may hold its seat: past this its batch is a whole-mirror `invalid` (a full pass repairs it), the batches behind it go on, and the write's own items publish late when it completes. */
export const PEND_TIMEOUT_MS = 60_000;
const FOLLOW_CHUNK_BYTES = 2 * 1024 * 1024;
/** The relations a write comparison reads back (write-compare.ts `readBack`): pages and the links among them. */
const COMPARED_RELATIONS: ReadonlySet<string> = new Set(['pages', 'links']);
const UNMAPPED = 'unmapped_write:';
/**
 * Whether an item can change a row a write comparison reads: a `pages` or `links` item, or an `invalid` one (a write nothing describes), except an unmapped write by
 * a journal member whose statements write only bookkeeping tables (write-capture.ts `bookkeepingMember`: the protocol declaration, the counter lock, the request completion,
 * the publication's effects insert, an effect's completion, transaction settings and locks). Those are the process's own persistence bookkeeping, as its journal rows are.
 */
const movesComparedRows = (item: Invalidation): boolean =>
  item.kind === 'invalid' ? !(item.reason.startsWith(UNMAPPED) && bookkeepingMember(item.reason.slice(UNMAPPED.length))) : COMPARED_RELATIONS.has(item.relation);
/** The primary's folder rules and pending prefixes: tables the seed leaves behind, so the store never sees a write to them (seed-gaps.ts). */
const FOLDER_RULE_RELATIONS: ReadonlySet<string> = new Set(FOLDER_RULE_TABLES);
/**
 * Whether an item may have changed the folder rules: one naming either table, or a write nothing describes (`invalid`), except an unmapped
 * write by a bookkeeping journal member. The child is told (`folder_rules`), and the store refuses what needs those rules from then on.
 */
const mayWriteFolderRules = (item: Invalidation): boolean => item.kind === 'invalid' ? movesComparedRows(item) : FOLDER_RULE_RELATIONS.has(item.relation);
const TYPED = new Set(['smallint', 'integer', 'bigint', 'uuid', 'text', 'character varying']);

/** The global mark `closeMarks` stores: the store hides every row a mark could protect while it is there (rust `owner_only_marks::CLOSURE`). */
const CLOSURE_MARK = 'shadow_closure';

/** Whether every selector group names a whole mark (all of the key columns), so the marks it names can be stored as hidden rows. */
const namesWholeMarks = (key: DigestPlan['key'], groups: Map<string, { columns: string[]; tuples: string[][] }>): boolean =>
  [...groups.values()].every(({ columns }) => key.every((k) => columns.includes(k.name)));

/** A mark the copy keeps as present whatever the primary's own row says: the key it names, the time now, no other column. */
function hiddenMark(read: DigestPlan, key: string[]): ReadRow {
  const names = read.key.map((k) => k.name);
  const values: Record<string, string | null> = {};
  for (const c of read.columns) values[c.name] = names.includes(c.name) ? key[names.indexOf(c.name)]! : c.name === 'marked_at' ? new Date().toISOString() : null;
  return { key, values };
}

/**
 * The closure mark (`* shadow_closure`, rust `owner_only_marks::CLOSURE`) as a marks row of `read`, or null when the marks key
 * is not the two columns it needs. The follower stores it (`closeMarks`); a reconcile walk of the marks keeps it until the
 * walk ends (reconcile.ts `clearClosure`).
 */
export function closureMarkRow(read: DigestPlan): ReadRow | null {
  return read.key.length === 2 ? hiddenMark(read, ['*', CLOSURE_MARK]) : null;
}

let lastGeneration = 0;
const origin = performance.timeOrigin;
/** A strictly increasing microsecond clock for this process (a safe integer until the year 2255). */
export function nextGeneration(): number {
  lastGeneration = Math.max(lastGeneration + 1, Math.floor((origin + performance.now()) * 1000));
  return lastGeneration;
}

export interface FollowerOptions {
  /** Where the follower re-reads changed rows from the primary. */
  reads: ReadSource;
  /** The supervisor's `send`: false when the line was not accepted. */
  send: (line: string) => boolean;
  /** The supervisor's `request`. */
  rpc: <T>(method: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  /** A relation is dirty (`relation` item): a reconcile pass should repair it. */
  onDirty?: (relation: string) => void;
  /** The first batch of this process: time to run the fingerprint probe. */
  onFirstBatch?: () => void;
  /**
   * A write was lost on its way to the child (a line not accepted), or published after `close()`. Called at once, in the
   * publishing call for the latter, so the record exists before the process can exit (attach.ts leaves a line for the owner).
   */
  onLost?: (reason: string) => void;
  /**
   * Makes the folder-rules mark durable (folder-rules-written.ts) and returns whether it is: called when a write may have changed the
   * folder rules, before the line to the child is sent, so the child's death between the capture and its own mark loses nothing.
   * Absent means nothing to write.
   */
  markFolderRules?: () => boolean;
  /** How long a mark that could not be written waits before it is tried again with no write to prompt it. Default 1 s. */
  markRetryMs?: number;
  /** How long the count of the primary's folder rules at a child's start may take before it counts as failed (default 3 s: the child waits 5 s). */
  folderRulesCountMs?: number;
}

type RowsItem = Extract<Invalidation, { kind: 'rows' }>;
/**
 * A place in `waiting`: a seat (`pend`; `batch` null until its write fills it) or a batch published behind one. `committedAt` is when a seat's call
 * committed (unset until then); `noted` is set once its write is recorded as lost after `close()`, so it is not recorded again.
 */
interface Seat { batch: InvalidationBatch | null; done?: Promise<void>; committedAt?: number; noted?: boolean }
/** Whether `item`'s selector columns are exactly `rp`'s primary key. */
const selectsKey = (item: RowsItem, rp: SeedRelationPlan): boolean => {
  const columns = Object.keys(item.selector);
  return columns.length === rp.key.length && rp.key.every((k) => k in item.selector);
};
interface ReadRow { key: string[]; values: Record<string, string | null>; fp?: FingerprintPair }

export class ShadowFollower implements InvalidationSink {
  /** When this process last invalidated (or failed to deliver) coverage; reconcile compares it to a pass's start. */
  lastInvalidatedAt = 0;
  /** Batches accepted by `publish` in this process: the stable rerun compares it before and after its primary read (checks.ts). */
  published = 0;
  /**
   * Batches accepted by `publish` that can change a row a write comparison reads: one naming `pages` or `links` (rows or a whole relation), or an `invalid` item (a write nothing can describe, so it may have),
   * other than an unmapped write by a bookkeeping journal member (`movesComparedRows`).
   * The write sampler's `generation` (attach.ts `writeGeneration`): this process's own bookkeeping (journal, effect and lease rows, a link's transition rows, the journal members' declarations and locks) does not move it.
   */
  pageLinkWrites = 0;
  /**
   * Batches in `seq` order that wait to be queued: a seat (`pend`, `batch` null until its write fills it) and every batch published behind an open seat.
   * Only the front is ever queued, so the child gets batches in the order their writes were sent, and never certifies a time past a write it has not seen.
   */
  private readonly waiting: Seat[] = [];
  /** Committed writes with no seat in `waiting` (none was free, or theirs timed out) whose read has not published yet: still held here. */
  private readonly unread = new Map<Seat, { done: Promise<void>; release: () => void }>();
  /** Seats taken so far (`pend`): `quietSince` compares it. */
  private pends = 0;
  private readonly queue: InvalidationBatch[] = [];
  private draining: Promise<void> | null = null;
  private lastSeq: number | null = null;
  private pendingInvalid: string | null = null;
  /** A write that may have changed the folder rules, whose mark or line to the child is not done yet (the mark failed, or the line was not accepted). */
  private pendingFolderRules = false;
  private markTimer: ReturnType<typeof setTimeout> | null = null;
  private childStarts = 0;
  private sentQueued = 0;
  /** The `held_from` the child was last told (`heldFrom`): null for nothing held. */
  private sentHeld: number | null = null;
  private probed = false;
  private planCache: Promise<Map<string, SeedRelationPlan>> | null = null;
  private readonly reads = new Map<string, Promise<DigestPlan>>();
  private hasFingerprints: boolean | null = null;
  private closed = false;
  /** The seed plan once read: after `close()`, which writes the store would have followed. */
  private planNow: Map<string, SeedRelationPlan> | null = null;
  /** Batches of writes already recorded as lost when their call committed after `close()` (`pend`): not recorded again. */
  private readonly notedLost = new WeakSet<InvalidationBatch>();
  /** The batch `drain` is reading and sending now (out of `queue`). */
  private current: InvalidationBatch | null = null;

  constructor(private readonly o: FollowerOptions) {}

  /**
   * The serving process is closing: a write published after this is never read or sent, only recorded as lost. So is every committed write still held
   * here (queued, being read, behind an open seat, or a seat whose call committed): the process may exit before it reaches the child.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.markTimer) { clearTimeout(this.markTimer); this.markTimer = null; }
    try {
      for (const batch of [...(this.current ? [this.current] : []), ...this.queue]) this.noteLost(batch, 'held_at_close');
      for (const seat of this.waiting) {
        if (seat.batch) this.noteLost(seat.batch, 'held_at_close');
        // A committed write whose read has not run: its items are not known yet, so it is recorded whatever it touched.
        else if (seat.committedAt !== undefined && !seat.noted) { seat.noted = true; this.lostAfterClose([{ kind: 'invalid', reason: 'unread_at_close' }], 'held_at_close'); }
      }
      for (const seat of this.unread.keys()) if (!seat.noted) { seat.noted = true; this.lostAfterClose([{ kind: 'invalid', reason: 'unread_at_close' }], 'held_at_close'); }
    } catch { /* the follower never fails a write */ }
  }

  /** Records `batch` as lost after `close()`, once. */
  private noteLost(batch: InvalidationBatch, reason?: string): void {
    if (this.notedLost.has(batch)) return;
    this.notedLost.add(batch);
    this.lostAfterClose(batch.items, reason);
  }

  private lost(reason: string): void {
    try { this.o.onLost?.(reason); } catch { /* best effort */ }
  }

  publish(batch: InvalidationBatch): void {
    try {
      this.published++;
      if (batch.items.some(movesComparedRows)) this.pageLinkWrites++;
      this.publishBehindSeats(batch);
    } catch { /* the follower never fails a write */ }
  }

  /**
   * When `items` may have changed the folder rules: makes the mark durable first (`markFolderRules`), then tells the child. A mark that could
   * not be written, or a line the child did not accept, is tried again with the next batch, so the write is never held only in memory
   * once the disk takes it, and a child that dies before it reads the line finds the mark when its replacement starts.
   */
  private noteFolderRules(items: readonly Invalidation[]): void {
    if (items.some(mayWriteFolderRules)) this.pendingFolderRules = true;
    if (!this.pendingFolderRules) return;
    let marked = false;
    try { marked = this.o.markFolderRules?.() ?? true; } catch { /* retried with the next batch */ }
    if (this.send({ t: 'folder_rules' }) && marked) this.pendingFolderRules = false;
    if (!marked) this.retryMark();
  }

  /** A mark that could not be written is tried again without waiting for a write, so a directory that takes files again gets it at once. */
  private retryMark(): void {
    if (this.markTimer || this.closed) return;
    this.markTimer = setTimeout(() => { this.markTimer = null; try { this.noteFolderRules([]); } catch { /* tried again */ } }, this.o.markRetryMs ?? 1_000);
    (this.markTimer as { unref?: () => void }).unref?.();
  }

  /**
   * A child was started: it holds its read lines until it hears the answer (child.ts `readsHeld`). A write whose mark is not on disk is told first
   * (`noteFolderRules`). Then the primary is asked whether it holds a folder rule or a pending prefix, the one record of a write whose mark could
   * not be written and whose process has gone: any, or a count that failed or took too long, tells the child (`folder_rules`, and the mark is
   * written again); none lets it serve (`folder_rules_clear`). An answer for a child that has since been replaced is dropped.
   */
  folderRulesAtChildStart(): void {
    const start = ++this.childStarts;
    try { this.noteFolderRules([]); } catch { /* the follower never fails a write */ }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), this.o.folderRulesCountMs ?? 3_000); (timer as { unref?: () => void }).unref?.(); });
    void Promise.race([primaryHoldsFolderRules(this.o.reads), slow]).catch(() => true).then((holds) => {
      clearTimeout(timer);
      if (start !== this.childStarts || this.closed) return;
      if (holds) { this.pendingFolderRules = true; this.noteFolderRules([]); } else this.send({ t: 'folder_rules_clear' });
    });
  }

  private enqueue(batch: InvalidationBatch): void {
    try {
      this.noteFolderRules(batch.items);
      if (this.closed) { this.noteLost(batch); return; }
      if (this.queue.length >= FOLLOW_QUEUE_BOUND) { this.invalidate('queue_overflow'); return; }
      this.queue.push(batch);
      this.draining ??= new Promise<void>((resolve) => setImmediate(() => { void this.drain().finally(resolve); }));
    } catch { /* the follower never fails a write */ }
  }

  /** A write after `close()`: recorded as lost at once, unless it names only relations outside the seed plan (a lease, a queue), which the store never follows. */
  private lostAfterClose(items: readonly Invalidation[], reason = 'published_after_close'): void {
    this.noteFolderRules(items);
    if (!this.planNow || items.some((item) => item.kind === 'invalid' || this.planNow!.has(item.relation))) { this.lastInvalidatedAt = Date.now(); this.lost(reason); }
  }

  /**
   * A batch that can change what the child holds is still queued or being read and sent: the child may not have it yet (a read sampled now is marked `behind`,
   * mirror.ts). A batch naming only relations outside the seed plan (a lock, a lease, a queue) never reaches the child, so it marks nothing behind; a real
   * mismatch read across it stays unexplained. Before the plan is read, every batch counts. An open seat (`pend`) counts once its call committed, until its
   * batch is known: its rows are read only after the call, so the child may not have it yet. Before the commit it counts for nothing: the write has changed
   * nothing anyone can read, and it may still roll back.
   */
  inFlight(): boolean {
    return this.queue.some((b) => this.followed(b)) || (this.current !== null && this.followed(this.current))
      || this.waiting.some((w) => (w.batch ? this.followed(w.batch) : w.committedAt !== undefined)) || this.unread.size > 0;
  }

  /** The batch can change a row the child follows: an `invalid` item, or a relation in the seed plan (any relation while the plan is unknown). */
  private followed(batch: InvalidationBatch): boolean {
    const plan = this.planNow;
    return !plan || batch.items.some((item) => item.kind === 'invalid' || plan.has(item.relation));
  }


  /**
   * A write whose items are published after a read (follow.ts) takes a seat as it is sent: its batch number is taken now. It counts once as a write that may move a
   * compared row (`planned`, or its items) when its call commits (`committed`, or the fill if that never came): a write comparison that starts before the commit sees it
   * move, also one that started while the write was running, and a sampled write moves the count by one, its own. The returned function (once) fills the seat with its items and the time its call committed;
   * every batch published meanwhile waits behind it. A seat not filled within PEND_TIMEOUT_MS becomes an `invalid` batch, and the write's own items still go out, as a new
   * batch, when it completes. With FOLLOW_QUEUE_BOUND seats open a write gets no seat: the watermark goes invalid now and its items publish when it completes. After
   * `close()` a write is recorded as lost when its call commits, not after its read.
   */
  pend(planned: readonly Invalidation[]): SeatFill {
    this.noteFolderRules(planned);
    this.pends++;
    this.published++;
    const counted = planned.some(movesComparedRows);
    let bumped = false;
    /** The count at commit, once: for a write planned to move a compared row, or whose items do. */
    const bump = (items?: readonly Invalidation[]): void => { if (bumped || !(counted || items?.some(movesComparedRows))) return; bumped = true; this.pageLinkWrites++; };
    const seat: Seat = { batch: null };
    const noteIfClosed = (items: readonly Invalidation[]): void => { if (!this.closed || seat.noted) return; seat.noted = true; this.lostAfterClose(items); };
    const out = (batch: InvalidationBatch): InvalidationBatch => { if (seat.noted) this.notedLost.add(batch); return batch; };
    const committed = (committedAt?: number): void => {
      try { seat.committedAt ??= committedAt ?? Date.now(); bump(); noteIfClosed(planned); } catch { /* the follower never fails a write */ }
    };
    if (this.waiting.length >= FOLLOW_QUEUE_BOUND) {
      // Too many open seats: no seat, so nothing more is held in memory behind the stalled one. The watermark goes invalid now, and the write still
      // publishes its items when it completes, so a full pass that runs before it commits cannot hide it.
      this.invalidate('queue_overflow');
      let done = false;
      const fillNoSeat = (items: readonly Invalidation[], committedAt: number): void => {
        try {
          if (done) return;
          done = true;
          bump(items);
          noteIfClosed(items);
          this.publishBehindSeats(out({ seq: nextSeq(), committed_at: committedAt, items: mergeItems(items) }));
          this.dropUnread(seat);
        } catch { /* the follower never fails a write */ }
      };
      return Object.assign(fillNoSeat, { committed: (at?: number) => { committed(at); try { if (!done) this.holdUnread(seat); } catch { /* the follower never fails a write */ } } });
    }
    let release!: () => void;
    seat.done = new Promise<void>((resolve) => { release = resolve; });
    const seq = nextSeq();
    this.waiting.push(seat);
    if (this.sentQueued === 0) this.sendDepth(); // the child's status shows the follower behind while a sent write waits to publish
    let timedOut = false;
    let late = false;
    const fill = (items: readonly Invalidation[], committedAt: number): void => {
      try {
        if (seat.batch) {
          // The seat timed out, so a full pass may have run since; the write's own items still go out once, as a new batch behind every open seat,
          // or that pass's coverage would hide a row the write changed after it read.
          if (!timedOut || late) return;
          late = true;
          bump(items);
          noteIfClosed(items);
          this.publishBehindSeats(out({ seq: nextSeq(), committed_at: committedAt, items: mergeItems(items) }));
          this.dropUnread(seat);
          return;
        }
        clearTimeout(timer);
        bump(items);
        noteIfClosed(items);
        seat.batch = out({ seq, committed_at: committedAt, items: mergeItems(items) });
        release();
        this.sendSeated();
      } catch { /* the follower never fails a write */ }
    };
    const timer = setTimeout(() => {
      try {
        if (seat.batch) return;
        timedOut = true;
        if (seat.committedAt !== undefined) this.holdUnread(seat);
        seat.batch = { seq, committed_at: Date.now(), items: [{ kind: 'invalid', reason: 'pend_timeout' }] };
        release();
        this.sendSeated();
      } catch { /* the follower never fails a write */ }
    }, PEND_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    return Object.assign(fill, { committed: (at?: number) => { committed(at); try { if (timedOut && !late) this.holdUnread(seat); } catch { /* the follower never fails a write */ } } });
  }

  /** Holds a committed write that has no seat in `waiting` until its read publishes (`dropUnread`). It gets no timer: its fill always comes, with its rows or the failed-read fallback. */
  private holdUnread(seat: Seat): void {
    if (this.unread.has(seat)) return;
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    this.unread.set(seat, { done, release });
    this.sendDepth();
  }

  private dropUnread(seat: Seat): void {
    const held = this.unread.get(seat);
    if (!held) return;
    this.unread.delete(seat);
    held.release();
    this.sendDepth();
  }

  /** What still waits to reach the child: queued batches, open seats and the batches behind them. The child's status counts it (`queue_depth`). */
  private backlog(): number { return this.queue.length + this.waiting.length + this.unread.size; }

  /**
   * The earliest commit time still held here, or null: a queued batch, the batch being read and sent, a batch behind a seat, or a seat whose call committed.
   * Seats queue batches in send order, not commit order, so the child may apply a later commit first; `through` stops before this (follow-child.ts
   * `advanceThrough`). A seat whose call has not committed holds nothing: its write commits after now, and everything behind it waits. `sentAll`: the batch
   * being sent has no rows left to send (its last apply line carries this), so it no longer holds its own time.
   */
  private heldFrom(sentAll = false): number | null {
    let from = Infinity;
    for (const b of this.queue) from = Math.min(from, b.committed_at);
    if (this.current && !sentAll) from = Math.min(from, this.current.committed_at);
    for (const w of this.waiting) from = Math.min(from, w.batch?.committed_at ?? w.committedAt ?? Infinity);
    for (const w of this.unread.keys()) from = Math.min(from, w.committedAt ?? Infinity);
    return Number.isFinite(from) ? from : null;
  }

  /** Tells the child the backlog and the earliest commit time still held here, when either changed since it was last told. */
  private sendDepth(): void {
    const queued = this.backlog();
    const held = this.heldFrom();
    if ((queued !== this.sentQueued || held !== this.sentHeld) && this.send({ t: 'depth', queued, held_from: held })) { this.sentQueued = queued; this.sentHeld = held; }
  }

  /** Queues every filled batch at the front of the seats, in order. */
  private sendSeated(): void { while (this.waiting[0]?.batch) this.enqueue(this.waiting.shift()!.batch!); }

  /** A batch that must not pass an open seat: queued behind them when any is open, else sent on (after `close()`, at once: it is only recorded as lost). */
  private publishBehindSeats(batch: InvalidationBatch): void {
    if (this.closed || this.waiting.length === 0) { this.enqueue(batch); return; }
    if (this.waiting.length >= FOLLOW_QUEUE_BOUND) { this.invalidate('queue_overflow'); return; }
    this.waiting.push({ batch });
  }

  /** Nothing published is still queued or being read and sent, no sent write waits to publish, and no lost send waits to be reported as an invalidation. */
  idle(): boolean { return this.queue.length === 0 && this.draining === null && this.waiting.length === 0 && this.unread.size === 0 && this.pendingInvalid === null; }

  /** Why `idle()` cannot become true by waiting: a lost send is waiting to be reported with the next batch, and none is queued or pending. */
  blocked(): string | null { return this.queue.length === 0 && this.draining === null && this.waiting.length === 0 && this.unread.size === 0 ? this.pendingInvalid : null; }

  /** Resolves when every sent write has published and everything published so far has been read and sent (or shed). */
  async settle(): Promise<void> {
    await Promise.all([...this.waiting.map((w) => w.done), ...[...this.unread.values()].map((u) => u.done)]); // the writes sent so far, not later ones: a steady stream of writes cannot hold this forever
    while (this.draining) await this.draining;
  }

  /** A mark for `quietSince`: -1 while a sent write waits to publish. */
  quietMark(): number { return this.waiting.length ? -1 : this.pends; }

  /** True when no write has waited to publish since `mark` was taken: nothing the store lacked then was still on its way. */
  quietSince(mark: number): boolean { return mark >= 0 && this.waiting.length === 0 && this.pends === mark; }

  /**
   * The coverage watermark must go invalid: something was lost or cannot be described. With a `relation` only that
   * relation is dirty, and the child holds the obligation until a pass for it repairs it; if that line is lost the
   * whole watermark goes invalid instead.
   */
  invalidate(reason: string, relation?: string, committedAt?: number): void {
    const sent = this.send({ t: 'watermark', valid: false, reason, ...(relation ? { relation } : {}), ...(relation && committedAt !== undefined ? { committed_at: committedAt } : {}) });
    if (sent && relation) return;
    this.lastInvalidatedAt = Date.now();
    if (!sent) { this.pendingInvalid ??= relation ? 'relation_dirty_shed' : reason; this.lost(relation ? 'relation_dirty_shed' : reason); }
  }

  private send(message: Record<string, unknown>): boolean {
    try { return this.o.send(JSON.stringify(message) + '\n'); } catch { return false; }
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length) {
        const batch = this.queue.shift()!;
        this.current = batch;
        try { await this.process(batch); } catch (error) { this.invalidate(`read_failed:${error instanceof Error ? error.name : 'unknown'}`); } finally { this.current = null; }
      }
      this.sendDepth();
    } finally { this.draining = null; }
  }

  private plan(): Promise<Map<string, SeedRelationPlan>> {
    this.planCache ??= this.o.rpc<SeedPlan>('seedPlan', {}, 30_000).then((p) => (this.planNow = new Map(p.relations.map((r) => [r.relation, r]))), (error) => { this.planCache = null; throw error; });
    return this.planCache;
  }

  private async process(batch: InvalidationBatch): Promise<void> {
    if (this.lastSeq !== null && batch.seq !== this.lastSeq + 1) this.invalidate('seq_gap');
    this.lastSeq = batch.seq;
    if (!this.probed) { this.probed = true; try { this.o.onFirstBatch?.(); } catch { /* best effort */ } }
    if (this.pendingInvalid && this.send({ t: 'watermark', valid: false, reason: this.pendingInvalid })) this.pendingInvalid = null;
    this.noteFolderRules([]);
    if (batch.items.length === 0) return; // a pended write that changed nothing: its batch keeps `seq` whole
    const plan = await this.plan();
    const byRelation = new Map<string, RowsItem[]>();
    // One relation mark per relation per batch: the child adds one lag sample per mark, so a mark per selector (a bulk
    // delete by slug) would add many fast samples for one write and could pull the lag p99 under criterion 1's limit.
    const dirtied = new Set<string>();
    let marksClosed = false;
    const dirty = (relation: string): void => {
      if (dirtied.has(relation)) return;
      dirtied.add(relation);
      this.invalidate('relation_dirty', relation, batch.committed_at);
      try { this.o.onDirty?.(relation); } catch { /* best effort */ }
    };
    for (const item of batch.items) {
      if (item.kind === 'invalid') { this.reads.clear(); this.invalidate(`invalid:${item.reason}`); }
      else if (item.kind === 'relation') {
        if (!plan.has(item.relation)) continue;
        dirty(item.relation);
        if (item.relation === 'owner_only_marks' && !marksClosed) { marksClosed = true; await this.closeMarks(batch, plan); }
      } else if (plan.has(item.relation)) {
        // A delete names the rows it removed only when its selector is the relation's whole key; otherwise the relation is rechecked.
        if (item.deletes && !selectsKey(item, plan.get(item.relation)!)) { dirty(item.relation); continue; }
        byRelation.set(item.relation, [...(byRelation.get(item.relation) ?? []), item]);
      }
    }
    const relations = [...byRelation];
    for (const [i, [relation, items]] of relations.entries()) await this.applyRows(batch, plan.get(relation)!, items, i === relations.length - 1);
  }

  private readPlan(rp: SeedRelationPlan, tx: BrainEngine): Promise<DigestPlan> {
    let read = this.reads.get(rp.relation);
    if (!read) {
      const extra = rp.relation === 'facts' && this.hasFingerprints
        ? [`gbrain_fact_fingerprint(t."fact") AS fp0`, `gbrain_fact_fingerprint_v1(t."fact") AS fp1`] : [];
      read = relationRead(tx, rp.relation, rp.key, extra);
      this.reads.set(rp.relation, read);
      read.catch(() => this.reads.delete(rp.relation));
    }
    return read;
  }

  /** Reads and sends `items` of one relation; `last`: no other relation of `batch` is sent after it. */
  private async applyRows(batch: InvalidationBatch, rp: SeedRelationPlan, items: RowsItem[], last: boolean): Promise<void> {
    const generation = nextGeneration();
    const found = new Map<string, ReadRow>();
    const wanted = new Map<string, string[]>();
    let read!: DigestPlan;
    // The held flag is a catalog comment no row shows, and a source row cannot say whether the primary's sources trigger
    // ran (a sync timestamp leaves it alone): a batch of sources or marks carries the primary's own flag, read in the same
    // snapshot as its rows, and the child holds before it stores them.
    let held = false;
    // Outside the snapshot: a single-connection engine cannot run a second query while its transaction is open.
    if (rp.relation === 'facts') this.hasFingerprints ??= await this.o.reads.read((tx) => hasFingerprintFunctions(tx));
    // A login whose reads of the marks row-level security limits (or that cannot select them) sees no row for a mark the
    // primary keeps, and a row not found is applied as a delete. The marks the batch names are stored as hidden instead
    // (`hiddenMarkRows`: the store hides the row whatever the mark was), the marks go dirty, and a reconcile pass that reads
    // them in full replaces them with the primary's own. The held flag does not come from the marks, so it is copied either way.
    // Every other relation is read the same way under the reads-complete test of the tables its read touches (the test
    // reconcile runs, `relationReadsExpr`): a login that row-level security limits reads no row for a row the primary keeps,
    // and that is not proof of a delete. The batch then sends nothing for the relation, which stays dirty (`reads_limited`),
    // so the shadow keeps every row it holds and a reconcile pass that reads the relation in full repairs it. A read that
    // Postgres refuses (a revoked SELECT) fails the batch and invalidates the whole watermark.
    // The marks are read in the same statement as the check again: Postgres checks role membership against the live
    // catalog, so a membership revoked after the first check filters the read beside it.
    let marksUnreadable = false;
    let limited = false;
    let closeAll = false;
    await this.o.reads.read(async (tx, query, marks) => {
      if (rp.relation === 'sources' || rp.relation === 'owner_only_marks') held = await primaryOwnerOnlyHeld(query);
      marksUnreadable = rp.relation === 'owner_only_marks' && await marksUnreadableInSnapshot(query, marks);
      read = await this.readPlan(rp, tx);
      if (sortKeyUnsupported(read.key)) return;
      const groups = new Map<string, { columns: string[]; tuples: string[][] }>();
      for (const item of items) {
        const columns = Object.keys(item.selector).sort();
        const group = groups.get(columns.join('\0')) ?? { columns, tuples: [] };
        group.tuples.push(columns.map((c) => item.selector[c]!));
        groups.set(columns.join('\0'), group);
        for (const key of item.before_keys ?? []) wanted.set(JSON.stringify(key), key);
        if (item.deletes) { const key = rp.key.map((k) => item.selector[k]!); wanted.set(JSON.stringify(key), key); } // gone from the primary: deleted from the store
      }
      const guard = rp.relation !== 'owner_only_marks' ? relationReadsExpr(rp.relation) : marksUnreadable ? null : await marksReadableExpr(query);
      let readable = !marksUnreadable;
      for (const { columns, tuples } of groups.values()) if (readable) readable = await this.readWhere(tx, read, columns, tuples, found, guard);
      const before = [...wanted.values()].filter((k) => k.length === read.key.length);
      if (readable && before.length) readable = await this.readWhere(tx, read, read.key.map((k) => k.name), before, found, guard);
      if (readable) return;
      found.clear();
      if (rp.relation !== 'owner_only_marks') { limited = true; return; }
      marksUnreadable = true;
      for (const [json, row] of this.hiddenMarkRows(read, groups, wanted)) found.set(json, row);
      // A selector that names no whole mark (only a table, say) cannot be hidden row by row: the whole table closes below.
      closeAll = !namesWholeMarks(read.key, groups);
    }, { lock: relationTables(rp.relation) });
    if (marksUnreadable || limited) {
      this.invalidate(limited ? 'reads_limited' : 'owner_only_marks_unreadable', rp.relation, batch.committed_at);
      try { this.o.onDirty?.(rp.relation); } catch { /* best effort */ }
      // The apply below carries the flag too, but a batch that names no whole mark sends none.
      if (held) await this.o.rpc<boolean>('holdOwnerOnly', {}, 30_000).catch(() => this.invalidate('owner_only_held_unrecorded', rp.relation, batch.committed_at));
      if (limited) return;
    }
    if (sortKeyUnsupported(read.key)) { this.invalidate(`sort_key_unsupported:${rp.relation}`); return; }
    // A close sends more rows of this batch after these, so these do not carry the batch's last line.
    if (!this.sendRows(batch, rp, read, generation, found, wanted, held, last && !closeAll)) return;
    if (closeAll) await this.closeMarks(batch, await this.plan());
  }

  /**
   * Sends the rows `found` and the deletes of the keys `wanted` for one relation, in chunks; false when a chunk was lost (the
   * watermark is already invalid). `last`: no other row of `batch` is sent after these, so the final chunk carries that.
   */
  private sendRows(batch: InvalidationBatch, rp: SeedRelationPlan, read: DigestPlan, generation: number, found: Map<string, ReadRow>, wanted: Map<string, string[]>, held: boolean, last: boolean, sample = true): boolean {
    const tuples = new Map<string, string[]>([...wanted].filter(([, k]) => k.length === read.key.length));
    for (const row of found.values()) tuples.set(JSON.stringify(row.key), row.key);
    const entries = [...tuples.values()].map((tuple) => ({ tuple, sort: sortKey(read.key, tuple).toString('hex'), row: found.get(JSON.stringify(tuple)) }))
      .sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
    let chunk: typeof entries = [];
    let bytes = 0;
    const flush = (final: boolean): boolean => {
      if (!chunk.length) return true;
      const withRows = chunk.filter((e) => e.row);
      const keys: SeedFollowKey[] = chunk.map((e) => ({ sort: e.sort, key: Object.fromEntries(read.key.map((k, i) => [k.name, e.tuple[i]!])) }));
      const message = {
        t: 'apply', seq: batch.seq, committed_at: batch.committed_at, relation: rp.relation, generation, keys,
        rows: withRows.map((e) => e.row!.values),
        digests: withRows.map((e) => ({ sort: e.sort, digest: rowDigest(e.row!.values).toString('hex') })),
        ...(withRows.some((e) => e.row!.fp) ? { fp: withRows.map((e) => e.row!.fp ?? null) } : {}),
        ...(held ? { held: true } : {}),
        ...(sample ? {} : { sample: false }),
        queued: this.backlog(),
        held_from: this.heldFrom(last && final),
      };
      chunk = []; bytes = 0;
      if (this.send(message)) { this.sentQueued = message.queued; this.sentHeld = message.held_from; return true; }
      this.lastInvalidatedAt = Date.now();
      this.pendingInvalid ??= 'apply_shed';
      this.lost('apply_shed');
      return false;
    };
    for (const [i, entry] of entries.entries()) {
      chunk.push(entry);
      bytes += entry.row ? JSON.stringify(entry.row.values).length : 64;
      if ((chunk.length >= FOLLOW_CHUNK_KEYS || bytes >= FOLLOW_CHUNK_BYTES) && !flush(i === entries.length - 1)) return false;
    }
    return flush(true);
  }

  /**
   * A batch invalidated the whole owner-only marks table, or named marks no selector spells out: the copy cannot tell which rows
   * the primary protects now, and a login that reads only some marks (or none) cannot say either. While the primary's guard is
   * on (its held flag, or an owner-only source this login reads, so a lost flag comment does not open it) the copy stores one
   * closure mark, the global mark `* shadow_closure` the primary never writes: the store then hides every page, fact, take and
   * timeline entry, including a row stored after the mark (rust `owner_only_marks::CLOSURE`). The mark carries the primary's
   * held flag, so the child holds before it stores it. The relation is already dirty, so a pass that reads every mark removes
   * the closure once the whole walk ends, and the rows open again (reconcile.ts `clearClosure`: an interval of the walk keeps
   * it, and a walk that stops, that continues another process's walk, or that started before a newer closure leaves it); a
   * pass whose reads are limited deletes nothing, so the table stays closed. The guard reads the held flag first, from the
   * catalog: a held primary closes whatever this login may read, and a login that cannot read the sources closes too. A primary whose guard is off, or that has no marks table, protects nothing by marks, so nothing
   * is closed for it and the marks table is never read. The mark is maintenance, not a followed write: it adds no lag sample,
   * and it never carries the batch's last line (the depth the drain sends after the batch releases its time).
   */
  private async closeMarks(batch: InvalidationBatch, plan: Map<string, SeedRelationPlan>): Promise<void> {
    const rp = plan.get('owner_only_marks');
    if (!rp) return;
    const readGuard = () => this.o.reads.read(async (tx, query) => {
      const guard = await primaryOwnerOnlyGuard(query);
      return guard.guarded && guard.marks ? { held: guard.held, read: await this.readPlan(rp, tx) } : null;
    }, { lock: relationTables(rp.relation) });
    // A SELECT on the sources revoked between the guard's privilege check and its read of them fails that read (42501): the
    // read runs once more, and its check then finds the sources unreadable and closes.
    const closing = await readGuard().catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === '42501') return readGuard();
      throw error;
    });
    if (!closing) return;
    const { held, read } = closing;
    const row = sortKeyUnsupported(read.key) ? null : closureMarkRow(read);
    if (!row) { this.invalidate(`sort_key_unsupported:${rp.relation}`); return; }
    this.sendRows(batch, rp, read, nextGeneration(), new Map([[JSON.stringify(row.key), row]]), new Map(), held, false, false);
  }

  /**
   * The marks a batch names, as rows that exist: a mark the follower cannot read is kept, not deleted, so the store hides
   * the row it names. A selector that does not name whole marks adds none (the marks stay dirty for the pass).
   */
  private hiddenMarkRows(read: DigestPlan, groups: Map<string, { columns: string[]; tuples: string[][] }>, wanted: Map<string, string[]>): Map<string, ReadRow> {
    const names = read.key.map((k) => k.name);
    const keys = [...wanted.values()].filter((k) => k.length === names.length);
    for (const { columns, tuples } of groups.values()) if (columns.length === names.length && names.every((n) => columns.includes(n))) keys.push(...tuples.map((t) => names.map((n) => t[columns.indexOf(n)]!)));
    const rows = new Map<string, ReadRow>();
    for (const key of keys) rows.set(JSON.stringify(key), hiddenMark(read, key));
    return rows;
  }

  /**
   * The rows of `read` whose `columns` equal one of `tuples` (text), added to `into` by primary key. With `guard` (a SQL
   * test), each read runs it in the same statement and the call returns false, adding nothing more, once it is false.
   */
  private async readWhere(tx: BrainEngine, read: DigestPlan, columns: string[], tuples: string[][], into: Map<string, ReadRow>, guard: string | null = null): Promise<boolean> {
    const types = columns.map((c) => read.columns.find((m) => m.name === c)?.type ?? read.key.find((m) => m.name === c)?.type);
    const typed = types.map((type) => type !== undefined && TYPED.has(type) ? type : null);
    const left = columns.map((c, i) => typed[i] ? `t.${quoteIdent(c)}` : `t.${quoteIdent(c)}::text`).join(', ');
    const right = columns.map((_, i) => typed[i] ? `u.c${i}::${typed[i]}` : `u.c${i}`).join(', ');
    const where = `${read.select} WHERE (${left}) IN (SELECT ${right} FROM unnest(${columns.map((_, i) => `$${i + 1}::text[]`).join(', ')}) AS u(${columns.map((_, i) => `c${i}`).join(', ')}))`;
    // The guarded form returns one row with no key when nothing matches, so the test's value always comes back.
    const sql = guard === null ? `/* shadow-follow read */ ${where}`
      : `/* shadow-follow read */ SELECT coalesce((${guard}), false)::text AS follow_guard, r.* FROM (SELECT 1) AS g LEFT JOIN LATERAL (${where}) AS r ON true`;
    for (let from = 0; from < tuples.length; from += FOLLOW_CHUNK_KEYS) {
      const part = tuples.slice(from, from + FOLLOW_CHUNK_KEYS);
      const rows = await tx.executeRaw<Record<string, string | null>>(sql, columns.map((_, i) => part.map((t) => t[i]!)));
      if (guard !== null && rows[0]?.follow_guard !== 'true') return false;
      for (const r of rows) {
        if (guard !== null && r.k0 == null) continue;
        const values: Record<string, string | null> = {};
        read.columns.forEach((c, i) => { values[c.name] = r[`c${i}`] ?? null; });
        const key = read.key.map((_, i) => r[`k${i}`] as string);
        into.set(JSON.stringify(key), { key, values, ...(r.fp0 != null ? { fp: [r.fp0, r.fp1 as string] as FingerprintPair } : {}) });
      }
    }
    return true;
  }
}
