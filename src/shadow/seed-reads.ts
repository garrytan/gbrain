/**
 * The seed's complete-read check (rust/docs/store/seed.md#seed_reads_limited). The seed copies and counts what its
 * login can read. A table whose reads row-level security limits (or that the login cannot select at all) shows the seed
 * fewer rows than the primary holds: a hidden `derivation_inputs` row gives a gap of zero, and the store then serves
 * pages derived from rows the primary hides. So the seed asks the v328 reads-complete test of every table it reads, and
 * refuses with `SeedReadsLimitedError` when any answers no.
 *
 * Discovery runs outside the transaction. Inside it, every selectable table is locked ACCESS SHARE before the first
 * snapshot statement, in sorted order, with a bounded `lock_timeout`: a policy change needs ACCESS EXCLUSIVE, so it waits
 * for the seed instead of landing between the check and the reads. A table without SELECT is refused without a lock
 * attempt. A table the snapshot sees that discovery did not lock rolls the attempt back before any store call.
 */
import { ownerOnlyReadsCompleteExpr } from '../core/schema-migrations/v328-owner-only-reads-complete.ts';
import { quoteIdent, readKeysetRowsGuarded, type DigestPlan, type KeysetRow } from '../core/persistence/graduation-digest.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { ColumnMeta } from '../core/persistence/engine-graduation.types.ts';
import { MARKS_TABLE, SnapshotRetry, type MarksQuery } from './marks-probe.ts';

export const SEED_READS_DOC = 'rust/docs/store/seed.md#seed_reads_limited';
export const SEED_READS_REQUIREMENT = 'the seed login must SELECT every row of each listed table';
/** The last line of the refusal: what to do next. It never names a way to widen the login's reads. */
export const SEED_READS_FIX = 'Ask the primary database operator for an authorized complete-read login for the listed tables; after that is supplied, retry once, using gbrain engine shadow seed --restart only to replace a partial shadow store. This does not modify the primary.';
/** How long the seed waits for the table locks before it gives up. */
export const DEFAULT_SEED_LOCK_TIMEOUT_MS = 15_000;

export class SeedReadsLimitedError extends Error {
  readonly code = 'seed_reads_limited';
  readonly requirement = SEED_READS_REQUIREMENT;
  readonly doc = SEED_READS_DOC;
  /** `none`: refused before the first store call. `partial`: rows had reached the store, which must be replaced. */
  constructor(readonly tables: string[], readonly role: string, readonly schema: string, readonly outcome: 'none' | 'partial') {
    super([
      `shadow seed: this login's reads of ${tables.length === 1 ? 'a table' : 'some tables'} are limited, so a seed from it would copy fewer rows than the primary holds.`,
      `Tables: ${tables.join(', ')}`,
      `Role: ${role}; schema: ${schema}`,
      `Requirement: ${SEED_READS_REQUIREMENT}.`,
      outcome === 'none' ? 'The Rust store was not written.' : 'The Rust store holds a partial seed and no seed.json was written.',
      `See ${SEED_READS_DOC}.`,
      SEED_READS_FIX,
    ].join('\n'));
  }

  /** What `--json` prints: no credentials and no URL. */
  toJSON(): Record<string, unknown> {
    return { code: this.code, tables: this.tables, role: this.role, schema: this.schema, outcome: this.outcome, requirement: this.requirement, doc: this.doc, fix: SEED_READS_FIX };
  }
}

export interface SeedTable {
  /** `schema.name`, quoted where the name needs it: usable in LOCK TABLE and as a regclass. */
  name: string;
  selectable: boolean;
}

export interface SeedTables {
  role: string;
  schema: string;
  tables: SeedTable[];
}

// The server quotes each part where it needs it: upper case, odd characters, and a reserved word (a schema named
// "select" must not reach LOCK TABLE as `select.pages`, a syntax error).
const TABLES_SQL = `SELECT pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) AS name, pg_catalog.has_table_privilege(c.oid, 'SELECT')::text AS selectable,
    (c.oid = pg_catalog.to_regclass('${MARKS_TABLE}'))::text AS marks
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname = current_schema()
  ORDER BY 1, 2`;

/** The base tables of the current schema except the marks table (the one `MARKS_TABLE` resolves to, probed apart), with whether this login may select each. */
export async function discoverSeedTables(run: MarksQuery): Promise<SeedTables> {
  const [who] = await run('SELECT current_user::text AS role, current_schema()::text AS schema');
  const rows = await run(TABLES_SQL);
  const tables = rows
    .filter(r => r.marks !== 'true')
    .map(r => ({ name: String(r.name), selectable: r.selectable === 'true' }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { role: String(who?.role ?? ''), schema: String(who?.schema ?? ''), tables };
}

/** The tables to lock: every selectable one, plus the marks when the login may lock them, in sorted order. */
export function lockNames(found: SeedTables, marksLockable: boolean): string[] {
  const names = found.tables.filter(t => t.selectable).map(t => t.name);
  if (marksLockable) names.push(MARKS_TABLE);
  return names.sort();
}

/** The tables this login cannot select, as the refusal names them. */
export function unselectable(found: SeedTables): string[] {
  return found.tables.filter(t => !t.selectable).map(t => t.name).sort();
}

/** The snapshot sees the same tables, with the same privileges, as discovery locked; else the attempt starts over. */
export async function checkTablesInSnapshot(query: MarksQuery, before: SeedTables): Promise<void> {
  const now = await discoverSeedTables(query);
  const key = (t: SeedTables): string => JSON.stringify(t.tables.map(x => [x.name, x.selectable]));
  if (key(now) !== key(before)) throw new SnapshotRetry('the primary\'s tables changed after discovery');
}

/** Tables among `names` whose reads are not complete for this login (v328 reads-complete test), sorted. The marks have their own refusal. */
export async function incompleteTables(query: MarksQuery, names: readonly string[]): Promise<string[]> {
  if (!names.length) return [];
  const rows = await query(
    `/* seed_reads_complete */ SELECT t.name::text AS name FROM pg_catalog.unnest($1::text[]) AS t(name)
      WHERE NOT (${ownerOnlyReadsCompleteExpr('t.name::pg_catalog.regclass', "'r'")}) ORDER BY 1`,
    [names],
  );
  return rows.map(r => String(r.name));
}

/**
 * The v328 reads-complete test of every selectable table in `found` as one SQL expression: true only when this login reads
 * every row of each. Each read the seed copies or counts carries it in its own statement. Postgres checks role membership
 * against the live catalog, not the snapshot, and a membership change takes no lock on the table: a membership revoked
 * after a check in a statement of its own filters the read beside it with the check passing (and one granted again
 * before the next check leaves no trace). Null when no table is selectable.
 */
export function readsCompleteExpr(found: SeedTables): string | null {
  const names = found.tables.filter(t => t.selectable).map(t => `'${t.name.replace(/'/g, "''")}'`);
  if (!names.length) return null;
  return `NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY[${names.join(', ')}]::text[]) AS rc(name)
    WHERE NOT (${ownerOnlyReadsCompleteExpr('rc.name::pg_catalog.regclass', "'r'")}))`;
}

/** The tables one relation's read touches, as a refusal names them (`relationRead` joins two more into pages). */
export const relationTables = (relation: string): string[] => (relation === 'pages' ? ['page_projection_jobs', 'pages', 'sources'] : [relation]);

/**
 * The reads-complete test of the tables one relation's read touches, as one SQL expression. A reconcile read carries it in
 * its own statement. The names resolve through the search path, as the read's own FROM does.
 */
export function relationReadsExpr(relation: string): string {
  return readsCompleteExpr({ role: '', schema: '', tables: relationTables(relation).map(name => ({ name: quoteIdent(name), selectable: true })) })!;
}

/** True when this login's reads of the tables one relation's read touches are not complete (v328 test): what it cannot see is not proof of a delete. */
export async function relationReadsLimited(query: MarksQuery, relation: string): Promise<boolean> {
  const [row] = await query(`/* relation_reads_complete */ SELECT coalesce((${relationReadsExpr(relation)}), false)::text AS complete`);
  return row?.complete !== 'true';
}

/**
 * The highest `id` of a relation, read in the same statement as the reads-complete test of that table, or null when the
 * test fails there: a table this login reads only in part has a highest id that may be lower than the primary's, or NULL,
 * and a counter check against it could pass over a counter that sits below an existing id. `max` is null for a table
 * the login reads in full and that holds no row. The caller reads it under a lock on the table (`ReadOptions.lock`).
 */
export async function readRelationMax(query: MarksQuery, relation: string): Promise<{ max: string | null } | null> {
  const table = quoteIdent(relation);
  const complete = readsCompleteExpr({ role: '', schema: '', tables: [{ name: table, selectable: true }] })!;
  const [row] = await query(`/* relation_max_id */ SELECT max(t."id")::text AS m, coalesce((${complete}), false)::text AS complete FROM ${table} AS t`);
  return row?.complete === 'true' ? { max: typeof row.m === 'string' ? row.m : null } : null;
}

/**
 * One keyset batch of a relation, read in the same statement as its reads-complete test, or null when that test fails there.
 * Postgres checks role membership against the live catalog: a membership revoked after a check in a statement of its own
 * filters the read beside it, and the rows it hides would read as deleted.
 */
export async function readRelationGuarded(tx: BrainEngine, read: DigestPlan, relation: string, after: readonly string[] | null, limit: number): Promise<KeysetRow[] | null> {
  const batch = await readKeysetRowsGuarded(tx, read, after, limit, relationReadsExpr(relation));
  return batch.guard ? batch.rows : null;
}

/**
 * The highest key of `relation` under `read.filter` (the copy's finish line; null for an empty table), with `guard` (a
 * reads-complete or marks-readable test) in the same statement, as in `readRelationGuarded`: a test in a statement of
 * its own can pass while the read beside it is filtered, and a finish line read short (or as an empty table) would end
 * the copy with rows missing. Null when the guard fails; a null `guard` reads unguarded.
 */
export async function readFinishLine(tx: BrainEngine, read: DigestPlan, relation: string, guard: string | null): Promise<{ upper: string[] | null } | null> {
  const col = (k: ColumnMeta) => `t.${quoteIdent(k.name)}`;
  const keys = read.key.map((k, i) => `${col(k)}::text AS ${quoteIdent(`k${i}`)}`).join(', ');
  const desc = read.key.map(k => `${k.collatable ? `${col(k)} COLLATE "C"` : col(k)} DESC`).join(', ');
  const from = `FROM ${quoteIdent(relation)} AS t${read.filter ? ` WHERE (${read.filter})` : ''} ORDER BY ${desc} LIMIT 1`;
  const sql = guard === null ? `SELECT ${keys}, 'found'::text AS __row, 'true' AS __guard ${from}`
    : `SELECT coalesce((${guard}), false)::text AS __guard, r.* FROM (SELECT 1) AS g LEFT JOIN LATERAL (SELECT ${keys}, 'found'::text AS __row ${from}) AS r ON true`;
  const [row] = await tx.executeRaw<Record<string, string | null>>(sql);
  if (guard !== null && row?.__guard !== 'true') return null;
  return { upper: row?.__row === 'found' ? read.key.map((_, i) => row[`k${i}`] as string) : null };
}

/**
 * The refusal for a read whose own statement found the reads incomplete. The tables are asked again; a membership granted
 * back since leaves none, so `read` (the tables that statement read) is named instead.
 */
export async function readsLimitedError(query: MarksQuery, found: SeedTables, read: readonly string[], outcome: 'none' | 'partial'): Promise<SeedReadsLimitedError> {
  const selectable = found.tables.filter(t => t.selectable).map(t => t.name);
  const limited = [...unselectable(found), ...await incompleteTables(query, selectable)].sort();
  return new SeedReadsLimitedError(limited.length ? limited : [...read].sort(), found.role, found.schema, outcome);
}

/** Throws `SeedReadsLimitedError` when any table in `found` is incomplete for this login: unselectable, or limited by row-level security. */
export async function refuseLimitedReads(query: MarksQuery, found: SeedTables, outcome: 'none' | 'partial'): Promise<void> {
  const selectable = found.tables.filter(t => t.selectable).map(t => t.name);
  const limited = [...unselectable(found), ...await incompleteTables(query, selectable)].sort();
  if (limited.length) throw new SeedReadsLimitedError(limited, found.role, found.schema, outcome);
}
