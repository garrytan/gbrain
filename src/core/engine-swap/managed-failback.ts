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
import { applyTransactionSettings, setWriteContext } from '../engine-sql/transaction-settings.ts';
import { digestPlan, isoTimestamp, jsonbText, primaryKey, quoteIdent, readKeysetRows, tableColumns, withDigestSession } from '../persistence/graduation-digest.ts';
import { graduationBlockers } from '../persistence/graduation-drain.ts';
import { withGraduationRun } from '../persistence/graduation-schema.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import type { ColumnMeta, InventoryEntry } from '../persistence/engine-graduation.types.ts';
import { managedStorageError, swapRefusal } from './refusals.ts';
import { managedSwapSwitch } from './plan.ts';
import type { SwapRecord } from './record.ts';
import type { FailbackDiff } from './failback-copy.ts';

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
}

/** The relations the Rust store changes natively, parents before children. `persistence_brain` is the mode record, written last. */
export const MANAGED_FAILBACK_RELATIONS: readonly string[] = [
  'persistence_brain', 'persistence_worktrees', 'persistence_host_bindings', 'persistence_source_bindings', 'persistence_requests',
  'persistence_effects', 'persistence_counters', 'persistence_local_writers', 'persistence_topology_changes',
  'persistence_worktree_refreshes', 'sync_wanted_markers', 'op_checkpoints', 'op_checkpoint_paths',
];
const MODE_RELATION = 'persistence_brain';
/** More rows than this in one relation and failback refuses: it keeps one key and one digest per row in memory. */
export const MANAGED_FAILBACK_MAX_ROWS = 1_000_000;
export const MANAGED_FAILBACK_PAGE = 1000;
/** The managed-mode tables failback leaves as they were at the swap, and why. */
export const MANAGED_NOT_CARRIED: ReadonlyArray<{ relation: string; why: string }> = [
  { relation: 'persistence_consumers', why: 'a consumer registers again when it starts on the old primary' },
  { relation: 'persistence_writer_protocols', why: 'a worktree whose owner epoch changed on Rust registers protocol 2 again before it publishes shared skills' },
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
}

/** A managed failback is in play when the swap carried managed mode, or either engine reads as managed now. */
export async function isManagedFailback(record: SwapRecord, primary: BrainEngine, rust: BrainEngine): Promise<boolean> {
  if (record.managed_carry?.verified) return true;
  return (await readManagedMode(primary)) || (await readManagedMode(rust));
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
      for (i++; body[i] !== '"'; i++) { if (body[i] === '\\') i++; s += body[i]; }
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
  return { relation, columns: all.filter(c => exported.includes(c.name) && !c.generated), key };
}

/** The values a row holds on the primary once written: only `persistence_requests.page_id` differs from the export (page ids differ between the engines). */
async function expectedRows(primary: BrainEngine, relation: string, rows: readonly Row[]): Promise<{ rows: Row[]; cleared: number }> {
  if (relation !== 'persistence_requests' || !rows.some(r => r.page_id != null)) return { rows: [...rows], cleared: 0 };
  const wanted = rows.filter(r => r.page_id != null && r.source_id != null && r.slug != null);
  const found = new Map<string, string>();
  if (wanted.length) {
    const hits = await primary.executeRaw<{ source_id: string; slug: string; id: string }>(
      'SELECT p.source_id, p.slug, p.id::text AS id FROM pages p JOIN unnest($1::text[], $2::text[]) AS t(source_id, slug) ON p.source_id = t.source_id AND p.slug = t.slug',
      [wanted.map(r => r.source_id), wanted.map(r => r.slug)]);
    for (const h of hits) found.set(`${h.source_id}${KEY_SEP}${h.slug}`, String(h.id));
  }
  let cleared = 0;
  const out = rows.map(r => {
    if (r.page_id == null) return r;
    const id = found.get(`${r.source_id}${KEY_SEP}${r.slug}`) ?? null;
    if (id === null) cleared++;
    return { ...r, page_id: id };
  });
  return { rows: out, cleared };
}

const rowText = (row: Row, columns: readonly ColumnMeta[]): string => JSON.stringify(columns.map(c => normalize(row[c.name], c)));
const keyText = (row: Row, key: readonly ColumnMeta[]): string => key.map(k => normalize(row[k.name], k) ?? '').join(KEY_SEP);

export interface ManagedCtx extends ManagedFailbackDeps { primary: BrainEngine; rust: BrainEngine; runId?: string }

/** Pages through one relation of the export. `onPage` sees each page's rows as the primary holds them once written. */
export async function scanExport(ctx: ManagedCtx, relation: string, onPage?: (rows: Row[], shape: Shape) => Promise<void>, shape?: Shape): Promise<Scan & { shape: Shape | null }> {
  const exp = ctx.managedExport!;
  const entries = new Map<string, string>();
  let cleared = 0;
  let rows = 0;
  let after: string | null = null;
  let known = shape ?? null;
  for (;;) {
    const page: ManagedExportPage = await exp(relation, after, MANAGED_FAILBACK_PAGE);
    rows += page.rows.length;
    if (rows > MANAGED_FAILBACK_MAX_ROWS) throw managedUnavailable('managed_unbounded', `${relation} exports more than ${MANAGED_FAILBACK_MAX_ROWS} rows.`);
    if (page.rows.length) {
      known ??= await shapeOf(ctx.primary, relation, Object.keys(page.rows[0]!));
      const expected = await expectedRows(ctx.primary, relation, page.rows);
      cleared += expected.cleared;
      for (const r of expected.rows) entries.set(keyText(r, known.key), sha(rowText(r, known.columns)));
      await onPage?.(expected.rows, known);
    }
    if (page.next === null || page.next === after) break;
    after = page.next;
  }
  return { relation, rows: entries.size, digest: digestOf(entries), entries, cleared, shape: known };
}

/** The primary's rows of a relation, read as the export's columns: the keys and the same digest. */
async function scanPrimary(primary: BrainEngine, shape: Shape | null): Promise<{ rows: number; digest: string; entries: Map<string, string> }> {
  const entries = new Map<string, string>();
  if (!shape) return { rows: 0, digest: digestOf(entries), entries };
  const plan = await digestPlan(primary, { relation: shape.relation, transforms: [] } as unknown as InventoryEntry, false);
  await withDigestSession(primary, async tx => {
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

async function primaryBrain(primary: BrainEngine): Promise<Row> {
  const [row] = await primary.executeRaw<Row>(`SELECT brain_id::text AS brain_id, writer_version_cutoff::text AS writer_version_cutoff, writer_protocol_floor::text AS writer_protocol_floor,
      skill_bundles_enabled::text AS skill_bundles_enabled FROM persistence_brain WHERE singleton = 1`);
  return row ?? {};
}

async function checkDrained(ctx: ManagedCtx): Promise<void> {
  const blockers = await graduationBlockers(ctx.rust, ctx.hostId ?? '');
  if (!blockers.length) return;
  const list = blockers.slice(0, 5).map(b => `${b.kind} ${b.id}: ${b.detail}${b.argv ? ` (run: ${b.argv.join(' ')})` : ''}`).join('; ');
  throw managedUnavailable('managed_not_drained', `the Rust engine holds ${blockers.length} unfinished item(s): ${list}${blockers.length > 5 ? '; ...' : ''}. Failback does not drain the Rust store; finish each, then run failback again.`);
}

async function checkIdentity(ctx: ManagedCtx): Promise<void> {
  const exported = await readOne(ctx, MODE_RELATION);
  if (!exported) throw managedUnavailable('managed_export_unserved', 'the Rust store exports no mode record.');
  const mine = await primaryBrain(ctx.primary);
  const time = (v: string | null | undefined): string | null => (v == null ? null : isoTimestamp(v));
  if (exported.brain_id !== mine.brain_id || time(exported.writer_version_cutoff) !== time(mine.writer_version_cutoff)) {
    throw managedUnavailable('managed_identity_changed', `the Rust store's brain identity (${exported.brain_id}) is not the old primary's (${mine.brain_id}).`);
  }
  const skills = (v: string | null | undefined): string => (v === 't' || v === 'true' ? 'true' : 'false');
  if (String(exported.writer_protocol_floor) !== String(mine.writer_protocol_floor) || skills(exported.skill_bundles_enabled) !== skills(mine.skill_bundles_enabled)) {
    throw managedUnavailable('managed_publication_changed', `the Rust store's writer protocol floor and shared-skill publication (${exported.writer_protocol_floor}, ${skills(exported.skill_bundles_enabled)}) are not the old primary's (${mine.writer_protocol_floor}, ${skills(mine.skill_bundles_enabled)}); failback does not copy a publication change.`);
  }
}

async function checkSources(ctx: ManagedCtx, diff: FailbackDiff): Promise<void> {
  if (diff.sources.add.length) throw managedUnavailable('managed_source_identity', `source(s) ${diff.sources.add.join(', ')} were added on the Rust engine; failback does not copy a new source's identity.`);
  const mine = new Map((await ctx.primary.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources')).map(r => [r.id, r.incarnation]));
  for (const relation of ['persistence_source_bindings', 'persistence_requests', 'sync_wanted_markers']) {
    for (let after: string | null = null; ;) {
      const page: ManagedExportPage = await ctx.managedExport!(relation, after, MANAGED_FAILBACK_PAGE);
      for (const r of page.rows) {
        if (r.source_incarnation == null) continue;
        if (r.source_id == null || mine.get(r.source_id) !== r.source_incarnation) {
          throw managedUnavailable('managed_source_identity', `${relation} row of source ${r.source_id} names incarnation ${r.source_incarnation}, but the old primary's is ${r.source_id ? mine.get(r.source_id) ?? 'missing' : 'missing'}.`);
        }
      }
      if (page.next === null || page.next === after) break;
      after = page.next;
    }
  }
}

/**
 * The managed part of the plan: null for an unmanaged brain, otherwise every precondition (read only) and the export's
 * relation digests. Throws the managed-storage refusal (switch off) or `failback_unavailable` with a managed reason.
 */
export async function managedPart(deps: ManagedCtx & { recordRef: SwapRecord }, diff: FailbackDiff): Promise<ManagedPart | null> {
  if (!(await isManagedFailback(deps.recordRef, deps.primary, deps.rust))) return null;
  await assertManagedSwitch(deps.primary, deps.managedSwitchEnv);
  if (!deps.managedExport) throw managedUnavailable('managed_export_unserved', 'this build\'s Rust store does not serve the managed export.');
  try {
    await readOne(deps, MODE_RELATION);
  } catch (error) {
    throw managedUnavailable('managed_export_unserved', `the Rust store did not serve the managed export (${error instanceof Error ? error.message : String(error)}).`);
  }
  await checkDrained(deps);
  await checkIdentity(deps);
  await checkSources(deps, diff);
  const parts: string[] = [];
  let cleared = 0;
  for (const relation of MANAGED_FAILBACK_RELATIONS) {
    const scan = await scanExport(deps, relation);
    cleared += scan.cleared;
    parts.push(`${relation}:${scan.rows}:${scan.digest}`);
  }
  return { carried: [...MANAGED_FAILBACK_RELATIONS], not_carried: MANAGED_NOT_CARRIED.map(n => ({ ...n })), losses: { request_page_id_cleared: cleared }, export_digest: sha(parts.join('\n')).slice(0, 16) };
}

// ---- writing ----

/**
 * One transaction under the swap run (the fence admits it) that declares what a coordinated writer declares: the sources it
 * writes, and the topology flag and protocol the guard and request triggers read. No trigger is disabled, and the guard
 * still refuses a row of any source outside `sourceIds`.
 */
export async function withFailbackWrite<T>(primary: BrainEngine, runId: string, sourceIds: readonly string[], fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return withGraduationRun(primary, runId, async tx => {
    await setWriteContext(tx, { sourceIds, requestId: null, principalKind: 'local_cli', principalId: 'engine-swap-failback', tier: '', origin: '' });
    await applyTransactionSettings(tx, ['gbrain.topology_change', 'gbrain.persistence_protocol'], ['on', '2']);
    return fn(tx);
  });
}

/** The ids of every source on both engines, archived ones included. */
export async function failbackSourceIds(ctx: ManagedCtx, diff: FailbackDiff): Promise<string[]> {
  const mine = await ctx.primary.executeRaw<{ id: string }>('SELECT id FROM sources');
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
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, async tx => {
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
    for (const k of extra) await tx.executeRaw(sql, k.split(KEY_SEP));
  });
  return extra.length;
}

async function raiseSequences(ctx: ManagedCtx, sourceIds: readonly string[]): Promise<void> {
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, async tx => {
    for (const [seq, table, column] of [['persistence_requests_sequence_seq', 'persistence_requests', 'sequence'], ['persistence_effects_id_seq', 'persistence_effects', 'id']] as const) {
      await tx.executeRaw(`SELECT setval('${seq}', GREATEST((SELECT COALESCE(max(${column}), 1) FROM ${table}), (SELECT last_value FROM ${seq}), 1))`);
    }
  });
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
    if (scan.digest !== before.digest || scan.rows !== before.rows) throw new Error(`failback_managed_mismatch: ${relation} changed on the Rust engine while it was copied`);
    cleared += scan.cleared;
    const receipt = { relation, rows: scan.rows, digest: scan.digest };
    receipts.push(receipt);
    onRelation(receipt);
  }
  await raiseSequences(ctx, sourceIds);
  return { receipts, cleared };
}

/** A relation the export holds no rows of: its columns are unknown, so every primary row goes. */
async function clearRelation(ctx: ManagedCtx, sourceIds: readonly string[], relation: string): Promise<void> {
  const all = await tableColumns(ctx.primary, relation);
  const shape = { relation, columns: [...all], key: [...await primaryKey(ctx.primary, relation)] };
  await deleteExtras(ctx, sourceIds, shape, new Map());
}

/** Writes the mode record last: enabled, epoch and activation time from the export; identity and publication are equal by precondition. */
export async function writeMode(ctx: ManagedCtx, sourceIds: readonly string[]): Promise<{ enabled: boolean; mode_epoch: string; at: string }> {
  const row = await readOne(ctx, MODE_RELATION);
  if (!row) throw new Error('carry_export_incomplete: the Rust store exports no mode record');
  const meta = new Map((await tableColumns(ctx.primary, MODE_RELATION)).map(c => [c.name, c]));
  const type = (name: string): string => meta.get(name)!.type;
  await withFailbackWrite(ctx.primary, ctx.runId!, sourceIds, async tx => {
    await tx.executeRaw('SELECT enabled FROM persistence_brain WHERE singleton = 1 FOR UPDATE');
    await tx.executeRaw(`UPDATE persistence_brain SET enabled = $1::text::${type('enabled')}, mode_epoch = $2::text::${type('mode_epoch')}, activated_at = $3::text::${type('activated_at')} WHERE singleton = 1`,
      [row.enabled, row.mode_epoch, row.activated_at ?? null]);
  });
  return { enabled: row.enabled === 't' || row.enabled === 'true', mode_epoch: String(row.mode_epoch), at: new Date().toISOString() };
}

/** The relations whose rows or digest differ between the export and the primary (the mode record included). Read only. */
export async function verifyManaged(ctx: ManagedCtx): Promise<string[]> {
  const differ: string[] = [];
  for (const relation of MANAGED_FAILBACK_RELATIONS) {
    const exp = await scanExport(ctx, relation);
    const mine = await scanPrimary(ctx.primary, exp.shape);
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
