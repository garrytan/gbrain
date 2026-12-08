/**
 * The shadow seed's gap count: the rows of every primary table that the seed neither copies,
 * carries inside a copied relation, nor leaves behind on purpose (rust/docs/store/seed.md, "Every
 * other primary table"). The Rust store's `seedPlan()` names the copied relations, the carried
 * tables and the not-copied list; anything else in the primary's catalog is a gap. A not-copied
 * table can still hold rows that are brain state (`gap_rows`): those rows are counted as a gap
 * of their own, and so can a column of a copied relation the store cannot keep yet (`gap_columns`,
 * counted only when the primary has the column). A swap to the seeded store is refused while any gap count is above zero.
 *
 * The count runs inside the seed's read-only snapshot through `query`, so it sees exactly the
 * rows the copy saw. Each count goes through `count`, which the seed makes carry its complete-read test in the same
 * statement (seed-reads.ts `readsCompleteExpr`).
 */
import type { SeedPlan } from '../core/rust-engine/store.ts';
import { normalizeSlug } from '../core/utils.ts';

/** Runs one read in the seed's snapshot. */
export type SeedQuery = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/** Runs one `SELECT count(*)::bigint::text AS n ...` statement over `table` and returns n; the seed passes one that guards each count. */
export type SeedCount = (table: string, sql: string, params?: unknown[]) => Promise<number>;

const plainCount = (query: SeedQuery): SeedCount => async (_table, sql, params) => Number((await query(sql, params))[0]?.n ?? 0);

/** The primary tables that hold the folder rules and the pending prefixes: gap tables, so the seed leaves them behind. */
export const FOLDER_RULE_TABLES = ['access_rules', 'access_pending_coverage'] as const;

/**
 * Whether a seed's brain holds folder rules the store lacks: any gap count on a table of {@link FOLDER_RULE_TABLES} above zero,
 * or one that is missing or not a number (a record from before the count, or an unreadable one: fail closed). Zero in both is
 * the only way it is false.
 */
export function seedHoldsFolderRules(gaps: Record<string, unknown> | null | undefined): boolean {
  return FOLDER_RULE_TABLES.some((table) => {
    const n = gaps?.[table];
    return typeof n !== 'number' || !Number.isFinite(n) || n > 0;
  });
}

/** A table name or column name taken from the plan or the catalog, safe to quote. */
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function quoted(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`shadow seed: unexpected table or column name ${JSON.stringify(name)}`);
  return `"${name}"`;
}

/** The base tables of the primary's schema, sorted. */
export async function primaryTables(query: SeedQuery): Promise<string[]> {
  const rows = await query(
    `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      ORDER BY 1`,
  );
  return rows.map(r => String(r.name));
}

/**
 * The gap counts, keyed by gap name and sorted: one entry per primary table the plan does not
 * cover (named by the table), and one per `gap_rows` filter of a not-copied table. Zero counts are
 * included, so the report names every gap.
 */
export async function countSeedGaps(plan: SeedPlan, query: SeedQuery, count: SeedCount = plainCount(query)): Promise<Record<string, number>> {
  const covered = new Set<string>([
    ...plan.relations.map(r => r.relation),
    ...plan.carried.map(([table]) => table),
    ...plan.not_copied.map(n => n.table),
  ]);
  const tables = await primaryTables(query);
  const present = new Set(tables);
  const counts: Record<string, number> = {};
  for (const table of tables) {
    if (covered.has(table)) continue;
    counts[table] = await count(table, `SELECT count(*)::bigint::text AS n FROM ${quoted(table)}`);
  }
  for (const n of plan.not_copied) {
    if (!n.gap_rows || !present.has(n.table)) continue;
    counts[n.gap_rows.gap] = await count(
      n.table,
      `SELECT count(*)::bigint::text AS n FROM ${quoted(n.table)} WHERE ${quoted(n.gap_rows.column)}::text = $1`,
      [n.gap_rows.equals],
    );
  }
  for (const g of plan.gap_columns) {
    if (!present.has(g.table)) continue;
    const [col] = await query(
      `SELECT 1 AS present FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
      [g.table, g.column],
    );
    if (!col) continue;
    counts[g.gap] = await count(g.table, `SELECT count(*)::bigint::text AS n FROM ${quoted(g.table)} WHERE ${quoted(g.column)} IS NOT NULL`);
  }
  const notNormal = await countSlugsNotNormal(query, present);
  if (notNormal > 0) counts[SLUG_NOT_NORMAL_GAP] = notNormal;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The gap of pages and slug aliases stored under a slug that is not in normal form (counted only when above zero). */
export const SLUG_NOT_NORMAL_GAP = 'pages.slug_not_normal';

/**
 * Pages and slug aliases whose slug differs from its normal form (normalizeSlug: lowercase, then NFC; master #9944). The
 * Rust store keeps only the normal form and reads by it, so such a row would be unreachable after a swap. SQL keeps only
 * slugs with a character outside [a-z0-9/._-] (Postgres lower() under a C locale lowers ASCII only), and the test is in JS.
 */
async function countSlugsNotNormal(query: SeedQuery, present: Set<string>): Promise<number> {
  let n = 0;
  for (const [table, column] of [['pages', 'slug'], ['slug_aliases', 'alias_slug']] as const) {
    if (!present.has(table)) continue;
    const rows = await query(`SELECT ${quoted(column)} AS slug FROM ${quoted(table)} WHERE ${quoted(column)} ~ '[^a-z0-9/._-]'`);
    for (const row of rows) if (typeof row.slug === 'string' && row.slug !== normalizeSlug(row.slug)) n++;
  }
  return n;
}
