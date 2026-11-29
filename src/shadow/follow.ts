/**
 * The producer half of shadow follow (plan PR 1): turns the wrapper's view of primary writes into invalidation
 * batches (invalidations.ts), published once the write is durable.
 *
 * A write member is planned from its arguments (write-map.ts), and the primary call runs in the same tick as the wrapper
 * call: the follower never delays a primary call, so a later call can never reach the database ahead of it. Outside a
 * transaction, page refs become page ids by a read AFTER the call resolves, before its items are published (a page the
 * call removed or renamed is then not found, and that target is relation-level). The call's outcome reaches its caller
 * without waiting for that read; the write holds its place in the sink's batch order from the moment it is sent (`pend`).
 * A target that can delete rows carries `deletes`: the follower deletes the row its selector names when the selector is
 * the relation's whole key, and rechecks the relation otherwise. Inside a transaction a write whose rows need a query
 * (a page ref or a delete) is relation-level (`pre_read_busy`). The primary call's outcome is returned as is. Items go to the innermost open frame: a nested transaction frame merges into its parent
 * when it resolves and is dropped when it rejects, and the outermost frame publishes after the commit. A write outside
 * any transaction publishes right after it resolves; if it rejects it publishes the relation-level answer for the
 * tables it may have touched, because part of its work (a failure receipt) may have committed on its own.
 *
 * Every step here is fail-open: a planning, page-id read or publish failure becomes a relation-level item or nothing, never
 * an error for the caller, and nothing awaits the sink. Outside a transaction the page-id read and the write are not on one
 * connection, so a concurrent writer can delete or recreate the page in between; the item is then relation-level, or names
 * the new page while the change to the old one is published by that writer's own delete.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Invalidation, InvalidationSink, SeatFill } from './invalidations.ts';
import { mergeItems, publishItems } from './invalidations.ts';
import { sqlWrites } from './sql-writes.ts';
import { memberKind, PageRef, WRITE_MAP, type Target, type WriteSpec } from './write-map.ts';
import { JOURNAL_MEMBER_STATEMENTS } from './write-capture.ts';

/**
 * Persistence-journal members the follower does not treat as a write it cannot describe (an `invalid` item). Named one by
 * one: a member is exempt only when it is on this list. Each sends only the statements listed for it in
 * JOURNAL_MEMBER_STATEMENTS (write-capture.ts), and what those statements write is published as relation items instead:
 * a table the store copies goes relation-dirty (a dirty pass re-reads it), and a table it does not copy (the journal's
 * counters, requests and effects) changes nothing. A statement the parser cannot read, or one that writes anything but a
 * named table, makes the member an ordinary unmapped write again. Every other unmapped member still publishes `invalid`.
 */
export const JOURNAL_BOOKKEEPING_MEMBERS: readonly string[] = [
  'declarePersistence', 'lockPersistenceCounters', 'completeWriteRow', 'insertPublicationEffects',
  'completeEffectRow', 'setEffectTransactionLimits', 'lockEffectGuard', 'lockEffectClaimRow',
];
const JOURNAL_ALLOWED: ReadonlySet<string> = new Set(JOURNAL_BOOKKEEPING_MEMBERS);

/** The relation items for what `statements` write, or null when any cannot be read or writes something unnamed. */
export function journalWriteItems(statements: readonly string[] | undefined): Invalidation[] | null {
  if (!statements?.length) return null;
  const items: Invalidation[] = [];
  for (const sql of statements) {
    let writes; try { writes = sqlWrites(sql); } catch { return null; }
    for (const w of writes) {
      if (w.kind !== 'relation') return null;
      items.push({ kind: 'relation', relation: w.relation, reason: 'journal_bookkeeping' });
    }
  }
  return mergeItems(items);
}

const journalCache = new Map<string, Invalidation[] | null>();
/** What an allow-listed journal member publishes instead of `invalid`; null for every other member. */
export function journalItems(name: string): Invalidation[] | null {
  if (!JOURNAL_ALLOWED.has(name)) return null;
  if (!journalCache.has(name)) journalCache.set(name, journalWriteItems(JOURNAL_MEMBER_STATEMENTS.get(name)));
  return journalCache.get(name)!;
}

export interface FollowOptions {
  sink: InvalidationSink;
  /**
   * Whether writes are captured; default the shadow sink's `active()`. attach.ts keeps capture on through the close, after
   * the supervisor stopped, so a write a later before-disconnect callback makes still reaches the closed follower and is
   * recorded as lost (no seal is taken over it).
   */
  active?: () => boolean;
}

/** Items collected inside one open transaction (or reserved connection). */
export interface Frame {
  readonly items: Invalidation[];
  readonly parent: Frame | null;
  /** On the outermost frame: renames sent inside its transaction or reserved connection (`beginRename`); they count as running until it ends. */
  renames?: number;
  /** Set on the outermost frame once its scope settled: a rename sent on it later (a call on a closed transaction) runs only until it settles. */
  ended?: boolean;
}

export interface FollowContext {
  follow: FollowOptions;
  shadowActive: () => boolean;
  /** The raw engine or transaction engine the wrapped call runs on. */
  engine: any;
  frame: Frame | null;
  inTransaction: boolean;
  /** The outermost transaction's call lane (wrapper.ts). `plan` no longer takes it: inside a transaction no pre-read runs, so no hold is ever closed on it. */
  lane?: TxLane;
}

/**
 * The member calls of one outermost transaction, as the wrapper sees them. A savepoint that is rolled back undoes every statement sent on the
 * connection while it was open, whoever sent it, so a pre-read takes the lane: it waits for the calls already running, holds every later call
 * until its own write has been sent, and only then reads.
 */
export interface TxLane {
  /** Calls started and not yet settled; `callback`: the call took a function (a nested transaction, a bounded read), which may be waiting for a call held behind the gate. */
  running: Set<LaneEntry>;
  /** Set while any hold is closed; resolves when one of them opens (a waiter then checks again whether a hold still applies to it). */
  gate: Promise<void> | null;
  /** The closed holds (`holdLane`). */
  holds: LaneHold[];
  /** Calls held while a hold applies to them, in call order, each with the lane call it was made from; opening a hold starts, in order, every one no hold applies to any more. */
  waiters: Array<(() => void) & { entry?: LaneEntry }>;
}

/**
 * One closed hold on a lane. A pre-read's own hold (`except` unset) holds every later call while its savepoint is open. A pre-read that first waits for running
 * nested transactions holds every later call except those made inside one of `except`: those transactions must be able to finish, and the write waiting for them
 * keeps its place ahead of the transaction's later calls, as the driver's queue kept it.
 */
export interface LaneHold { except?: LaneEntry[] }

/** How long a pre-read waits for the calls already running on its transaction before it gives up (the item is then relation-level). */
export const PRE_READ_WAIT_MS = 2_000;

export const newTxLane = (): TxLane => ({ running: new Set(), gate: null, holds: [], waiters: [] });

/** One member call in a lane. `parent`: the lane call it was started from (a call inside a nested transaction's callback has that transaction's entry). */
export interface LaneEntry { callback: boolean; done: Promise<void>; parent?: LaneEntry; /** Set while this call's pre-read waits for these running nested transactions: a call started inside one of them never waits for it. */ waitingFor?: LaneEntry[] }
/** True when `entry` is `of` or was started, at any depth, from inside it. */
export const startedWithin = (entry: LaneEntry | undefined, of: LaneEntry): boolean => { for (let e = entry; e; e = e.parent) if (e === of) return true; return false; };

/** The lane entry of the member call running now (wrapper.ts `laned` runs each call inside it), so a pre-read never counts its own call among the calls ahead of it. */
export const laneCall = new AsyncLocalStorage<LaneEntry>();

/** True when a closed hold of `lane` applies to a call made from `entry` (the lane call running where it is made; none at the transaction's own level). */
export const laneHeld = (lane: TxLane, entry: LaneEntry | undefined): boolean => lane.holds.some((h) => !h.except?.some((n) => startedWithin(entry, n)));

const gateSignals = new WeakMap<TxLane, () => void>();
const resetGate = (lane: TxLane): void => {
  gateSignals.get(lane)?.();
  if (!lane.holds.length) { lane.gate = null; gateSignals.delete(lane); return; }
  lane.gate = new Promise<void>((r) => { gateSignals.set(lane, r); });
};

/**
 * Closes a hold on `lane` (every later call, or every later call made outside `except`); the returned function opens it (once) and starts, in call order, each
 * held call no other hold applies to, so a call one of them starts that closes a hold again keeps the calls after it waiting.
 */
export function holdLane(lane: TxLane, except?: LaneEntry[]): () => void {
  const hold: LaneHold = except ? { except } : {};
  lane.holds.push(hold);
  resetGate(lane);
  let opened = false;
  return () => {
    if (opened) return;
    opened = true;
    lane.holds.splice(lane.holds.indexOf(hold), 1);
    resetGate(lane);
    for (let i = 0; i < lane.waiters.length;) {
      const waiter = lane.waiters[i]!;
      if (laneHeld(lane, waiter.entry)) { i++; continue; }
      lane.waiters.splice(i, 1);
      waiter();
    }
  };
}

/** True when every call settles within `ms`. */
async function settledWithin(calls: Promise<void>[], ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([Promise.all(calls).then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); })]); } finally { clearTimeout(timer); }
}

/** Selector-targeted rows beyond this many become one relation item. */
const MAX_TARGETS = 200;

const isThenable = (value: unknown): value is Promise<unknown> => !!value && typeof (value as { then?: unknown }).then === 'function';
const quote = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;
const relationItems = (relations: readonly string[], reason: string): Invalidation[] => relations.map((relation) => ({ kind: 'relation', relation, reason }));

export const isFollowActive = (ctx: FollowContext): boolean => {
  try { return ctx.shadowActive(); } catch { return false; }
};

/** Whether a call on this context may collect (a transaction engine without a frame was opened while follow was off). */
const collecting = (ctx: FollowContext): boolean => isFollowActive(ctx) && (!ctx.inTransaction || ctx.frame !== null);

function collect(ctx: FollowContext, items: Invalidation[]): void {
  try {
    if (items.length === 0) return;
    if (ctx.frame) ctx.frame.items.push(...items);
    else publishItems(ctx.follow.sink, items);
  } catch { /* fail open */ }
}

/** Rows of `relation` whose `cols` equal one of `tuples` (all text), as `{ sel, out }` with `out` the `outCols` as text. */
async function selectWhere(engine: any, relation: string, cols: string[], tuples: string[][], outCols: string[]): Promise<Array<{ sel: string[]; out: string[] }>> {
  const select = [...cols.map((c, i) => `t.${quote(c)}::text AS s${i}`), ...outCols.map((c, i) => `t.${quote(c)}::text AS o${i}`)].join(', ');
  const arrays = cols.map((_, i) => `$${i + 1}::text[]`).join(', ');
  const join = cols.map((c, i) => `t.${quote(c)}::text = u.c${i}`).join(' AND ');
  const sql = `/* shadow-follow page-id read */ SELECT ${select} FROM ${quote(relation)} t JOIN unnest(${arrays}) AS u(${cols.map((_, i) => `c${i}`).join(', ')}) ON ${join}`;
  const rows = (await engine.executeRaw(sql, cols.map((_, c) => tuples.map((tuple) => tuple[c]!)))) as Array<Record<string, unknown>>;
  return rows.map((row) => ({ sel: cols.map((_, i) => String(row[`s${i}`])), out: outCols.map((_, i) => String(row[`o${i}`])) }));
}

const pageKey = (ref: PageRef): string => `${ref.source_id}\u0000${ref.slug}`;

/**
 * Writes this process sends that can give a page's slug to another page while the first page lives on (a rename; raw SQL or an undescribed write on
 * `pages`), per sink. A page ref read after its write names the page the write changed only if no such write ran beside it: `seq` moves when one
 * starts and when it ends, `running` counts those not ended (one inside a transaction runs until the transaction ends).
 */
interface RenameState { seq: number; running: number }
const renameStates = new WeakMap<InvalidationSink, RenameState>();
function renameState(ctx: FollowContext): RenameState {
  let state = renameStates.get(ctx.follow.sink);
  if (!state) renameStates.set(ctx.follow.sink, (state = { seq: 0, running: 0 }));
  return state;
}
const RENAMES = new Set(['updateSlug']);
const outermost = (frame: Frame): Frame => { let f = frame; while (f.parent) f = f.parent; return f; };

/**
 * Marks a rename as running from now; the returned function (once) ends it. Inside an open transaction or a reserved connection it runs until the outermost
 * frame ends (`followScope`): a reserved connection's statements may sit in a transaction its own SQL opened (`BEGIN`), uncommitted until a later statement.
 * Outside both, or on a scope already ended, it runs until the call settles.
 */
function beginRename(ctx: FollowContext): () => void {
  const state = renameState(ctx);
  const root = ctx.frame ? outermost(ctx.frame) : null;
  if (root && !root.ended) {
    if (!root.renames) { state.running++; state.seq++; }
    root.renames = (root.renames ?? 0) + 1;
    return () => {};
  }
  state.running++;
  state.seq++;
  let ended = false;
  return () => { if (ended) return; ended = true; state.running--; state.seq++; };
}

/** Runs `call`, a rename, so it counts as running until it settles. Its result is returned as is. */
function renaming(ctx: FollowContext, call: () => unknown): () => unknown {
  return () => {
    const end = beginRename(ctx);
    let out: unknown;
    try { out = call(); } catch (error) { end(); throw error; }
    if (isThenable(out)) out.then(end, end);
    else end();
    return out;
  };
}

const RESERVED_TX = new Set(['transaction', 'transactionDirect']);
/** Whether a call named `name` with `args` may give a page's slug to another page: a rename, raw SQL on `pages` or SQL nothing can read, or a write nothing describes. */
function mayRename(name: string, args: unknown[]): boolean {
  if (RENAMES.has(name)) return true;
  const kind = memberKind(name);
  if (kind === 'raw') { try { return rawItems(args[0]).some((item) => item.kind === 'invalid' || item.relation === 'pages'); } catch { return true; } }
  return kind === 'schema' || (kind === 'unmapped' && !RESERVED_TX.has(name) && !journalItems(name));
}

/**
 * `transaction` on a reserved connection: its writes are not followed, but a rename in it can still hand a slug to another page while a page ref is
 * read. The first call in it that may rename (`mayRename`) marks a rename as running until the transaction settles, or, sent after it settled, until
 * the call settles. Nested transactions are watched the same way. The outcome is returned as is.
 */
export function followReservedTransaction(ctx: FollowContext, transaction: Function): Function {
  return function reservedTransaction(this: unknown, callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== 'function' || !isFollowActive(ctx)) return transaction.apply(ctx.engine, [callback, ...rest]);
    const standalone: FollowContext = { ...ctx, frame: null, inTransaction: false };
    let end: (() => void) | null = null;
    let settled = false;
    const finish = (): void => { settled = true; end?.(); };
    const watch = (tx: unknown): unknown => (!tx || typeof tx !== 'object' ? tx : new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function' || typeof prop !== 'string') return value;
        // A function proxy, not a new function: a callable handle (the driver's `sql`) keeps its own members (`sql.unsafe`).
        if (RESERVED_TX.has(prop)) return new Proxy(value, { apply: (fn, _this, [cb, ...more]: unknown[]) => Reflect.apply(fn, target, [typeof cb === 'function' ? (inner: unknown) => cb(watch(inner)) : cb, ...more]) });
        return new Proxy(value, {
          apply: (fn, _this, args: unknown[]) => {
            let renames = true;
            try { renames = mayRename(prop, args); } catch { /* treat it as a rename */ }
            if (!renames) return Reflect.apply(fn, target, args);
            if (settled) return renaming(standalone, () => Reflect.apply(fn, target, args))();
            end ??= beginRename(standalone);
            return Reflect.apply(fn, target, args);
          },
        });
      },
    }));
    let out: unknown;
    try { out = transaction.apply(ctx.engine, [(tx: unknown) => (callback as (tx: unknown) => unknown)(watch(tx)), ...rest]); } catch (error) { finish(); throw error; }
    if (isThenable(out)) out.then(finish, finish);
    else finish();
    return out;
  };
}

/** The rename position a page ref read after a call is checked against: null when a rename is running now (no read after the call can be trusted). */
const renameMark = (ctx: FollowContext): number | null => { const state = renameState(ctx); return state.running > 0 ? null : state.seq; };
const renamedSince = (ctx: FollowContext, mark: number | null): boolean => mark === null || renameState(ctx).seq !== mark;

/** Resolves page refs in targets to row items (a delete keeps `deletes`); reads page ids on `engine` after the call. Throws on a query failure. */
async function resolveTargets(engine: any, targets: Target[]): Promise<Invalidation[]> {
  const refs = new Map<string, PageRef>();
  for (const target of targets) for (const value of Object.values(target.sel ?? {})) if (value instanceof PageRef) refs.set(pageKey(value), value);
  const ids = new Map<string, string>();
  if (refs.size > 0) {
    const list = [...refs.values()];
    for (const row of await selectWhere(engine, 'pages', ['source_id', 'slug'], list.map((r) => [r.source_id, r.slug]), ['id'])) ids.set(`${row.sel[0]}\u0000${row.sel[1]}`, row.out[0]!);
  }
  return targets.map((target): Invalidation => {
    if (!target.sel) return { kind: 'relation', relation: target.relation, reason: 'relation_level' };
    const sel: Record<string, string> = {};
    for (const [column, value] of Object.entries(target.sel)) {
      const text = value instanceof PageRef ? ids.get(pageKey(value)) : value;
      if (text === undefined || text === null) return { kind: 'relation', relation: target.relation, reason: 'page_unresolved' };
      sel[column] = String(text);
    }
    return { kind: 'rows', relation: target.relation, selector: sel, before_keys: null, ...(target.del ? { deletes: true as const } : {}) };
  });
}

/** A plan: the items known at the call, and the targets whose page refs are read once the call resolves. */
interface Planned { items: Invalidation[]; after: Target[] }

const hasPageRef = (t: Target): boolean => Object.values(t.sel ?? {}).some((v) => v instanceof PageRef);

/**
 * Plans a non-late write. Never throws and never reads: any failure is the relation-level answer. A target that deletes rows carries `deletes`;
 * a target with page refs is resolved after the call, outside a transaction or reserved connection. Inside one, a write with either kind is
 * relation-level (`pre_read_busy`), so no savepoint read runs and no call of the transaction waits for one.
 */
function plan(ctx: FollowContext, spec: WriteSpec, args: unknown[]): Planned {
  const fallback = (reason: string): Planned => ({ items: relationItems(spec.tables, reason), after: [] });
  try {
    if (spec.late) return { items: [], after: [] };
    const targets = spec.plan ? spec.plan(args) : null;
    if (targets === null) return fallback('relation_level');
    if (targets.length > MAX_TARGETS) return fallback('too_many_rows');
    // Inside a transaction there is no read: a savepoint read could roll back a statement sent beside it (a store handle's). The written tables get
    // a table-level recheck instead.
    if ((ctx.inTransaction || ctx.frame) && targets.some((t) => t.del || hasPageRef(t))) return fallback('pre_read_busy');
    const planned: Planned = { items: [], after: [] };
    for (const t of targets) {
      if (!t.sel) planned.items.push({ kind: 'relation', relation: t.relation, reason: 'relation_level' });
      else if (hasPageRef(t)) planned.after.push(t);
      else planned.items.push({ kind: 'rows', relation: t.relation, selector: t.sel as Record<string, string>, before_keys: null, ...(t.del ? { deletes: true as const } : {}) });
    }
    return planned;
  } catch {
    return fallback('plan_failed');
  }
}

/** Items a `late` plan derives from the call's result. */
function lateItems(spec: WriteSpec, args: unknown[], result: unknown): Invalidation[] {
  try {
    if (!spec.late) return [];
    const targets = spec.plan ? spec.plan(args, result) : null;
    if (targets === null || targets.length > MAX_TARGETS) return relationItems(spec.tables, 'relation_level');
    return targets.map((t): Invalidation => ({ kind: 'rows', relation: t.relation, selector: t.sel as Record<string, string>, before_keys: null }));
  } catch {
    return relationItems(spec.tables, 'plan_failed');
  }
}

/**
 * Runs `call` at once, then collects `early` (plus `late(result)`, plus what `after` reads) once it resolves; a standalone rejection publishes
 * `onReject`. The call's outcome is returned as it arrives, never held for `after`: a caller holding the only connection (a PGLite transaction)
 * could otherwise wait on a read that waits on it. A write with `after` takes a seat on the sink before it is sent (`pend`, given `planned`),
 * so nothing published after it reaches the follower first, and fills it once the read is done. `after` never rejects.
 */
function track(ctx: FollowContext, call: () => unknown, early: Invalidation[], late: (result: unknown) => Invalidation[], onReject: Invalidation[], after?: () => Promise<Invalidation[]>, planned: Invalidation[] = []): unknown {
  let fill: SeatFill | null = null;
  if (after) { try { fill = ctx.follow.sink.pend?.([...early, ...planned]) ?? null; } catch { /* fail open */ } }
  const publish = (items: Invalidation[], committedAt: number): void => { try { if (fill) fill(items, committedAt); else collect(ctx, items); } catch { /* fail open */ } };
  const rejected = (): void => { if (fill) publish(onReject, Date.now()); else if (!ctx.inTransaction) collect(ctx, onReject); };
  const resolved = (result: unknown): void => {
    if (!after) { collect(ctx, [...early, ...late(result)]); return; }
    const committedAt = Date.now();
    try { fill?.committed?.(); } catch { /* fail open */ }
    const items = [...early, ...late(result)];
    void after().then((read) => publish([...items, ...read], committedAt));
  };
  let out: unknown;
  try { out = call(); } catch (error) { rejected(); throw error; }
  if (!isThenable(out)) { resolved(out); return out; }
  return out.then((result) => { resolved(result); return result; }, (error) => { rejected(); throw error; });
}

/** The wrapper for a member the write map covers or must report as unmapped. */
export function followWrite(ctx: FollowContext, name: string, fn: Function): Function {
  return function followedWrite(this: unknown, ...args: unknown[]) {
    const raw = () => fn.apply(ctx.engine, args);
    if (!collecting(ctx)) return raw();
    const kind = memberKind(name);
    const journal = kind === 'unmapped' ? journalItems(name) : null;
    if (journal) return track(ctx, raw, journal, () => [], journal);
    if (kind !== 'mapped') {
      const item: Invalidation = { kind: 'invalid', reason: `${kind === 'schema' ? 'schema_change' : 'unmapped_write'}:${name}` };
      return track(ctx, renaming(ctx, raw), [item], () => [], [item]);
    }
    const spec = WRITE_MAP[name]!;
    const rejectItems = relationItems(spec.tables, 'write_rejected');
    const planned = plan(ctx, spec, args);
    const late = (result: unknown) => lateItems(spec, args, result);
    const mark = renameMark(ctx); // taken before this call, which may itself be a rename
    const call = RENAMES.has(name) ? renaming(ctx, raw) : raw;
    if (!planned.after.length) return track(ctx, call, planned.items, late, rejectItems);
    // Page refs are read after the call, never before it: the call is sent in this tick, so no later call can reach the database first. A rename
    // running beside the call can hand the slug to another page before the read, so the read then names the wrong page: the target is relation-level.
    const level = (reason: string): Invalidation[] => planned.after.map((t): Invalidation => ({ kind: 'relation', relation: t.relation, reason }));
    const after = () => resolveTargets(ctx.engine, planned.after).then((read) => (renamedSince(ctx, mark) ? level('page_renamed') : read), () => level('post_read_failed'));
    return track(ctx, call, planned.items, late, rejectItems, after, level('planned'));
  };
}

const rawCache = new Map<string, Invalidation[]>();
function rawItems(sql: unknown): Invalidation[] {
  if (typeof sql !== 'string') return [{ kind: 'invalid', reason: 'unparsable:non_string_sql' }];
  const hit = rawCache.get(sql);
  if (hit) return hit;
  const items = mergeItems(sqlWrites(sql).map((w): Invalidation => (w.kind === 'relation' ? { kind: 'relation', relation: w.relation, reason: 'raw_sql' } : { kind: 'invalid', reason: w.reason })));
  if (rawCache.size >= 256) rawCache.clear();
  rawCache.set(sql, items);
  return items;
}

/** `executeRaw` / `executeRawDirect` on `ctx.engine`: parses the SQL for write targets. */
export function followRaw(ctx: FollowContext, fn: Function): Function {
  return function followedRaw(this: unknown, ...args: unknown[]) {
    const call = () => fn.apply(ctx.engine, args);
    if (!collecting(ctx)) return call();
    let items: Invalidation[];
    try { items = rawItems(args[0]); } catch { items = [{ kind: 'invalid', reason: 'unparsable:error' }]; }
    const renames = items.some((item) => item.kind === 'invalid' || item.relation === 'pages'); // raw SQL on pages may move a slug
    return track(ctx, renames ? renaming(ctx, call) : call, items, () => [], items);
  };
}

/**
 * A batch with a `pre_read_busy` table goes whole: every row item becomes relation-level too. The follower applies row items at
 * once and leaves a busy table to a later pass, so a row whose parent row that table holds (a tag of a page the transaction
 * created) would reach the store before its parent and be refused.
 */
function wholeIfBusy(items: Invalidation[]): Invalidation[] {
  if (!items.some((i) => i.kind === 'relation' && i.reason === 'pre_read_busy')) return items;
  return items.map((i): Invalidation => (i.kind === 'rows' ? { kind: 'relation', relation: i.relation, reason: 'pre_read_busy' } : i));
}

/**
 * Runs `run` with a fresh frame under `ctx.frame`. A transaction drops its items when it rejects; a reserved
 * connection keeps them (its statements may have committed on their own). On success the items go to the parent frame
 * or, for the outermost scope, out as one batch.
 */
export function followScope(ctx: FollowContext, keepOnReject: boolean, run: (frame: Frame | null) => unknown): unknown {
  if (!isFollowActive(ctx)) return run(null);
  const frame: Frame = { items: [], parent: ctx.frame };
  const flush = (): void => {
    try {
      if (frame.parent) frame.parent.items.push(...frame.items);
      else publishItems(ctx.follow.sink, wholeIfBusy(frame.items));
    } catch { /* fail open */ }
  };
  // The renames sent inside an outermost transaction end with it, after its items are published (or dropped with a rollback).
  const end = (): void => {
    if (frame.parent) return;
    frame.ended = true;
    if (!frame.renames) return;
    frame.renames = 0;
    const state = renameState(ctx);
    state.running--;
    state.seq++;
  };
  let out: unknown;
  try { out = run(frame); } catch (error) { if (keepOnReject) flush(); end(); throw error; }
  if (!isThenable(out)) { flush(); end(); return out; }
  return out.then((value) => { flush(); end(); return value; }, (error) => { if (keepOnReject) flush(); end(); throw error; });
}
