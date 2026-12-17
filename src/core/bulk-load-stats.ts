/**
 * Planner statistics for a bulk load on Postgres.
 *
 * Autovacuum owns statistics in steady state, but an import into a new brain
 * fills `pages`, `content_chunks`, `tags` and `links` from empty in minutes,
 * often before autoanalyze's first pass. A prepared statement planned while a
 * table was empty keeps its generic plan, a sequential scan, until something
 * invalidates it, so every per-page lookup reads the whole growing table and
 * the load is quadratic in its own size. ANALYZE is that invalidation.
 *
 * Bulk import, managed sync and the stale link drain call this on their page
 * cadence. A table is analyzed only once its heap has at least doubled since
 * `pg_class.relpages` was last recorded, so a load costs O(log rows) ANALYZEs
 * per table and a small write to an established brain costs none. The lock is
 * NOWAIT (#7083): a table a vacuum or another ANALYZE holds is left to it.
 */
import type { BrainEngine } from './engine.ts';
import { analyzeDeferred, lockTableForAnalyze } from './analyze-lock.ts';
import { isEngineCapabilityRefusal } from './engine-capability-refusal.ts';

/** Pages between checks when `import.analyze_every_pages` is unset (one catalog read per check). */
export const BULK_LOAD_CHECK_EVERY_PAGES = 100;
/** Below this many heap blocks a sequential scan is as good as an index read. */
export const BULK_LOAD_MIN_BLOCKS = 16;

const PAGE_TABLES = ['pages', 'content_chunks', 'tags', 'page_aliases', 'page_write_guards'] as const;
const LINK_TABLES = ['pages', 'links', 'link_relationships', 'link_transitions', 'timeline_entries', 'wanted_links', 'page_write_guards'] as const;
export type BulkLoadTable = typeof PAGE_TABLES[number] | typeof LINK_TABLES[number];

const TABLES_BY_REASON: Partial<Record<string, readonly BulkLoadTable[]>> = {
  import: PAGE_TABLES,
  managed_sync: PAGE_TABLES,
  extract: LINK_TABLES,
};

/** The tables a bulk pass of this kind fills, or null for a caller that is not one. */
export const bulkLoadTables = (reason: string): readonly BulkLoadTable[] | null => TABLES_BY_REASON[reason] ?? null;

/** ANALYZE the named tables that have outgrown their recorded size. Statistics upkeep never fails the load. */
export async function analyzeOutgrownTables(engine: BrainEngine, tables: readonly BulkLoadTable[]): Promise<Array<{ table: BulkLoadTable; ms: number }>> {
  const analyzed: Array<{ table: BulkLoadTable; ms: number }> = [];
  const rows = await engine.executeRaw<{ name: string }>(
    `SELECT t.name FROM unnest($1::text[]) AS t(name) JOIN pg_class c ON c.oid = to_regclass(t.name)
      WHERE pg_relation_size(c.oid) / current_setting('block_size')::bigint >= GREATEST($2::int, 2 * c.relpages)`,
    [[...tables], BULK_LOAD_MIN_BLOCKS]);
  const outgrown = new Set(rows.map(row => row.name));
  for (const table of tables) {
    if (!outgrown.has(table)) continue;
    const started = performance.now();
    try {
      await engine.transaction(async tx => {
        await tx.executeRaw("SET LOCAL statement_timeout = '30s'");
        await lockTableForAnalyze(tx, table);
        await tx.executeRaw(`ANALYZE ${table}`);
      });
      analyzed.push({ table, ms: Math.round(performance.now() - started) });
    } catch (error) {
      if (isEngineCapabilityRefusal(error)) throw error;
      if (!analyzeDeferred(error)) console.error(`  Warning: could not refresh planner statistics for ${table} (${error instanceof Error ? error.message : String(error)}); the load continues.`);
    }
  }
  return analyzed;
}
