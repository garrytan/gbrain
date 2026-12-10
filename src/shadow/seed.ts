/**
 * The shadow seed (plan PR S3, rust/docs/store/seed.md): copies the primary brain into a fresh Rust store, so a
 * shadow run compares answers from the same data.
 *
 * Every read runs in one read-only snapshot of the primary (REPEATABLE READ on Postgres; one transaction on
 * PGLite) with the digest session settings, so timestamps, floats and bytes read as the text the store decodes.
 * Each relation of `seedPlan()` is read in keyset batches by its key columns and sent to `importRelation`; the
 * pages read carries its `page_projection_jobs` row. In the same snapshot the seed counts the gaps (rows the store
 * does not copy and does not name as a loss), the rows of each not-copied table, the unfinished jobs and the
 * segmented pages, and writes them to `seed.json`. The seed writes no row to the primary (opening a PGLite primary still takes its process lock
 * and lets PGLite rewrite its own control and log files).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANY_OWNER_ONLY_SQL, OWNER_ONLY_HELD } from '../core/access/owner-only.ts';
import { ownerOnlyReadsCompleteExpr } from '../core/schema-migrations/v328-owner-only-reads-complete.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { ColumnMeta } from '../core/persistence/engine-graduation.types.ts';
import {
  DIGEST_SESSION_SETTINGS, digestQuery, quoteIdent, readKeysetRows, readKeysetRowsGuarded, tableColumns, type DigestPlan,
  type KeysetRow,
} from '../core/persistence/graduation-digest.ts';
import type { SeedDigest, SeedImportResult, SeedPlan, SeedRow } from '../core/rust-engine/store.ts';
import { rowDigest, sortKey, sortKeyUnsupported } from './follow-digest.ts';
import type { ManagedStorageRecord } from './managed-gate.ts';
import { outsideQuery } from './read-pool.ts';
import type { SchemaIdentity } from './reseed-state.ts';
import { confirmSchema, inApprovedSchema, pinSearchPath } from './schema-bound.ts';
import { checkMarksInSnapshot, lockTables, MARKS_TABLE, probeOwnerOnlyMarks, retryOnce, type MarksState } from './marks-probe.ts';
import { countSeedGaps, primaryTables, type SeedCount, type SeedQuery } from './seed-gaps.ts';
import { probeSeedFingerprintContext, type SeedFingerprintContext } from './seed-fingerprint-context.ts';
import {
  checkTablesInSnapshot, DEFAULT_SEED_LOCK_TIMEOUT_MS, discoverSeedTables, lockNames, readsCompleteExpr, readsLimitedError, relationTables, refuseLimitedReads, SeedReadsLimitedError, unselectable,
  type SeedTables,
} from './seed-reads.ts';

export const SEED_RECORD_VERSION = 1;
export const DEFAULT_SEED_BATCH_ROWS = 500;
export const DEFAULT_SEED_BUDGET_MS = 30 * 60_000;
/** The largest `--batch-rows`: one batch is held in memory twice (the read and the store call). */
export const MAX_SEED_BATCH_ROWS = 10_000;
/** Sets the seed budget in minutes when `--budget-minutes` is not given; `0` or `none` means no limit. */
export const SEED_BUDGET_ENV = 'GBRAIN_SHADOW_SEED_BUDGET_MINUTES';

/**
 * A seed budget in minutes, as `--budget-minutes` or `GBRAIN_SHADOW_SEED_BUDGET_MINUTES` give it, in milliseconds:
 * null for `0` or `none` (no limit), undefined for text that is not a number of minutes.
 */
export function parseSeedBudgetMs(raw: string): number | null | undefined {
  const text = raw.trim().toLowerCase();
  if (text === 'none') return null;
  if (!/^\d+(\.\d+)?$/.test(text)) return undefined;
  const minutes = Number(text);
  if (minutes === 0) return null;
  const ms = Math.max(1, Math.round(minutes * 60_000));
  return Number.isFinite(ms) ? ms : undefined;
}

/** `30-minute`, `1.5-minute`: the budget as the error text names it. */
function budgetText(budgetMs: number): string {
  const minutes = budgetMs / 60_000;
  return `${Number.isInteger(minutes) ? minutes : Number(minutes.toFixed(2))}-minute`;
}

/** The store calls the seed makes: `RustStore`'s seed methods. */
export interface SeedTarget {
  seedPlan(): Promise<SeedPlan>;
  configureSeedFingerprintContext(seedId: string, context: SeedFingerprintContext): Promise<void>;
  importRelation(seedId: string, relation: string, rows: SeedRow[], digests?: SeedDigest[]): Promise<SeedImportResult>;
  /** The primary's owner-only held flag was set at the seed's snapshot: the store holds too. Resolves true when it wrote the record. */
  holdOwnerOnly(seedId: string): Promise<boolean>;
}

export interface SeedRelationRecord {
  rows_read: number;
  imported: number;
  skipped: number;
  dropped: number;
  /** Columns the store does not keep that held a value other than their default. */
  unmapped_columns: string[];
  /** The primary has no such table (an older schema); nothing was read. */
  absent?: true;
}

/** `seed.json`: what the seed copied, what it left behind, and the gaps a swap check refuses on. */
export interface SeedRecord {
  version: typeof SEED_RECORD_VERSION;
  seed_id: string;
  started_at: string;
  finished_at: string;
  primary_engine: string;
  /** Validated SQL fingerprint semantics of the primary at seed time. */
  fingerprint_context?: SeedFingerprintContext;
  /** Whether the brain used managed storage when the seed read it (right before the snapshot). Absent in a record written before this field existed. */
  storage?: ManagedStorageRecord;
  relations: Record<string, SeedRelationRecord>;
  losses: {
    /** Values in copied rows the store could not keep, by kind (rust/docs/store/seed.md "Losses"). */
    values: Record<string, number>;
    /** The tables the seed leaves behind on purpose, with the read that differs and the rows they held. */
    not_copied: Array<{ table: string; kind: string; read: string; rows: number }>;
    /** Every gap, the same counts as `unseeded_gap_rows`. */
    gaps: Record<string, number>;
  };
  /** Rows of brain state the store did not copy and the seed does not name as a loss, by gap. */
  unseeded_gap_rows: Record<string, number>;
  unseeded_gap_rows_total: number;
  /** `minion_jobs` rows not yet finished: `gbrain jobs list` on the seeded store does not show them. */
  non_terminal_jobs: number;
  /** Pages whose body is stored in segments: the seeded store reads them as shells, without their text. */
  segmented_pages: number;
  /** The store holds a digest entry for every row it copied: the follower and reconcile need them. Absent in a seed written before follow. */
  digests?: true;
}

export const RESEED_STEPS = 'gbrain engine shadow reseed --plan (it prints the steps and a plan_hash), then gbrain engine shadow reseed --yes --expect <plan_hash> (the old store is moved aside, never deleted, and shadow mode is turned on again if it was on)';

/** What to do when seed.json exists and cannot be read: nothing deletes the store, and neither `seed --restart` nor `reseed` can act on it. */
export const SEED_RECORD_UNREADABLE_STEP = 'Restore seed.json from a backup, or move both store/ and seed.json out of the shadow directory yourself (the store is kept, never deleted), then run gbrain engine shadow seed.';

export interface SeedOptions {
  primaryEngine: string;
  /** The storage mode the caller read before the snapshot; recorded in `seed.json` as is. */
  storage?: ManagedStorageRecord;
  batchRows?: number;
  /** The wall-clock budget in milliseconds; null means no limit, undefined the default (30 minutes). */
  budgetMs?: number | null;
  /** How long the seed waits for its table locks (default 15 seconds). */
  lockTimeoutMs?: number;
  now?: () => Date;
  seedId?: string;
  /**
   * The PostgreSQL schema a reseed's plan approved. With it, the discovery and the snapshot each pin `search_path` to its resolved
   * schemas and confirm them inside their own transaction before they read, and a mismatch refuses with `brain_changed` before any row
   * is copied. Absent for a plain seed and for a brain that is not on PostgreSQL.
   */
  schema?: SchemaIdentity | null;
  /** Called after each batch, for progress on stderr; the seed waits for a returned promise. */
  onBatch?: (relation: string, rowsRead: number) => void | Promise<void>;
}

/** What to run after a budget stop: a larger budget, with `--restart` to clear the partial store first. */
export const SEED_BUDGET_FIX = `Raise the budget and seed again from the start: gbrain engine shadow seed --restart --budget-minutes <n> (or set ${SEED_BUDGET_ENV}; 0 or none means no limit). --restart deletes the partial Rust store first; nothing in the brain changes`;

export class SeedBudgetError extends Error {
  constructor(readonly relation: string, readonly budgetMs: number) {
    super(`the seed ran past its ${budgetText(budgetMs)} budget while copying ${relation}, so it stopped; the Rust store holds a partial seed and no seed.json was written. ${SEED_BUDGET_FIX}`);
  }
}

/** Columns the pages read adds from `page_projection_jobs` (rust/crates/gbrain-store/src/seed/core.rs). */
const PROJECTION_JOB_COLUMNS = [
  ['projection_job_revision', 'j.revision'],
  ['projection_job_reason', 'j.reason'],
  ['projection_job_updated_at', 'j.updated_at'],
] as const;

/** The owner-only held flag (migration v322): a comment on `owner_only_marks`. False on a primary with no such table. */
const OWNER_ONLY_HELD_EXPR = "EXISTS (SELECT 1 FROM pg_catalog.pg_description d WHERE d.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objsubid = 0 AND d.description = $1)";
const OWNER_ONLY_HELD_SQL = `SELECT ${OWNER_ONLY_HELD_EXPR}::text AS held`;
/**
 * The held flag, whether the marks table exists, and whether this login may select the sources, all from the catalog: no
 * table is read, so a revoked privilege cannot fail it. `ANY_OWNER_ONLY_SQL` runs on its own, only when it is needed.
 */
const OWNER_ONLY_GUARD_SQL = `SELECT ${OWNER_ONLY_HELD_EXPR}::text AS held,
  (pg_catalog.to_regclass('public.owner_only_marks') IS NOT NULL)::text AS marks,
  coalesce(pg_catalog.has_table_privilege(pg_catalog.to_regclass('sources'), 'SELECT'), false)::text AS sources`;

/**
 * Whether the primary's owner-only held flag is set. No row shows it, so neither a follow apply nor a relation digest
 * can carry it: the seed reads it once, and every reconcile pass over `owner_only_marks` reads it again.
 */
export async function primaryOwnerOnlyHeld(query: SeedQuery): Promise<boolean> {
  return (await query(OWNER_ONLY_HELD_SQL, [OWNER_ONLY_HELD]))[0]?.held === 'true';
}

/**
 * What the primary's owner-only guard reads (`gbrain_owner_only_lineage()`): `held`, its held flag; `guarded`, the flag or an
 * owner-only source this login reads, so a copy that loses the flag's comment still sees the guard on; `marks`, whether it
 * has an `owner_only_marks` table at all (a primary without one protects nothing by marks). The flag is read first, from the
 * catalog: a held primary is guarded whatever this login may read, and the sources are read only when the flag is off. A
 * login that may not select the sources cannot tell whether one is owner-only, so the guard counts as on.
 */
export async function primaryOwnerOnlyGuard(query: SeedQuery): Promise<{ held: boolean; guarded: boolean; marks: boolean }> {
  const row = (await query(OWNER_ONLY_GUARD_SQL, [OWNER_ONLY_HELD]))[0];
  const held = row?.held === 'true';
  const marks = row?.marks === 'true';
  if (held || !marks) return { held, guarded: held, marks };
  if (row?.sources !== 'true') return { held, guarded: true, marks };
  const source = (await query(`SELECT (${ANY_OWNER_ONLY_SQL})::text AS source`))[0]?.source === 'true';
  return { held, guarded: source, marks };
}

/**
 * Whether this login's reads of `owner_only_marks` are incomplete (row-level security limits them, or it cannot select
 * them), so a mark missing from what it reads may still exist. False only on a primary that has no such table. The v328
 * test runs here, in the same statement, whatever version the primary's `gbrain_owner_only_marks_denied` is at: a
 * function from v322 counts any permissive policy as complete. A primary without that function (a schema before v322)
 * is judged by the v328 test alone, so a marks table it does have is never read as complete for want of the function.
 */
export async function ownerOnlyMarksUnreadable(query: SeedQuery): Promise<boolean> {
  const denied = await marksDeniedExpr(query);
  return denied !== null && (await query(`SELECT (${denied})::text AS denied`))[0]?.denied === 'true';
}

/** The SQL test `ownerOnlyMarksUnreadable` runs, true when the marks read is incomplete. Null on a primary with no marks table. */
async function marksDeniedExpr(query: SeedQuery): Promise<string | null> {
  // The helper reads `public.owner_only_marks`: it speaks for the table the rows come from only when that is the one.
  const [check] = await query(`SELECT (pg_catalog.to_regclass('${MARKS_TABLE}') IS NOT NULL)::text AS marks,
    (pg_catalog.to_regprocedure('public.gbrain_owner_only_marks_denied(text)') IS NOT NULL AND pg_catalog.to_regclass('${MARKS_TABLE}') = pg_catalog.to_regclass('public.owner_only_marks'))::text AS helper`);
  if (check?.marks !== 'true') return null;
  const rel = `'${MARKS_TABLE}'::pg_catalog.regclass`;
  const helper = check.helper === 'true' ? "public.gbrain_owner_only_marks_denied('r') OR " : '';
  return `${helper}NOT (${ownerOnlyReadsCompleteExpr(rel, "'r'")})`;
}

/**
 * `ownerOnlyMarksUnreadable` for a read that has already met the marks' state (`MarksState` from its snapshot). A marks
 * table the snapshot found unreadable is unreadable, whatever the catalog says now: the read took no lock, so a grant
 * and a policy committed after the snapshot can make the completeness check (which reads the policies in the snapshot)
 * pass while the rows are planned under the new policy and come back filtered.
 */
export async function marksUnreadableInSnapshot(query: SeedQuery, state: MarksState | undefined): Promise<boolean> {
  return state === 'present_unreadable' || await ownerOnlyMarksUnreadable(query);
}

/** Throws `owner_only_marks_unreadable` when this login cannot read every owner-only mark (`ownerOnlyMarksUnreadable`). */
async function refuseUnreadableMarks(query: SeedQuery): Promise<void> {
  if (!await ownerOnlyMarksUnreadable(query)) return;
  throw marksUnreadableError();
}

/**
 * One keyset batch of the owner-only marks, read in the same statement as the test `ownerOnlyMarksUnreadable` runs, or
 * null when that test finds them unreadable. Postgres checks role membership against the live catalog: a membership
 * revoked after a check in a statement of its own filters the read beside it, and the marks it hides would read as
 * deleted. A primary with no marks table reads the batch unguarded.
 */
export async function readMarksGuarded(tx: BrainEngine, query: SeedQuery, read: DigestPlan, after: readonly string[] | null, limit: number): Promise<KeysetRow[] | null> {
  const guard = await marksReadableExpr(query);
  if (guard === null) return readKeysetRows(tx, read, after, limit);
  const batch = await readKeysetRowsGuarded(tx, read, after, limit, guard);
  return batch.guard ? batch.rows : null;
}

/** The SQL test that is true when this login reads every owner-only mark, for a read to run in its own statement. Null on a primary with no marks table. */
export async function marksReadableExpr(query: SeedQuery): Promise<string | null> {
  const denied = await marksDeniedExpr(query);
  return denied === null ? null : `NOT (${denied})`;
}

/** One keyset batch of the marks, refused with `owner_only_marks_unreadable` when the same statement finds them unreadable. */
async function readMarksBatch(tx: BrainEngine, read: DigestPlan, after: readonly string[] | null, limit: number, denied: string): Promise<KeysetRow[]> {
  const batch = await readKeysetRowsGuarded(tx, read, after, limit, `NOT (${denied})`);
  if (!batch.guard) throw marksUnreadableError();
  return batch.rows;
}

function marksUnreadableError(): Error {
  return Object.assign(new Error('shadow seed: row-level security limits what this login reads of owner_only_marks; seed with a login that reads every mark'), { code: 'owner_only_marks_unreadable' });
}

const TERMINAL_JOB_STATUSES = ['completed', 'failed', 'dead', 'cancelled'];

/**
 * The keyset read of one relation: every stored column as text, keyed by the plan's key columns. `extra` are further
 * SELECT expressions (aliased by the caller) that ride along without being part of the row. `from` names a FROM item to read a relation
 * from instead of the table itself (the write capture's before picture, capture-hooks.ts `capturedFrom`); a relation it leaves undefined is read as it is.
 */
export async function relationRead(tx: BrainEngine, relation: string, keyNames: readonly string[], extra: readonly string[] = [], from?: (relation: string) => string | undefined): Promise<DigestPlan> {
  const all = await tableColumns(tx, relation);
  // A generated column and a tsvector are derived by the store from kept columns; they are never sent.
  const columns: ColumnMeta[] = all.filter(c => !c.generated && c.type !== 'tsvector');
  const key = keyNames.map(name => {
    const meta = all.find(c => c.name === name);
    if (!meta) throw new Error(`shadow seed: ${relation} has no key column ${name}`);
    return meta;
  });
  const list = [
    ...key.map((k, i) => `t.${quoteIdent(k.name)}::text AS ${quoteIdent(`k${i}`)}`),
    ...columns.map((c, i) => `t.${quoteIdent(c.name)}::text AS ${quoteIdent(`c${i}`)}`),
  ];
  let fromItem = `${from?.(relation) ?? quoteIdent(relation)} AS t`;
  if (relation === 'pages') {
    for (const [name, expr] of PROJECTION_JOB_COLUMNS) {
      list.push(`${expr}::text AS ${quoteIdent(`c${columns.length}`)}`);
      columns.push({ name, type: 'text', category: 'S', collatable: true, generated: false });
    }
    fromItem += ` LEFT JOIN ${from?.('sources') ?? 'sources'} AS s ON s.id = t.source_id`
      + ` LEFT JOIN ${from?.('page_projection_jobs') ?? 'page_projection_jobs'} AS j ON j.source_incarnation = s.incarnation AND j.slug = t.slug`;
  }
  return { relation, columns, key, select: `SELECT ${[...list, ...extra].join(', ')} FROM ${fromItem}`, filter: '' };
}

async function countRows(query: SeedQuery, sql: string, params: unknown[] = []): Promise<number> {
  const [row] = await query(sql, params);
  return Number(row?.n ?? 0);
}

/**
 * A count that carries `guard` (the complete-read test, `readsCompleteExpr`) in its own statement; `refused` makes the
 * error thrown when the guard is false there. With no guard (no selectable table) the count runs as it is.
 */
function guardedCount(query: SeedQuery, guard: string | null, refused: (table: string) => Promise<Error>): SeedCount {
  if (guard === null) return (_table, sql, params) => countRows(query, sql, params);
  return async (table, sql, params = []) => {
    const [row] = await query(`SELECT coalesce((${guard}), false)::text AS read_guard, r.n FROM (SELECT 1) AS g LEFT JOIN LATERAL (${sql}) AS r ON true`, params);
    if (row?.read_guard !== 'true') throw await refused(table);
    return Number(row?.n ?? 0);
  };
}

/**
 * Seeds `target` from `primary` in one read-only snapshot and returns the record to write as `seed.json`.
 * Throws `SeedBudgetError` past the budget; the store then holds a partial seed and must be replaced
 * (`gbrain engine shadow seed --restart`). A seed never resumes into a partial store: every row it copies must come
 * from the one snapshot it reads.
 */
export async function runSeed(primary: BrainEngine, target: SeedTarget, opts: SeedOptions): Promise<SeedRecord> {
  const now = opts.now ?? (() => new Date());
  const batchRows = opts.batchRows ?? DEFAULT_SEED_BATCH_ROWS;
  const budgetMs = opts.budgetMs === undefined ? DEFAULT_SEED_BUDGET_MS : opts.budgetMs;
  const started = now();
  const seedId = opts.seedId ?? `seed-${started.toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
  const plan = await target.seedPlan();
  const lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_SEED_LOCK_TIMEOUT_MS;
  // Set by the first store call: a refusal after it leaves a partial store (`outcome: 'partial'`).
  let touched = false;
  const store: SeedTarget = {
    seedPlan: () => target.seedPlan(),
    configureSeedFingerprintContext: (id, context) => {
      // Configuration claims the target and atomically moves it to seeded format.
      // Any later snapshot refusal therefore leaves a partial store.
      touched = true;
      return target.configureSeedFingerprintContext(id, context);
    },
    holdOwnerOnly: id => { touched = true; return target.holdOwnerOnly(id); },
    importRelation: (id, relation, rows, digests) => { touched = true; return target.importRelation(id, relation, rows, digests); },
  };

  // Each attempt probes the marks and the tables outside the transaction (a probe inside it would be its first query and
  // fix the snapshot too early); a change the snapshot finds rolls the attempt back before any store call, once.
  return retryOnce(async () => {
    touched = false;
    // Held to the approved schema, when there is one, in a transaction of its own (not the snapshot: its first query would fix it too early).
    const { marks, found } = await inApprovedSchema(primary, opts.schema, async source => {
      const run = outsideQuery(source);
      // The whole lower()/space table here, outside the locked snapshot; the snapshot re-reads only the cheap probe.
      await probeSeedFingerprintContext(run, { table: true });
      return { marks: await probeOwnerOnlyMarks(run), found: await discoverSeedTables(run) };
    });
    // A table this login cannot select is refused without a lock attempt on it.
    if (unselectable(found).length) throw new SeedReadsLimitedError(unselectable(found), found.role, found.schema, 'none');
    return seedAttempt(primary, store, opts, { plan, seedId, started, now, batchRows, budgetMs, lockTimeoutMs, marks, found, schema: opts.schema ?? null, touched: () => touched });
  });
}

interface SeedAttempt {
  plan: SeedPlan;
  seedId: string;
  started: Date;
  now: () => Date;
  batchRows: number;
  budgetMs: number | null;
  lockTimeoutMs: number;
  marks: MarksState;
  found: SeedTables;
  schema: SchemaIdentity | null;
  touched: () => boolean;
}

/** One keyset batch read in the same statement as `guard`; `refused` makes the error thrown when the guard is false there. */
async function readGuardedBatch(tx: BrainEngine, read: DigestPlan, after: readonly string[] | null, limit: number, guard: string, refused: () => Promise<Error>): Promise<KeysetRow[]> {
  const batch = await readKeysetRowsGuarded(tx, read, after, limit, guard);
  if (!batch.guard) throw await refused();
  return batch.rows;
}

async function seedAttempt(primary: BrainEngine, target: SeedTarget, opts: SeedOptions, a: SeedAttempt): Promise<SeedRecord> {
  const { plan, seedId, started, now, batchRows, budgetMs, marks, found } = a;
  return primary.transaction(async tx => {
    const query = digestQuery(tx);
    // The first non-utility statement of the transaction fixes its snapshot for every later read: the locks come before
    // it, so a row-level security policy on a table the seed reads cannot change between the snapshot and the read.
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    // The approved schemas, for every statement of this transaction (a utility statement: it fixes no snapshot). The locks below are
    // qualified by discovery; the confirmation is the first query, after them, so the snapshot is taken under the pinned path.
    if (a.schema) await pinSearchPath(query, a.schema);
    // A marks table this login cannot read ends the attempt below (a refusal, or a restart once it is readable): no lock then.
    const names = marks === 'present_unreadable' ? [] : lockNames(found, marks === 'present_lockable');
    if (names.length) {
      await query(`SET LOCAL lock_timeout = '${Math.max(1, Math.round(a.lockTimeoutMs))}ms'`);
      await lockTables(query, names);
    }
    await query(DIGEST_SESSION_SETTINGS);
    if (a.schema) await confirmSchema(query, a.schema);
    const fingerprintContext = await probeSeedFingerprintContext(query);
    const inSnapshot = await checkMarksInSnapshot(query, marks);
    await checkTablesInSnapshot(query, found);
    // A marks table this login cannot read: refused, with no lock taken and no function consulted.
    if (inSnapshot === 'present_unreadable') throw marksUnreadableError();
    const tables = new Set(await primaryTables(query));
    // A login whose reads of a table row-level security limits would copy only some of its rows: a store seeded so reads
    // rows the primary hides. The seed refuses, before any row and again after the last, so a policy that takes effect
    // while it copies is seen too. The marks are checked by `refuseUnreadableMarks`, under their own code.
    await refuseLimitedReads(query, found, a.touched() ? 'partial' : 'none');
    await refuseUnreadableMarks(query);
    await target.configureSeedFingerprintContext(seedId, fingerprintContext);
    // The check above is a statement of its own, and role membership is checked against the live catalog: every batch
    // and count below carries the same test in its own statement, so a membership revoked after it never reads as fewer rows.
    const complete = readsCompleteExpr(found);
    const limited = (read: readonly string[]) => (): Promise<Error> => readsLimitedError(query, found, read, a.touched() ? 'partial' : 'none');
    // The held flag is a catalog comment no row shows: a mark or owner-only source that set it may be gone. Copied before
    // any row, so an addon that cannot hold refuses before the store is half seeded.
    if (await primaryOwnerOnlyHeld(query)) await target.holdOwnerOnly(seedId);

    const relations: Record<string, SeedRelationRecord> = {};
    const values: Record<string, number> = {};
    for (const { relation, key } of plan.relations) {
      const rec: SeedRelationRecord = { rows_read: 0, imported: 0, skipped: 0, dropped: 0, unmapped_columns: [] };
      relations[relation] = rec;
      if (!tables.has(relation)) { rec.absent = true; continue; }
      const read = await relationRead(tx, relation, key);
      const unmapped = new Set<string>();
      const digested = sortKeyUnsupported(read.key) === null;
      // Each batch of marks carries the readability test in its own statement: role membership is checked against the
      // live catalog, so a membership revoked between a separate check and the read (and granted again before the check
      // after the last row) would hide marks from the read with every check passing.
      const denied = relation === 'owner_only_marks' ? await marksDeniedExpr(query) : null;
      let after: readonly string[] | null = null;
      for (;;) {
        if (budgetMs !== null && now().getTime() - started.getTime() > budgetMs) throw new SeedBudgetError(relation, budgetMs);
        const rows: KeysetRow[] = denied !== null ? await readMarksBatch(tx, read, after, batchRows, denied)
          : complete === null ? await readKeysetRows(tx, read, after, batchRows)
          : await readGuardedBatch(tx, read, after, batchRows, complete, limited(relationTables(relation)));
        if (!rows.length) break;
        const result = await target.importRelation(seedId, relation, rows.map(r => r.values), digested
          ? rows.map((r): SeedDigest => ({ sort: sortKey(read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') }))
          : undefined);
        rec.rows_read += rows.length;
        rec.imported += result.imported;
        rec.skipped += result.skipped;
        rec.dropped += result.dropped;
        for (const c of result.unmapped_columns) unmapped.add(c);
        for (const [kind, n] of Object.entries(result.losses)) values[kind] = (values[kind] ?? 0) + n;
        await opts.onBatch?.(relation, rec.rows_read);
        after = rows[rows.length - 1]!.key;
        if (rows.length < batchRows) break;
      }
      rec.unmapped_columns = [...unmapped].sort();
    }

    await refuseLimitedReads(query, found, a.touched() ? 'partial' : 'none');
    await refuseUnreadableMarks(query);
    const count = guardedCount(query, complete, table => limited([table])());
    const gaps = await countSeedGaps(plan, query, count);
    const notCopied: SeedRecord['losses']['not_copied'] = [];
    for (const n of plan.not_copied) {
      const rows = tables.has(n.table) ? await count(n.table, `SELECT count(*)::bigint::text AS n FROM ${quoteIdent(n.table)}`) : 0;
      notCopied.push({ table: n.table, kind: n.kind, read: n.read, rows });
    }
    const nonTerminalJobs = tables.has('minion_jobs')
      ? await count('minion_jobs', `SELECT count(*)::bigint::text AS n FROM minion_jobs WHERE status <> ALL($1::text[])`, [TERMINAL_JOB_STATUSES])
      : 0;
    const segmentedPages = tables.has('pages')
      && (await query(`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'pages' AND column_name = 'body_storage'`)).length
      ? await count('pages', `SELECT count(*)::bigint::text AS n FROM pages WHERE body_storage = 'segmented'`)
      : 0;

    return {
      version: SEED_RECORD_VERSION,
      seed_id: seedId,
      started_at: started.toISOString(),
      finished_at: now().toISOString(),
      primary_engine: opts.primaryEngine,
      fingerprint_context: fingerprintContext,
      ...(opts.storage ? { storage: opts.storage } : {}),
      relations,
      losses: { values, not_copied: notCopied, gaps },
      unseeded_gap_rows: gaps,
      unseeded_gap_rows_total: Object.values(gaps).reduce((a, b) => a + b, 0),
      non_terminal_jobs: nonTerminalJobs,
      segmented_pages: segmentedPages,
      digests: true,
    };
  }, { readOnly: true });
}

export function seedRecordPath(dir: string): string {
  return join(dir, 'seed.json');
}

/** Writes `seed.json` atomically (temp file plus rename), mode 0600. */
export function writeSeedRecord(dir: string, record: SeedRecord): string {
  const path = seedRecordPath(dir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

/**
 * Whether a directory entry named seed.json is there at all, whatever it is: a file, a directory, a link (a link that points
 * nowhere included) or something that cannot be read. Only an entry that is truly absent (the entry itself, never what a
 * link leads to) is false; an entry that cannot be examined counts as present.
 */
export function seedRecordEntryExists(dir: string): boolean {
  try { lstatSync(seedRecordPath(dir)); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; } // silent-read-ok: only a missing entry is absent; every other failure is a present entry
}

/** The seed record, or null when the store was never seeded (or the file is unreadable). */
export function readSeedRecord(dir: string): SeedRecord | null {
  const path = seedRecordPath(dir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as SeedRecord;
    return parsed?.version === SEED_RECORD_VERSION && typeof parsed.seed_id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export type SeedSwapCheck =
  | { ok: true; seed_id: string }
  | { ok: false; code: 'not_seeded'; message: string }
  | { ok: false; code: 'unseeded_gaps'; message: string; gaps: Record<string, number> };

/**
 * The seed's part of the swap safety checks: a swap to the seeded store is refused until a seed finished, and
 * while any gap holds a row (the store would serve answers without that brain state).
 */
export function seedSwapCheck(record: SeedRecord | null): SeedSwapCheck {
  if (!record) return { ok: false, code: 'not_seeded', message: 'The Rust store was never seeded: run gbrain engine shadow seed.' };
  const gaps = Object.fromEntries(Object.entries(record.unseeded_gap_rows).filter(([, n]) => n > 0));
  if (record.unseeded_gap_rows_total > 0 || Object.keys(gaps).length) {
    const named = Object.entries(gaps).map(([g, n]) => `${g} ${n}`).join(', ');
    return { ok: false, code: 'unseeded_gaps', gaps, message: `The primary holds rows the Rust store did not copy: ${named}.` };
  }
  return { ok: true, seed_id: record.seed_id };
}
