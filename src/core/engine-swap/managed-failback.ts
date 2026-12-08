/**
 * Failback of a managed brain (docs/guides/engine-swap.md#failback). A managed brain's writer coordinator keeps its state
 * in the managed-mode tables (`persistence_*` and the few that go with them); after a managed swap the Rust store changes
 * 13 of them natively (requests, effects, worktree heartbeats, counters, markers, the mode record). Failback copies them
 * back with the page content, so the old primary comes back as the managed brain it was.
 *
 * - The Rust store serves each relation as pages of Postgres text (`carryManagedExport`, rust/docs/store/persistence.md
 *   "Export (failback)"); it only reads, so the Rust store stays the recovery point.
 * - Every write runs in one transaction under the swap run's graduation identity, with the write context a coordinated
 *   writer declares (the sources it writes) and the topology flag; no trigger is disabled and `session_replication_role`
 *   is untouched, so the primary's writer guard still checks every row (`withFailbackWrite`).
 * - Both sides are read as text and normalized (jsonb, booleans, timestamps, arrays) before they are hashed: one digest
 *   per relation over its exported columns. The copy deletes primary rows the export lacks (children first), upserts the
 *   rest (parents first), raises the two id sequences and writes the mode record last.
 * - Preconditions (`managedPart`) are read only and run in the plan and again in the run, before the first write.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { OperationError, type OperationError as OperationErrorType } from '../ops/contract.ts';
import { raiseManagedIdSequences, readBrainIdentityText, readPageIdsBySlug, readSourceIncarnations, registerWriterProtocols, withEveryRow, writeModeRecordText } from '../engine-sql/managed-failback-sql.ts';
import { disableRowSecurityForTransaction } from '../engine-sql/managed-carry-reads.ts';
import { digestPlan, isoTimestamp, jsonbText, primaryKey, quoteIdent, readKeysetRows, tableColumns, withDigestSession } from '../persistence/graduation-digest.ts';
import { graduationBlockers } from '../persistence/graduation-drain.ts';
import { withGraduationRun } from '../persistence/graduation-schema.ts';
import { readPersistenceBrain } from '../persistence/managed-mode.ts';
import type { ColumnMeta, InventoryEntry } from '../persistence/engine-graduation.types.ts';
import { managedStorageError, swapRefusal } from './refusals.ts';
import { managedSwapSwitch, readClaimedSources } from './plan.ts';
import type { SwapRecord } from './record.ts';
import type { FailbackDiff } from './failback-copy.ts';
import { MANAGED_FAILBACK_RELATIONS, refKey, type PageRef } from './failback-read.ts';

/** One export page: each row maps a column to its Postgres text (null for SQL NULL); `next` is the opaque cursor of the next page. */
export interface ManagedExportPage { rows: Array<Record<string, string | null>>; next: string | null }
export type ManagedExport = (relation: string, after: string | null, limit: number) => Promise<ManagedExportPage>;
type Row = Record<string, string | null>;

/** What the failback dependencies add for a managed brain. */
export interface ManagedFailbackDeps {
  /** One page of a relation the Rust store holds natively (engineManagedExport); absent when the build serves none. */
  managedExport?: ManagedExport;
  /** This machine's host id: a request or binding of another host blocks a managed failback. */
  hostId?: string;
  /** The value of GBRAIN_SWAP_MANAGED in the calling process. */
  managedSwitchEnv?: string;
  /** Tests: the most rows one relation may export before failback refuses (default MANAGED_FAILBACK_MAX_ROWS). */
  managedMaxRows?: number;
  /** Tests: rows per export page (default MANAGED_FAILBACK_PAGE, at most 1000). */
  managedPageSize?: number;
}

const MODE_RELATION = 'persistence_brain';
/** More rows than this in one relation and failback refuses: it keeps one key and one digest per row in memory. */
export const MANAGED_FAILBACK_MAX_ROWS = 1_000_000;
export const MANAGED_FAILBACK_PAGE = 1000;
/** The managed-mode tables failback leaves as they were at the swap, and why. */
export const MANAGED_NOT_CARRIED: ReadonlyArray<{ relation: string; why: string }> = [
  { relation: 'persistence_consumers', why: 'a consumer registers again when it starts on the old primary' },
  { relation: 'persistence_writer_protocols', why: 'failback registers protocol 2 again, at the owner epoch the Rust engine holds, only for the active worktree of each carried skill request; every other row keeps its swap-time value' },
];

export type ManagedUnavailable = 'managed_not_drained' | 'managed_identity_changed' | 'managed_publication_changed' | 'managed_source_identity' | 'managed_unbounded' | 'managed_export_unserved';

/** `failback_unavailable` with the managed reason it is refused for, first in the message. Nothing was written. */
export function managedUnavailable(reason: ManagedUnavailable, message: string): OperationErrorType {
  return swapRefusal('failback_unavailable', `${reason}: ${message}`, 'A managed brain fails back only when the Rust engine holds no unfinished work and its identity, publication and sources are the old primary\'s. Nothing was written; the Rust engine keeps authority.');
}

/** What the plan shows for a managed brain. */
export interface ManagedPart {
  carried: string[];
  not_carried: Array<{ relation: string; why: string }>;
  losses: { request_page_id_cleared: number };
  export_digest: string;
  known_limits: string[];
}

/** What a managed failback does not reproduce exactly; the plan prints these and the guide names them. */
export const MANAGED_KNOWN_LIMITS: readonly string[] = [
  'sync_wanted_markers.job_id comes back null (the Rust store does not hold the job id)',
  'op_checkpoint_paths.created_at is not exported: a kept row keeps the primary\'s value and a new row gets the column default',
  'a jsonb SQL NULL and a JSON null read the same on export',
  'persistence_consumers is not copied; persistence_writer_protocols is registered again only for the worktree of a carried skill request',
  'persistence_requests.page_id is cleared when the page is not live on the Rust engine (request_page_id_cleared)',
  'a page id in a sync hold or an import provenance record follows its page to the old primary\'s id; a provenance record of a page the Rust engine deleted is dropped',
];

/**
 * A managed failback is in play when the swap carried managed mode, either engine reads as managed now, a writer claims a
 * source on the old primary, or the Rust store holds a source binding: a mode record switched off does not make the
 * managed tables empty. An export that cannot be read fails closed.
 */
export async function isManagedFailback(record: SwapRecord, primary: BrainEngine, rust: BrainEngine, managedExport?: ManagedExport): Promise<boolean> {
  if (record.managed === true || record.managed_carry?.verified || record.failback?.managed) return true;
  for (const engine of [primary, rust]) {
    const brain = await readPersistenceBrain(engine);
    if (brain.enabled || BigInt(brain.mode_epoch ?? '0') > 1n) return true;
  }
  if ((await readClaimedSources(primary)).length) return true;
  if (!managedExport) return false;
  try {
    return (await managedExport('persistence_source_bindings', null, 1)).rows.length > 0;
  } catch (error) {
    throw managedUnavailable('managed_export_unserved', `the Rust store did not serve the managed export, so failback cannot tell whether the brain is managed (${error instanceof Error ? error.message : String(error)}).`);
  }
}

/** Throws the managed-storage refusal when the managed-swap switch is off. Runs before any export read or write. */
export async function assertManagedSwitch(primary: BrainEngine, env: string | undefined): Promise<void> {
  const sw = await managedSwapSwitch(primary, env);
  if (!sw.on) throw managedStorageError('switch_off', { stage: 'failback', source: sw.source });
}

// ---- text normalization ----

function parseArray(text: string): Array<string | null> {
  const body = text.slice(1, -1);
  const out: Array<string | null> = [];
  for (let i = 0; body.length > 0;) {
    if (body[i] === '"') {
      let s = '';
      for (i++; i < body.length && body[i] !== '"'; i++) { if (body[i] === '\\') i++; s += body[i] ?? ''; }
      i++;
      out.push(s);
    } else {
      const end = body.indexOf(',', i) < 0 ? body.length : body.indexOf(',', i);
      const raw = body.slice(i, end);
      out.push(raw === 'NULL' ? null : raw);
      i = end;
    }
    if (body[i] !== ',') break;
    i++;
  }
  return out;
}

/** One value in the form both engines agree on: Postgres text varies in how it prints jsonb, booleans, times and arrays. */
function normalize(value: string | null | undefined, column: ColumnMeta): string | null {
  if (value === null || value === undefined) return null;
  if (column.type === 'timestamp with time zone') return isoTimestamp(value);
  if (column.type === 'jsonb' || column.type === 'json') {
    const parsed: unknown = JSON.parse(value);
    return parsed === null ? null : jsonbText(parsed);
  }
  if (column.type === 'boolean') return value === 't' || value === 'true' ? 'true' : 'false';
  if (column.type.endsWith('[]')) return JSON.stringify(parseArray(value));
  return value;
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const KEY_SEP = '\u0001';
/** A page id in a plan: the page's `source/slug` on the Rust engine, so the plan does not depend on the old primary's ids. */
const PAGE_MARK = '@';

interface Shape { relation: string; columns: ColumnMeta[]; key: ColumnMeta[] }

/** A relation's scan: its row count, the digest over its sorted (key, row) pairs, and each row's digest by key. */
export interface Scan { relation: string; rows: number; digest: string; entries: Map<string, string>; cleared: number }

function digestOf(entries: Map<string, string>): string {
  const h = createHash('sha256');
  for (const k of [...entries.keys()].sort()) h.update(`${k}${KEY_SEP}${entries.get(k)}\n`);
  return h.digest('hex');
}

async function shapeOf(primary: BrainEngine, relation: string, exported: readonly string[]): Promise<Shape> {
  const [all, key] = await Promise.all([tableColumns(primary, relation), primaryKey(primary, relation)]);
  const unknown = exported.filter(c => !all.some(a => a.name === c));
  if (unknown.length) throw managedUnavailable('managed_export_unserved', `the export of ${relation} names column(s) ${unknown.join(', ')} that the old primary does not have.`);
  return { relation, columns: all.filter(c => exported.includes(c.name) && !c.generated), key: [...key] };
}

/** Rust page ids and how a row's page id is written: `plan` marks the page by its Rust `source/slug`, `run` uses the old primary's id. */
export interface ManagedPages { rust: ReadonlyMap<number, PageRef>; mode: 'plan' | 'run' }

const HOLD_OP = 'sync-hold';
const PROVENANCE_OP = 'sync-import-provenance';

/** The old primary's live page ids of `refs`, by refKey (none in a plan). */
async function primaryIds(ctx: ManagedCtx, refs: readonly PageRef[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (ctx.pages.mode === 'plan' || !refs.length) return found;
  const hits = await withEveryRow(ctx.primary, tx => readPageIdsBySlug(tx, refs.map(r => r.source_id), refs.map(r => r.slug)));
  for (const h of hits) found.set(refKey(h), String(h.id));
  return found;
}

/** The page id a row names once written, for the page `ref` (null when that page is not there). */
function pageIdFor(ctx: ManagedCtx, ref: PageRef | undefined, ids: Map<string, string>): string | null {
  if (!ref) return null;
  return ctx.pages.mode === 'plan' ? `${PAGE_MARK}${refKey(ref)}` : ids.get(refKey(ref)) ?? null;
}

const provenanceSplit = (fingerprint: string | null | undefined): { head: string; id: number } | null => {
  const at = fingerprint?.lastIndexOf(':') ?? -1;
  if (!fingerprint || at < 0) return null;
  const id = Number(fingerprint.slice(at + 1));
  return Number.isSafeInteger(id) ? { head: fingerprint.slice(0, at), id } : null;
};

function rekeyRecord(text: string | null | undefined, id: string | null): string | null | undefined {
  if (text == null) return text;
  const keys = JSON.parse(text) as unknown;
  if (!Array.isArray(keys) || !keys[0] || typeof keys[0] !== 'object' || !('page_id' in keys[0])) return text;
  const record = keys[0] as Record<string, unknown>;
  const value = id === null || id.startsWith(PAGE_MARK) || typeof record.page_id === 'string' ? id : Number(id);
  return JSON.stringify([{ ...record, page_id: value }, ...keys.slice(1)]);
}

/**
 * The values a row holds on the primary once written. Page ids differ between the engines, so each one is rewritten to
 * the page it names: `persistence_requests.page_id` by the request's `(source_id, slug)` (null when the page is gone, and
 * counted), a sync hold's record `page_id`, and an import provenance record's fingerprint, record and paths by the Rust
 * page id (a record of a page the Rust engine no longer holds is dropped).
 */
async function expectedRows(ctx: ManagedCtx, relation: string, rows: readonly Row[]): Promise<{ rows: Row[]; cleared: number }> {
  if (relation === 'persistence_requests') {
    const live = new Set([...ctx.pages.rust.values()].map(refKey));
    const named = rows.filter(r => r.page_id != null && r.source_id != null && r.slug != null).map(r => ({ source_id: r.source_id!, slug: r.slug! }));
    const ids = await primaryIds(ctx, named);
    let cleared = 0;
    const out = rows.map(r => {
      if (r.page_id == null) return r;
      const ref = r.source_id != null && r.slug != null ? { source_id: r.source_id, slug: r.slug } : undefined;
      const id = ctx.pages.mode === 'plan' ? (ref && live.has(refKey(ref)) ? pageIdFor(ctx, ref, ids) : null) : pageIdFor(ctx, ref, ids);
      if (id === null) cleared++;
      return { ...r, page_id: id };
    });
    return { rows: out, cleared };
  }
  if (relation !== 'op_checkpoints' && relation !== 'op_checkpoint_paths') return { rows: [...rows], cleared: 0 };
  const refOf = (r: Row): PageRef | undefined => {
    if (relation === 'op_checkpoints' && r.op === HOLD_OP) {
      const id = (JSON.parse(r.completed_keys ?? 'null') as Array<{ page_id?: unknown }> | null)?.[0]?.page_id;
      return id == null ? undefined : ctx.pages.rust.get(Number(id));
    }
    const split = r.op === PROVENANCE_OP ? provenanceSplit(r.fingerprint) : null;
    return split ? ctx.pages.rust.get(split.id) : undefined;
  };
  const touched = rows.filter(r => r.op === HOLD_OP || r.op === PROVENANCE_OP);
  if (!touched.length) return { rows: [...rows], cleared: 0 };
  const ids = await primaryIds(ctx, touched.map(refOf).filter((r): r is PageRef => r !== undefined));
  const out: Row[] = [];
  for (const r of rows) {
    if (relation === 'op_checkpoints' && r.op === HOLD_OP) {
      out.push({ ...r, completed_keys: rekeyRecord(r.completed_keys, pageIdFor(ctx, refOf(r), ids)) ?? null });
      continue;
    }
    if (r.op !== PROVENANCE_OP) { out.push(r); continue; }
    const split = provenanceSplit(r.fingerprint);
    const id = split ? pageIdFor(ctx, refOf(r), ids) : null;
    if (!split || id === null) continue;
    const row = { ...r, fingerprint: `${split.head}:${id}` };
    out.push(relation === 'op_checkpoints' ? { ...row, completed_keys: rekeyRecord(r.completed_keys, id) ?? null } : row);
  }
  return { rows: out, cleared: 0 };
}

const rowText = (row: Row, columns: readonly ColumnMeta[]): string => JSON.stringify(columns.map(c => normalize(row[c.name], c)));
/** A row's key as JSON text: any key value, the separator included, round-trips (deleteExtras parses it back). */
const keyText = (row: Row, key: readonly ColumnMeta[]): string => JSON.stringify(key.map(k => normalize(row[k.name], k)));

export interface ManagedCtx extends ManagedFailbackDeps { primary: BrainEngine; rust: BrainEngine; runId?: string; pages: ManagedPages }

/** Pages through one relation of the export. `onPage` sees each page's rows as the primary holds them once written. */
export async function scanExport(ctx: ManagedCtx, relation: string, onPage?: (rows: Row[], shape: Shape) => Promise<void>, shape?: Shape): Promise<Scan & { shape: Shape | null }> {
  const exp = ctx.managedExport!;
  const entries = new Map<string, string>();
  let cleared = 0;
  let rows = 0;
  let after: string | null = null;
  let known = shape ?? null;
  for (;;) {
    const page: ManagedExportPage = await exp(relation, after, ctx.managedPageSize ?? MANAGED_FAILBACK_PAGE);
    rows += page.rows.length;
    const cap = ctx.managedMaxRows ?? MANAGED_FAILBACK_MAX_ROWS;
    if (rows > cap) throw managedUnavailable('managed_unbounded', `${relation} exports more than ${cap} rows.`);
    if (page.rows.length) {
      known ??= await shapeOf(ctx.primary, relation, Object.keys(page.rows[0]!));
      const expected = await expectedRows(ctx, relation, page.rows);
      cleared += expected.cleared;
      for (const r of expected.rows) entries.set(keyText(r, known.key), sha(rowText(r, known.columns)));
      await onPage?.(expected.rows, known);
    }
    if (page.next === null || page.next === after) break;
    after = page.next;
  }
  return { relation, rows: entries.size, digest: digestOf(entries), entries, cleared, shape: known };
}

/** Every column the primary writes of a relation, with its key: the shape of a relation the export holds no row of. */
async function fullShape(primary: BrainEngine, relation: string): Promise<Shape> {
  const [all, key] = await Promise.all([tableColumns(primary, relation), primaryKey(primary, relation)]);
  return { relation, columns: all.filter(c => !c.generated), key: [...key] };
}

/**
 * The primary's rows of a relation, read as the export's columns: the keys and the same digest. Row security is off for
 * the read, so a row a policy hides fails the read instead of reading as absent.
 */
async function scanPrimary(primary: BrainEngine, shape: Shape): Promise<{ rows: number; digest: string; entries: Map<string, string> }> {
  const entries = new Map<string, string>();
  const plan = await digestPlan(primary, { relation: shape.relation, transforms: [] } as unknown as InventoryEntry, false);
  await withDigestSession(primary, async tx => {
    await disableRowSecurityForTransaction(tx);
    for (let after: readonly string[] | null = null; ;) {
      const rows = await readKeysetRows(tx, plan, after, MANAGED_FAILBACK_PAGE);
      for (const r of rows) entries.set(keyText(r.values as Row, shape.key), sha(rowText(r.values, shape.columns)));
      if (rows.length < MANAGED_FAILBACK_PAGE) return;
      after = rows[rows.length - 1]!.key;
    }
  });
  return { rows: entries.size, digest: digestOf(entries), entries };
}

// ---- preconditions ----

async function readOne(ctx: ManagedCtx, relation: string): Promise<Row | null> {
  const page = await ctx.managedExport!(relation, null, 1);
  return page.rows[0] ?? null;
}

async function checkDrained(ctx: ManagedCtx): Promise<void> {
  if (!ctx.hostId) throw managedUnavailable('managed_not_drained', 'this machine has no host id, so failback cannot tell this host\'s requests and bindings from another host\'s.');
  const blockers = await graduationBlockers(ctx.rust, ctx.hostId);
  if (!blockers.length) return;
  const list = blockers.slice(0, 5).map(b => `${b.kind} ${b.id}: ${b.detail}${b.argv ? ` (run: ${b.argv.join(' ')})` : ''}`).join('; ');
  throw managedUnavailable('managed_not_drained', `the Rust engine holds ${blockers.length} unfinished item(s): ${list}${blockers.length > 5 ? '; ...' : ''}. Failback does not drain the Rust store; finish each, then run failback again.`);
}

async function checkIdentity(ctx: ManagedCtx): Promise<void> {
  const exported = await readOne(ctx, MODE_RELATION);
  if (!exported) throw managedUnavailable('managed_export_unserved', 'the Rust store exports no mode record.');
  const mine = await withEveryRow(ctx.primary, tx => readBrainIdentityText(tx));
  const time = (v: string | null | undefined): string | null => (v == null ? null : isoTimestamp(v));
  // The primary's cutoff column is nullable (a pre-v178 row the backfill missed); the Rust store always exports
  // one, so only a primary that holds a cutoff is compared.
  const primaryCutoff = time(mine.writer_version_cutoff);
  const cutoffChanged = primaryCutoff !== null && time(exported.writer_version_cutoff) !== primaryCutoff;
  if (exported.brain_id !== mine.brain_id || cutoffChanged) {
    throw managedUnavailable('managed_identity_changed', `the Rust store's brain identity (${exported.brain_id}, writer cutoff ${exported.writer_version_cutoff ?? 'none'}) is not the old primary's (${mine.brain_id}, writer cutoff ${mine.writer_version_cutoff ?? 'none'}).`);
  }
  const skills = (v: string | null | undefined): string => (v === 't' || v === 'true' ? 'true' : 'false');
  if (String(exported.writer_protocol_floor) !== String(mine.writer_protocol_floor) || skills(exported.skill_bundles_enabled) !== skills(mine.skill_bundles_enabled)) {
    throw managedUnavailable('managed_publication_changed', `the Rust store's writer protocol floor and shared-skill publication (${exported.writer_protocol_floor}, ${skills(exported.skill_bundles_enabled)}) are not the old primary's (${mine.writer_protocol_floor}, ${skills(mine.skill_bundles_enabled)}); failback does not copy a publication change.`);
  }
}

/** Request and refresh states that mean the Rust engine holds unfinished work. */
const OPEN_EFFECT = new Set(['queued', 'running']);
const OPEN_REFRESH = new Set(['draining', 'fenced', 'merged', 'syncing', 'recovery_required']);
/** The exported relations whose rows name a source incarnation. */
const SOURCED = new Set(['persistence_source_bindings', 'persistence_requests', 'sync_wanted_markers', 'persistence_effects', 'persistence_topology_changes']);

/**
 * The checks the plan makes on each exported row, in the same pass as its digest (so the row cap holds from the first
 * page): unfinished effects and refreshes, a source incarnation the old primary does not have, and unfinished skill work
 * whose worktree is not active. Terminal journal history follows the forward-migrated request guard.
 */
async function rowChecks(ctx: ManagedCtx, diff: FailbackDiff): Promise<(relation: string, rows: readonly Row[]) => void> {
  if (diff.sources.add.length) throw managedUnavailable('managed_source_identity', `source(s) ${diff.sources.add.join(', ')} were added on the Rust engine; failback does not copy a new source's identity.`);
  const mine = new Map((await withEveryRow(ctx.primary, tx => readSourceIncarnations(tx))).map(r => [r.id, r.incarnation]));
  const active = new Set<string>();
  return (relation, rows) => {
    for (const r of rows) {
      if (relation === 'persistence_worktrees' && r.state === 'active' && r.id) active.add(r.id);
      if (relation === 'persistence_effects' && OPEN_EFFECT.has(r.state ?? '')) {
        throw managedUnavailable('managed_not_drained', `effect ${r.id} of request ${r.request_id} is ${r.state} on the Rust engine. Failback does not drain the Rust store; let it finish, then run failback again.`);
      }
      if (relation === 'persistence_worktree_refreshes' && OPEN_REFRESH.has(r.state ?? '')) {
        throw managedUnavailable('managed_not_drained', `worktree refresh ${r.id} of worktree ${r.worktree_id} is ${r.state} on the Rust engine. Failback does not drain the Rust store; finish it (gbrain sources refresh --resume), then run failback again.`);
      }
      if (relation === 'persistence_requests' && r.target_kind === 'skill_bundle'
        && !['committed', 'failed', 'conflict', 'cancelled'].includes(r.state ?? '') && !active.has(r.worktree_id ?? '')) {
        throw managedUnavailable('managed_publication_changed', `skill request ${r.request_id} names worktree ${r.worktree_id}, which is not active on the Rust engine; the old primary's request trigger refuses its copy.`);
      }
      if (!SOURCED.has(relation) || r.source_incarnation == null) continue;
      if (r.source_id == null || mine.get(r.source_id) !== r.source_incarnation) {
        throw managedUnavailable('managed_source_identity', `${relation} row of source ${r.source_id} names incarnation ${r.source_incarnation}, but the old primary's is ${r.source_id ? mine.get(r.source_id) ?? 'missing' : 'missing'}.`);
      }
    }
  };
}

/**
 * True for a managed failback, after the managed-swap switch is checked: the plan runs it before it reads either engine's
 * content, so a switched-off failback refuses before any read.
 */
export async function managedGate(deps: ManagedCtx, record: SwapRecord): Promise<boolean> {
  if (!(await isManagedFailback(record, deps.primary, deps.rust, deps.managedExport))) return false;
  await assertManagedSwitch(deps.primary, deps.managedSwitchEnv);
  return true;
}

/**
 * The managed part of the plan: null for an unmanaged brain, otherwise every precondition (read only) and the export's
 * relation digests. Throws the managed-storage refusal (switch off) or `failback_unavailable` with a managed reason.
 */
export async function managedPart(deps: ManagedCtx, record: SwapRecord, diff: FailbackDiff, managed?: boolean): Promise<ManagedPart | null> {
  if (!(managed ?? await managedGate(deps, record))) return null;
  if (!deps.managedExport) throw managedUnavailable('managed_export_unserved', 'this build\'s Rust store does not serve the managed export.');
  try {
    await readOne(deps, MODE_RELATION);
  } catch (error) {
    throw managedUnavailable('managed_export_unserved', `the Rust store did not serve the managed export (${error instanceof Error ? error.message : String(error)}).`);
  }
  await checkDrained(deps);
  await checkIdentity(deps);
  const check = await rowChecks(deps, diff);
  const parts: string[] = [];
  let cleared = 0;
  for (const relation of MANAGED_FAILBACK_RELATIONS) {
    const scan = await scanExport(deps, relation, async rows => check(relation, rows));
    cleared += scan.cleared;
    parts.push(`${relation}:${scan.rows}:${scan.digest}`);
  }
  return { carried: [...MANAGED_FAILBACK_RELATIONS], not_carried: MANAGED_NOT_CARRIED.map(n => ({ ...n })), losses: { request_page_id_cleared: cleared }, export_digest: sha(parts.join('\n')).slice(0, 16), known_limits: [...MANAGED_KNOWN_LIMITS] };
}

// ---- writing ----

/**
 * One transaction under the swap run (the fence admits it) that declares what a coordinated writer declares: the sources it
 * writes, and the topology flag and protocol the guard and request triggers read. No trigger is disabled, and the guard
 * still refuses a row of any source outside `sourceIds`.
 */
export async function withFailbackWrite<T>(primary: BrainEngine, runId: string, sourceIds: readonly string[], fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return withGraduationRun(primary, runId, async tx => {
    await tx.setWriteContext({ sourceIds, requestId: null, principalKind: 'local_cli', principalId: 'engine-swap-failback', tier: '', origin: '' });
    await tx.applyTransactionSettings(['gbrain.topology_change', 'gbrain.persistence_protocol'], ['on', '2']);
    await disableRowSecurityForTransaction(tx);
    return fn(tx);
  });
}

/** The ids of every source on both engines, archived ones included. */
export async function failbackSourceIds(ctx: ManagedCtx, diff: FailbackDiff): Promise<string[]> {
  const mine = await withEveryRow(ctx.primary, tx => readSourceIncarnations(tx));
  return [...new Set([...mine.map(r => r.id), ...diff.rust.sources.keys()])].sort();
}

function upsertSql(shape: Shape): string {
  const names = shape.columns.map(c => quoteIdent(c.name));
  const key = shape.key.map(k => quoteIdent(k.name));
  const set = shape.columns.filter(c => !shape.key.some(k => k.name === c.name)).map(c => `${quoteIdent(c.name)} = EXCLUDED.${quoteIdent(c.name)}`);
  return `INSERT INTO ${quoteIdent(shape.relation)} (${names.join(', ')}) VALUES (${shape.columns.map((c, i) => `$${i + 1}::text::${c.type}`).join(', ')}) `
    + `ON CONFLICT (${key.join(', ')}) ${set.length ? `DO UPDATE SET ${set.join(', ')}` : 'DO NOTHING'}`;
}

async function writeRows(ctx: ManagedCtx, sourceIds: readonly string[], rows: readonly Row[], shape: Shape): Promise<void> {
  const sql = upsertSql(shape);
  // A skill request's row passes the request trigger only while its worktree holds protocol 2 at its current owner epoch.
  const skills = shape.relation === 'persistence_requests' ? [...new Set(rows.filter(r => r.target_kind === 'skill_bundle' && r.worktree_id).map(r => r.worktree_id!))] : [];
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, async tx => {
    await registerWriterProtocols(tx, skills);
    for (const r of rows) await tx.executeRaw(sql, shape.columns.map(c => r[c.name] ?? null));
  });
}

/** Deletes the primary rows of `relation` the export does not hold. */
async function deleteExtras(ctx: ManagedCtx, sourceIds: readonly string[], shape: Shape, keep: Map<string, string>): Promise<number> {
  const mine = await scanPrimary(ctx.primary, shape);
  const extra = [...mine.entries.keys()].filter(k => !keep.has(k));
  if (!extra.length) return 0;
  const where = shape.key.map((k, i) => `${quoteIdent(k.name)}::text = $${i + 1}`).join(' AND ');
  const sql = `DELETE FROM ${quoteIdent(shape.relation)} WHERE ${where}`;
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, async tx => {
    for (const k of extra) await tx.executeRaw(sql, JSON.parse(k) as Array<string | null>);
  });
  return extra.length;
}

async function raiseSequences(ctx: ManagedCtx, sourceIds: readonly string[]): Promise<void> {
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, tx => raiseManagedIdSequences(tx));
}

/** What one relation's copy leaves in the record. */
export interface RelationReceipt { relation: string; rows: number; digest: string }

/**
 * Copies every relation but the mode record: the keys of the export first (and its digests), then deletes, children first,
 * then upserts, parents first; the second pass must read what the first did. `onRelation` runs after each relation.
 */
export async function copyManaged(ctx: ManagedCtx, sourceIds: readonly string[], onRelation: (receipt: RelationReceipt) => void): Promise<{ receipts: RelationReceipt[]; cleared: number }> {
  const relations = MANAGED_FAILBACK_RELATIONS.filter(r => r !== MODE_RELATION);
  const first = new Map<string, Scan & { shape: Shape | null }>();
  for (const relation of relations) first.set(relation, await scanExport(ctx, relation));
  for (const relation of [...relations].reverse()) {
    const scan = first.get(relation)!;
    if (scan.shape) await deleteExtras(ctx, sourceIds, scan.shape, scan.entries);
    else await clearRelation(ctx, sourceIds, relation);
  }
  const receipts: RelationReceipt[] = [];
  let cleared = 0;
  for (const relation of relations) {
    const before = first.get(relation)!;
    const scan = await scanExport(ctx, relation, (rows, shape) => writeRows(ctx, sourceIds, rows, shape), before.shape ?? undefined);
    if (scan.digest !== before.digest || scan.rows !== before.rows) throw managedMismatch([relation], 'while it was copied (it changed on the Rust engine)');
    cleared += scan.cleared;
    const receipt = { relation, rows: scan.rows, digest: scan.digest };
    receipts.push(receipt);
    onRelation(receipt);
  }
  await raiseSequences(ctx, sourceIds);
  return { receipts, cleared };
}

/** A relation the export holds no rows of: every primary row goes. */
async function clearRelation(ctx: ManagedCtx, sourceIds: readonly string[], relation: string): Promise<void> {
  await deleteExtras(ctx, sourceIds, await fullShape(ctx.primary, relation), new Map());
}

/** Writes the mode record last: enabled, epoch and activation time from the export; identity and publication are equal by precondition. */
export async function writeMode(ctx: ManagedCtx, sourceIds: readonly string[]): Promise<{ enabled: boolean; mode_epoch: string; at: string }> {
  const row = await readOne(ctx, MODE_RELATION);
  if (!row) throw new Error('carry_export_incomplete: the Rust store exports no mode record');
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, tx => writeModeRecordText(tx, { enabled: row.enabled ?? null, mode_epoch: row.mode_epoch ?? null, activated_at: row.activated_at ?? null }));
  return { enabled: row.enabled === 't' || row.enabled === 'true', mode_epoch: String(row.mode_epoch), at: new Date().toISOString() };
}

/** The relations whose rows or digest differ between the export and the primary; the mode record is read only when `includeMode` (it is written after the first verify). Read only. */
export async function verifyManaged(ctx: ManagedCtx, includeMode: boolean): Promise<string[]> {
  const differ: string[] = [];
  for (const relation of MANAGED_FAILBACK_RELATIONS.filter(r => includeMode || r !== MODE_RELATION)) {
    // A NULL legacy cutoff stays NULL on the primary; the Rust format always supplies its creation time.
    // Apply the same identity rule as checkIdentity without writing that synthetic cutoff back to the primary.
    let shape: Shape | undefined;
    if (relation === MODE_RELATION && (await withEveryRow(ctx.primary, tx => readBrainIdentityText(tx))).writer_version_cutoff == null) {
      const full = await fullShape(ctx.primary, relation);
      shape = { ...full, columns: full.columns.filter(c => c.name !== 'writer_version_cutoff') };
    }
    const exp = await scanExport(ctx, relation, undefined, shape);
    const mine = await scanPrimary(ctx.primary, exp.shape ?? await fullShape(ctx.primary, relation));
    if (exp.rows !== mine.rows || exp.digest !== mine.digest) differ.push(relation);
  }
  return differ;
}

/** A managed step that stopped on an error with no type: the record's code (the error's own word) and the typed refusal. Null for a typed error. */
export function managedStop(error: unknown): { code: string; refusal: OperationErrorType } | null {
  if (error instanceof OperationError) return null;
  const message = error instanceof Error ? error.message : String(error);
  const word = /^([a-z][a-z_]*):/.exec(message)?.[1];
  const sqlState = (error as { code?: unknown } | null)?.code;
  const code = word ?? (typeof sqlState === 'string' && sqlState ? sqlState : 'managed_copy_failed');
  return { code, refusal: swapRefusal('failback_unavailable', `the managed copy stopped with ${code}: ${message}`,
    'The old primary kept the rows written before the stop, the Rust engine keeps authority, and the record names the code. Fix what it names, then run failback again.') };
}

/** Typed refusal for a managed verify that found differences. */
export function managedMismatch(relations: readonly string[], when: string): OperationErrorType {
  return swapRefusal('failback_mismatch', `failback_managed_mismatch: managed relation(s) ${relations.join(', ')} differ between the engines ${when}.`,
    'The Rust engine keeps authority and the old primary stays fenced. A managed write on Rust during the copy is the usual cause: stop it and run failback again.');
}
