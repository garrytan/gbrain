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
import { primaryOwnerOnlyHeld, relationRead } from './seed.ts';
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
const TYPED = new Set(['smallint', 'integer', 'bigint', 'uuid', 'text', 'character varying']);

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

  private enqueue(batch: InvalidationBatch): void {
    try {
      if (this.closed) { this.noteLost(batch); return; }
      if (this.queue.length >= FOLLOW_QUEUE_BOUND) { this.invalidate('queue_overflow'); return; }
      this.queue.push(batch);
      this.draining ??= new Promise<void>((resolve) => setImmediate(() => { void this.drain().finally(resolve); }));
    } catch { /* the follower never fails a write */ }
  }

  /** A write after `close()`: recorded as lost at once, unless it names only relations outside the seed plan (a lease, a queue), which the store never follows. */
  private lostAfterClose(items: readonly Invalidation[], reason = 'published_after_close'): void {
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

  /** Whether the follower applies rows of `relation` (its seed plan, once read); false before the plan is read. */
  applies(relation: string): boolean { return this.planNow?.has(relation) === true; }

  private plan(): Promise<Map<string, SeedRelationPlan>> {
    this.planCache ??= this.o.rpc<SeedPlan>('seedPlan', {}, 30_000).then((p) => (this.planNow = new Map(p.relations.map((r) => [r.relation, r]))), (error) => { this.planCache = null; throw error; });
    return this.planCache;
  }

  private async process(batch: InvalidationBatch): Promise<void> {
    if (this.lastSeq !== null && batch.seq !== this.lastSeq + 1) this.invalidate('seq_gap');
    this.lastSeq = batch.seq;
    if (!this.probed) { this.probed = true; try { this.o.onFirstBatch?.(); } catch { /* best effort */ } }
    if (this.pendingInvalid && this.send({ t: 'watermark', valid: false, reason: this.pendingInvalid })) this.pendingInvalid = null;
    if (batch.items.length === 0) return; // a pended write that changed nothing: its batch keeps `seq` whole
    const plan = await this.plan();
    const byRelation = new Map<string, RowsItem[]>();
    // One relation mark per relation per batch: the child adds one lag sample per mark, so a mark per selector (a bulk
    // delete by slug) would add many fast samples for one write and could pull the lag p99 under criterion 1's limit.
    const dirtied = new Set<string>();
    const dirty = (relation: string): void => {
      if (dirtied.has(relation)) return;
      dirtied.add(relation);
      this.invalidate('relation_dirty', relation, batch.committed_at);
      try { this.o.onDirty?.(relation); } catch { /* best effort */ }
    };
    for (const item of batch.items) {
      if (item.kind === 'invalid') { this.reads.clear(); this.invalidate(`invalid:${item.reason}`); }
      else if (item.kind === 'relation') {
        if (plan.has(item.relation)) dirty(item.relation);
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
    await this.o.reads.read(async (tx, query) => {
      if (rp.relation === 'sources' || rp.relation === 'owner_only_marks') held = await primaryOwnerOnlyHeld(query);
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
      for (const { columns, tuples } of groups.values()) await this.readWhere(tx, read, columns, tuples, found);
      const before = [...wanted.values()].filter((k) => k.length === read.key.length);
      if (before.length) await this.readWhere(tx, read, read.key.map((k) => k.name), before, found);
    });
    if (sortKeyUnsupported(read.key)) { this.invalidate(`sort_key_unsupported:${rp.relation}`); return; }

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
      if ((chunk.length >= FOLLOW_CHUNK_KEYS || bytes >= FOLLOW_CHUNK_BYTES) && !flush(i === entries.length - 1)) return;
    }
    flush(true);
  }

  /** The rows of `read` whose `columns` equal one of `tuples` (text), added to `into` by primary key. */
  private async readWhere(tx: BrainEngine, read: DigestPlan, columns: string[], tuples: string[][], into: Map<string, ReadRow>): Promise<void> {
    const types = columns.map((c) => read.columns.find((m) => m.name === c)?.type ?? read.key.find((m) => m.name === c)?.type);
    const typed = types.map((type) => type !== undefined && TYPED.has(type) ? type : null);
    const left = columns.map((c, i) => typed[i] ? `t.${quoteIdent(c)}` : `t.${quoteIdent(c)}::text`).join(', ');
    const right = columns.map((_, i) => typed[i] ? `u.c${i}::${typed[i]}` : `u.c${i}`).join(', ');
    const sql = `/* shadow-follow read */ ${read.select} WHERE (${left}) IN (SELECT ${right} FROM unnest(${columns.map((_, i) => `$${i + 1}::text[]`).join(', ')}) AS u(${columns.map((_, i) => `c${i}`).join(', ')}))`;
    for (let from = 0; from < tuples.length; from += FOLLOW_CHUNK_KEYS) {
      const part = tuples.slice(from, from + FOLLOW_CHUNK_KEYS);
      const rows = await tx.executeRaw<Record<string, string | null>>(sql, columns.map((_, i) => part.map((t) => t[i]!)));
      for (const r of rows) {
        const values: Record<string, string | null> = {};
        read.columns.forEach((c, i) => { values[c.name] = r[`c${i}`] ?? null; });
        const key = read.key.map((_, i) => r[`k${i}`] as string);
        into.set(JSON.stringify(key), { key, values, ...(r.fp0 != null ? { fp: [r.fp0, r.fp1 as string] as FingerprintPair } : {}) });
      }
    }
  }
}
