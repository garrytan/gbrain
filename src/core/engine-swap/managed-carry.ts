/**
 * The forward carry of a managed brain (`gbrain engine swap --to rust` with managed storage): the managed-mode tables
 * (`persistence_*` and the few that go with them) move to the Rust store as its own native records, through the shadow
 * child's carry calls (rust/docs/store/persistence.md, "Managed carry"). The seed plan never names them, so an unmanaged
 * brain's seed plan, its digest and every byte the swap prints stay as they were.
 *
 * - **Pre-copy** (`checkpointed`, before the write fence): change tracking goes on first
 *   (engine-sql/managed-carry-tracking.ts), then every relation of the store's managed carry plan is copied in keyset
 *   batches. The cursor is in the run record, so a resume continues where the copy stopped. A write that lands after
 *   the tracking is on is recorded, so the copy needs no snapshot.
 * - **Delta** (`fenced`): with every writer fenced and drained the tracked set is complete. Each changed key is read
 *   again and sent (or deleted when the row is gone); a truncated relation, or tracking that is no longer intact, is
 *   copied again in full behind the fence.
 * - **Verify** (`fenced`): the store rebuilds what derives from the carried records and checks the derived relations
 *   (`carryManagedFinish`); then every relation's row count must equal the primary's and every changed key's digest
 *   entry must equal the primary row's digest. Any difference refuses the swap; the old engine keeps authority.
 *
 * Every failure is thrown as a `CarryError` with a refusal reason; run.ts records it and refuses with the fence kept.
 */
import { createHash, type Hash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { quoteIdent, readKeysetRows, withDigestSession, type DigestPlan, type KeysetRow } from '../persistence/graduation-digest.ts';
import { relationRead } from '../../shadow/seed.ts';
import { rowDigest, sortKey, sortKeyUnsupported } from '../../shadow/follow-digest.ts';
import {
  carryLayoutProblems, CarryTrackingError, installCarryTracking, MANAGED_CARRY_KEYS, MANAGED_CARRY_RELATIONS, readCarryDelta,
  dropCarryTracking, type CarryChange,
} from '../engine-sql/managed-carry-tracking.ts';
import { refuseUnadoptedPublication } from './managed-carry-publication.ts';
import { primarySequenceFloor } from './managed-carry-floor.ts';
import type { ManagedCarryRecord, SwapRecord } from './record.ts';
import type { Rpc } from './verify.ts';

/** One relation of the store's managed carry plan (`managedCarryPlan`). */
export interface ManagedCarryRelationPlan { relation: string; key: string[]; columns: string[]; carry: 'rows' | 'derived' }
export interface ManagedCarryPlan { version: number; relations: ManagedCarryRelationPlan[] }

const PLAN_MS = 30_000;
const CALL_MS = 300_000;
/** Rows per pre-copy batch and keys per delta read. */
export const CARRY_BATCH_ROWS = 1_000;
const CHANGE_PAGE = 10_000;

/** A carry step that cannot finish: `reason` is the swap refusal it maps to, `code` the record's error code. */
export class CarryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'CarryError';
  }
}

/** The store's managed carry plan. Throws `CarryError` (`carry_plan_unreadable`) when the store cannot say. */
export async function readManagedCarryPlan(rpc: Rpc): Promise<ManagedCarryPlan> {
  let plan: ManagedCarryPlan | null;
  try {
    plan = await rpc<ManagedCarryPlan | null>('managedCarryPlan', {}, PLAN_MS);
  } catch (error) {
    throw new CarryError('carry_plan_unreadable', `the Rust store's managed carry plan could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!plan || typeof plan.version !== 'number' || !Array.isArray(plan.relations)) {
    throw new CarryError('carry_plan_unreadable', 'the Rust store answered no managed carry plan');
  }
  return plan;
}

/** The digest a carry receipt names: the plan's relations in name order, each with its key, columns and kind. */
export function managedCarryPlanDigest(plan: ManagedCarryPlan): string {
  const relations = [...plan.relations].sort((a, b) => (a.relation < b.relation ? -1 : a.relation > b.relation ? 1 : 0))
    .map(r => [r.relation, r.key, [...r.columns].sort(), r.carry]);
  return createHash('sha256').update(JSON.stringify([plan.version, relations])).digest('hex').slice(0, 16);
}

/** Whether `plan` carries every relation the tracking records, with the same key: the condition for a managed swap. */
export function planCarriesManagedMode(plan: ManagedCarryPlan): boolean {
  if (plan.version !== 1) return false;
  const byName = new Map(plan.relations.map(r => [r.relation, r]));
  return MANAGED_CARRY_RELATIONS.every(name => {
    const r = byName.get(name);
    return r !== undefined && JSON.stringify(r.key) === JSON.stringify(MANAGED_CARRY_KEYS[name]);
  });
}

function relationsOf(plan: ManagedCarryPlan): ManagedCarryRelationPlan[] {
  return [...plan.relations].sort((a, b) => (a.relation < b.relation ? -1 : a.relation > b.relation ? 1 : 0));
}

/**
 * The relation that holds the brain's mode. The Rust store applies its managed writer guard once it holds a mode record
 * that says managed, and the shadow follower and the final reconcile write pages into it as replicas, with no write scope:
 * the guard would refuse them. So the pre-copy leaves this relation out, the run takes it out of the store again before
 * the final reconcile (`withholdManagedMode`), and the carry behind the fence copies it last, after that reconcile.
 */
export const MODE_RELATION = 'persistence_brain';

/** Takes the brain's mode record out of the Rust store, so the final reconcile's repairs are not refused by its guard. */
export async function withholdManagedMode(d: CarryDeps): Promise<void> {
  await d.rpc('carryManagedClear', { runId: d.runId, relation: MODE_RELATION }, CALL_MS);
}

export interface CarryDeps {
  primary: BrainEngine;
  rpc: Rpc;
  runId: string;
  /** The seed of the Rust store (its seed record's id), null when it has none: the pre-copy is kept only for the store it went into. */
  seedId?: string | null;
  /** Persists the record after each step (the cursor of the pre-copy). */
  save: () => void;
  now: () => Date;
  batchRows?: number;
  progress?: (line: string) => void;
}

/** The carry reads the relation itself and never its inheritance children (a child's rows are not the relation's: the install refuses a layout that has one). */
const onlyRelation = (relation: string): string => `ONLY ${quoteIdent(relation)}`;

/**
 * A read session of the carry: the digest session with row-level security off for the transaction. A role that policies hide
 * rows from then fails the read, where it would otherwise carry fewer rows than the primary holds (and the count check, which
 * reads the same rows, would agree with it).
 */
const withCarrySession = <T>(primary: BrainEngine, fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
  withDigestSession(primary, async tx => { await tx.executeRaw(`SELECT set_config('row_security', 'off', true)`); return fn(tx); });

async function readPlan(primary: BrainEngine, r: ManagedCarryRelationPlan): Promise<DigestPlan> {
  const plan = await withCarrySession(primary, tx => relationRead(tx, r.relation, r.key, [], onlyRelation));
  const unsupported = sortKeyUnsupported(plan.key);
  if (unsupported) throw new CarryError('carry_key_unsupported', `${r.relation}: ${unsupported}`);
  return plan;
}

function digests(plan: DigestPlan, rows: readonly KeysetRow[]): Array<{ sort: string; digest: string }> {
  return rows.map(row => ({ sort: sortKey(plan.key, row.key).toString('hex'), digest: rowDigest(row.values).toString('hex') }));
}

async function sendRows(d: CarryDeps, plan: DigestPlan, rows: readonly KeysetRow[]): Promise<void> {
  if (!rows.length) return;
  await d.rpc('carryManagedRows', { runId: d.runId, relation: plan.relation, rows: rows.map(r => r.values), digests: digests(plan, rows) }, CALL_MS);
}

const u32be = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

/** Copies `r` from after `after` to its end, saving the cursor after each batch. `clear` empties it in the store first. `interval`, for a copy from the start, takes the interval digest of every row sent. */
async function copyRelation(d: CarryDeps, carry: ManagedCarryRecord, r: ManagedCarryRelationPlan, clear: boolean,
  interval?: Hash): Promise<number> {
  const plan = await readPlan(d.primary, r);
  if (clear) await d.rpc('carryManagedClear', { runId: d.runId, relation: r.relation }, CALL_MS);
  const batch = d.batchRows ?? CARRY_BATCH_ROWS;
  let after: readonly string[] | null = carry.precopy.relation === r.relation ? carry.precopy.after : null;
  let copied = 0;
  for (;;) {
    const rows = await withCarrySession(d.primary, tx => readKeysetRows(tx, plan, after, batch));
    await sendRows(d, plan, rows);
    if (interval) for (const e of digests(plan, rows)) { const sort = Buffer.from(e.sort, 'hex'); interval.update(u32be(sort.length)).update(sort).update(Buffer.from(e.digest, 'hex')); }
    copied += rows.length;
    if (rows.length) after = rows[rows.length - 1]!.key;
    if (!carry.precopy.done) {
      carry.precopy = { ...carry.precopy, relation: r.relation, after: after ? [...after] : null, rows: carry.precopy.rows + rows.length, at: d.now().toISOString() };
      d.save();
    }
    if (rows.length < batch) return copied;
  }
}

/**
 * The pre-copy, before the write fence. Puts the tracking on (or finds it on), then copies each relation from the
 * cursor. Tracking that is installed but no longer intact is dropped and the copy starts over, each relation emptied in
 * the store first: a change made while it was gone cannot be found any more.
 */
export async function precopyManaged(d: CarryDeps, record: SwapRecord, plan: ManagedCarryPlan): Promise<void> {
  const digest = managedCarryPlanDigest(plan);
  const fresh = (): ManagedCarryRecord => ({ plan_digest: digest, precopy: { relation: null, after: null, rows: 0, done: false, at: d.now().toISOString() } });
  let carry = record.managed_carry;
  let installId: string;
  try {
    ({ installId } = await installCarryTracking(d.primary, d.runId));
  } catch (error) {
    if (!(error instanceof CarryTrackingError) || error.code !== 'carry_tracking_lost') throw trackingError(error);
    d.progress?.(`engine swap: the change tracking of run ${d.runId} is no longer intact; the managed pre-copy starts over`);
    await dropCarryTracking(d.primary, d.runId).catch((e: unknown) => { throw trackingError(e); });
    ({ installId } = await installCarryTracking(d.primary, d.runId).catch((e: unknown) => { throw trackingError(e); }));
    carry = undefined;
  }
  // A cursor from another carry plan (another build's) points into relations that may not match, one recorded under another
  // installation of the tracking (replaced, even by the same run) covers changes this installation never saw, and a copy made into
  // a store since seeded again is not in the store any more: start over.
  if (!carry || carry.plan_digest !== digest || carry.install_id !== installId || seedChanged(d, carry)) {
    carry = fresh();
    carry.install_id = installId;
    if (d.seedId) carry.seed_id = d.seedId;
    record.managed_carry = carry;
    d.save();
  }
  if (carry.precopy.done) return;
  const relations = relationsOf(plan).filter(r => r.relation !== MODE_RELATION);
  const start = carry.precopy.relation === null ? 0 : relations.findIndex(r => r.relation === carry!.precopy.relation);
  for (let i = Math.max(0, start); i < relations.length; i++) {
    const r = relations[i]!;
    // A relation entered from its start is emptied first: an earlier attempt may have left rows deleted since.
    const fromStart = carry.precopy.relation !== r.relation || carry.precopy.after === null;
    await copyRelation(d, carry, r, fromStart);
  }
  carry.precopy = { ...carry.precopy, relation: null, after: null, done: true, at: d.now().toISOString() };
  d.save();
}

/** Whether the Rust store was seeded again since the pre-copy in `carry` went into it. */
const seedChanged = (d: CarryDeps, carry: ManagedCarryRecord): boolean => (carry.seed_id ?? null) !== (d.seedId ?? null);

function trackingError(error: unknown): CarryError {
  if (error instanceof CarryError) return error;
  const code = error instanceof CarryTrackingError ? error.code : 'carry_tracking_failed';
  return new CarryError(code, `the managed carry's change tracking failed (${error instanceof Error ? error.message : String(error)})`);
}

/** The text of each key column of `change`, in `plan`'s key order. */
function keyValues(plan: DigestPlan, change: CarryChange): string[] {
  return plan.key.map(k => {
    const v = change.key[k.name];
    if (typeof v !== 'string') throw new CarryError('carry_change_invalid', `a tracked change of ${plan.relation} has no key column ${k.name}`);
    return v;
  });
}

/** The primary rows of `keys` (key texts in plan key order) that still exist. */
async function readRowsByKey(primary: BrainEngine, plan: DigestPlan, keys: readonly string[][]): Promise<KeysetRow[]> {
  const out: KeysetRow[] = [];
  for (let i = 0; i < keys.length; i += CARRY_BATCH_ROWS) {
    const part = keys.slice(i, i + CARRY_BATCH_ROWS);
    const params: string[] = [];
    // Typed parameters against the key columns themselves (never `::text` of the column), so the primary key's index serves the read.
    const tuples = part.map(k => `(${k.map((v, j) => { params.push(v); return `$${params.length}::${plan.key[j]!.type}`; }).join(', ')})`);
    const cols = `(${plan.key.map(k => `t.${quoteIdent(k.name)}`).join(', ')})`;
    const sql = `${plan.select} WHERE ${plan.filter ? `(${plan.filter}) AND ` : ''}${cols} IN (${tuples.join(', ')})`;
    const rows = await withCarrySession(primary, tx => tx.executeRaw<Record<string, string | null>>(sql, params));
    for (const r of rows) {
      const values: Record<string, string | null> = {};
      plan.columns.forEach((c, j) => { values[c.name] = r[`c${j}`] ?? null; });
      out.push({ key: plan.key.map((_, j) => r[`k${j}`] as string), values });
    }
  }
  return out;
}

/** The primary's clock, ISO-8601 in UTC: the store judges a consumer stale against it, not against this host's clock. */
async function primaryNow(primary: BrainEngine): Promise<string> {
  const [row] = await primary.executeRaw<{ now: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`);
  return row!.now;
}

async function primaryCount(primary: BrainEngine, relation: string): Promise<number> {
  const [row] = await withCarrySession(primary, tx => tx.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${onlyRelation(relation)}`));
  return Number(row?.n ?? 0);
}

/**
 * The carry behind the write fence, then its verification. Writes `record.managed_carry.delta` and `.verified`. Run with
 * every writer fenced and drained: the tracked set is then complete. Safe to run again (a resume, a re-verification):
 * every step is an upsert, a delete or a rebuild.
 */
export async function carryAndVerifyManaged(d: CarryDeps, record: SwapRecord, plan: ManagedCarryPlan): Promise<void> {
  const digest = managedCarryPlanDigest(plan);
  // A run fenced before its pre-copy finished (an earlier build, or a pre-copy for another carry plan) copies it here,
  // behind the fence: with every writer fenced the copy is complete without the tracking, and the delta after it is empty.
  if (!record.managed_carry?.precopy.done || record.managed_carry.plan_digest !== digest || seedChanged(d, record.managed_carry)) await precopyManaged(d, record, plan);
  const carry = record.managed_carry!;
  const relations = relationsOf(plan);
  // The carry reads each relation without its children; a child or partition now would have rows it cannot see.
  const layout = await carryLayoutProblems(d.primary).catch((e: unknown) => { throw trackingError(e); });
  if (layout.length) throw new CarryError('carry_tracking_unsupported_layout', `the managed carry needs ordinary tables with no inheritance or partitions and the expected primary key; not met by: ${layout.join(', ')}`);
  // One read under the tracking's shared lock: the integrity check, every change and their count see one state, so a
  // drop and reinstall on another connection cannot fall between them. It names the installation the pre-copy ran under, so a
  // replacement (even by this run) reads as lost; a record with no installation id too. A read that fails copies every relation again.
  const delta = await readCarryDelta(d.primary, d.runId, carry.install_id ?? null, CHANGE_PAGE).catch(() => ({ intact: false, changes: [] as CarryChange[], count: 0 }));
  const intact = delta.intact;
  // The mode record is always copied whole here: the pre-copy left it out (MODE_RELATION).
  const recopy = new Set<string>(intact ? [MODE_RELATION] : relations.map(r => r.relation));
  const changed = new Map<string, CarryChange[]>();
  let changes = 0;
  if (intact) {
    // A truncate marker stands for the whole relation (its other entries are not returned): copy it again whole.
    for (const c of delta.changes) {
      changes++;
      if (c.op === 'truncate') recopy.add(c.relation);
      else changed.set(c.relation, [...(changed.get(c.relation) ?? []), c]);
    }
    if (delta.count !== changes) throw new CarryError('carry_tracking_moved', `the tracked changes moved behind the write fence (${changes} read, ${delta.count} counted)`);
  } else {
    d.progress?.(`engine swap: the change tracking of run ${d.runId} is not intact; every managed relation is copied again behind the write fence`);
  }
  let carried = 0;
  let deleted = 0;
  const checked = new Map<string, Array<{ sort: string; digest: string | null }>>();
  const recopied = new Map<string, string>();
  for (const r of relations) {
    if (recopy.has(r.relation)) {
      // Copied whole behind the fence: the digest of what was sent is the interval digest `intervalDigest` gives, so the store's own must equal it.
      const sent = createHash('sha256');
      await copyRelation(d, { ...carry, precopy: { ...carry.precopy, relation: null, after: null } }, r, true, sent);
      recopied.set(r.relation, sent.digest('hex'));
      continue;
    }
    const list = changed.get(r.relation);
    if (!list?.length) continue;
    const plan2 = await readPlan(d.primary, r);
    const keys = list.map(c => keyValues(plan2, c));
    const rows = await readRowsByKey(d.primary, plan2, keys);
    const present = new Set(rows.map(row => sortKey(plan2.key, row.key).toString('hex')));
    const sorts = keys.map(k => sortKey(plan2.key, k).toString('hex'));
    const gone = sorts.filter(s => !present.has(s));
    for (let i = 0; i < rows.length; i += CARRY_BATCH_ROWS) await sendRows(d, plan2, rows.slice(i, i + CARRY_BATCH_ROWS));
    for (let i = 0; i < gone.length; i += CARRY_BATCH_ROWS) {
      await d.rpc('carryManagedDelete', { runId: d.runId, relation: r.relation, sorts: gone.slice(i, i + CARRY_BATCH_ROWS) }, CALL_MS);
    }
    carried += rows.length;
    deleted += gone.length;
    const expected = new Map(digests(plan2, rows).map(e => [e.sort, e.digest]));
    checked.set(r.relation, sorts.map(s => ({ sort: s, digest: expected.get(s) ?? null })));
  }
  carry.delta = { changes, carried, deleted, recopied: [...recopy].sort(), at: d.now().toISOString() };
  d.save();

  const finish = await d.rpc<{ relations: Array<{ relation: string; rows: number; digest: string }>; floors?: { shared_publication?: string } }>('carryManagedFinish', { runId: d.runId, primaryNow: await primaryNow(d.primary), primarySequenceFloor: await primarySequenceFloor(d.primary) }, CALL_MS);
  refuseUnadoptedPublication(finish);
  const finished = new Map(finish.relations.map(f => [f.relation, f]));
  const verified: NonNullable<ManagedCarryRecord['verified']>['relations'] = [];
  for (const r of relations) {
    const f = finished.get(r.relation);
    if (!f) throw new CarryError('carry_verify_failed', `the Rust store did not report ${r.relation} after the managed carry`);
    const rows = await primaryCount(d.primary, r.relation);
    if (f.rows !== rows) throw new CarryError('carry_verify_failed', `${r.relation} has ${rows} row(s) on the primary and ${f.rows} in the Rust store after the managed carry`);
    const sent = recopied.get(r.relation);
    if (sent !== undefined && sent !== f.digest) throw new CarryError('carry_verify_failed', `${r.relation}: the rows copied from the primary and the Rust store's digest of them differ after the managed carry`);
    const want = checked.get(r.relation) ?? [];
    for (let i = 0; i < want.length; i += CARRY_BATCH_ROWS) {
      const part = want.slice(i, i + CARRY_BATCH_ROWS);
      const got = await d.rpc<Array<{ sort: string; digest: string | null }>>('carryManagedEntries', { relation: r.relation, sorts: part.map(p => p.sort) }, CALL_MS);
      const have = new Map(got.map(g => [g.sort, g.digest]));
      for (const p of part) {
        if ((have.get(p.sort) ?? null) !== p.digest) {
          throw new CarryError('carry_verify_failed', `a changed row of ${r.relation} differs between the primary and the Rust store after the managed carry`);
        }
      }
    }
    verified.push({ relation: r.relation, rows, digest: f.digest, checked_keys: want.length });
  }
  carry.verified = { plan_digest: digest, relations: verified, at: d.now().toISOString() };
  d.save();
}

/** Removes the run's change tracking once the run no longer needs it (it succeeded). */
export async function dropManagedTracking(primary: BrainEngine, runId: string): Promise<void> {
  await dropCarryTracking(primary, runId);
}
