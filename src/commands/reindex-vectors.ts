/**
 * `gbrain reindex --vectors [--dry-run] [--json]` — rebuild every HNSW vector
 * index in the brain from the stored vectors.
 *
 * #4616: a PGLite WAL reset (auto-repair or `gbrain pglite-repair`) resets the
 * log in place but never rebuilds indexes, so an HNSW index can miss rows
 * written just before the crash. Those pages stay reachable by `gbrain get`
 * and keyword search while vector search never returns them. Rebuilding the
 * index from the table is the fix; no vector is re-embedded and nothing is
 * paid. Postgres rebuilds concurrently so reads and writes continue.
 */
import type { BrainEngine } from '../core/engine.ts';
import { quoteIdentifier } from '../core/search/embedding-column.ts';
import { withHnswBuildMemory } from '../core/vector-index.ts';

/** Names Postgres gives the copies an interrupted REINDEX CONCURRENTLY leaves behind (`<index>_ccnew`, `_ccnew1`, `_ccold`). */
const INTERRUPTED_REINDEX_COPY = /_cc(?:new|old)[0-9]*$/;

export const REINDEX_VECTORS_COMMAND = 'gbrain reindex --vectors';

export interface ReindexVectorsResult {
  indexes: { table: string; index: string }[];
  rebuilt: number;
  dry_run: boolean;
  /** Invalid copies of an interrupted REINDEX CONCURRENTLY, dropped (or, on --dry-run, to be dropped) instead of rebuilt. */
  dropped: string[];
}

export async function runReindexVectors(engine: BrainEngine, args: string[]): Promise<ReindexVectorsResult> {
  const dryRun = args.includes('--dry-run');
  const rows = (await engine.executeRaw<{ table: string; index: string; column: string; valid: boolean }>(
    `SELECT p.tablename AS table, p.indexname AS index, a.attname AS column, i.indisvalid AS valid FROM pg_indexes p
       JOIN pg_index i ON i.indexrelid = to_regclass(quote_ident(p.indexname))
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE p.schemaname = current_schema() AND p.indexdef ~* 'USING hnsw' ORDER BY p.tablename, p.indexname`));
  // An interrupted REINDEX CONCURRENTLY leaves its new copy behind, invalid. Rebuilding that copy would make it a second
  // live HNSW index on the same column, which every later write then updates: drop it instead.
  const copies = rows.filter(r => !r.valid && INTERRUPTED_REINDEX_COPY.test(r.index));
  const targets = rows.filter(r => !copies.includes(r));
  const indexes = targets.map(({ table, index }) => ({ table, index }));
  let rebuilt = 0;
  for (const { table, index } of dryRun ? [] : copies) {
    if (!args.includes('--json')) process.stderr.write(`[reindex] dropping ${table}.${index}, left invalid by an interrupted rebuild\n`);
    await runRebuildStatement(engine, concurrently => `DROP INDEX ${concurrently}IF EXISTS ${quoteIdentifier(index)}`);
  }
  for (const { table, index, column } of dryRun ? [] : targets) {
    if (!args.includes('--json')) process.stderr.write(`[reindex] rebuilding ${table}.${index}\n`);
    await withHnswBuildMemory(engine, table, column, () =>
      runRebuildStatement(engine, concurrently => `REINDEX INDEX ${concurrently}${quoteIdentifier(index)}`));
    rebuilt++;
  }
  const result = { indexes, rebuilt, dry_run: dryRun, dropped: copies.map(c => c.index) };
  if (args.includes('--json')) console.log(JSON.stringify(result));
  else console.log(dryRun
    ? `reindex --vectors: would rebuild ${indexes.length} vector index(es): ${indexes.map(i => i.index).join(', ') || '(none)'}`
    : `reindex --vectors: rebuilt ${rebuilt} vector index(es)`);
  if (!args.includes('--json') && copies.length) console.log(`reindex --vectors: ${dryRun ? 'would drop' : 'dropped'} ${copies.length} invalid copy(ies) of an interrupted rebuild: ${copies.map(c => c.index).join(', ')}`);
  return result;
}

/**
 * A vector index rebuild takes minutes to hours, longer than the pool's statement_timeout (5 min by default), which
 * would cancel it and leave an invalid `_ccnew` copy. Postgres runs the statement CONCURRENTLY (reads and writes go on)
 * on a reserved connection with the timeout lifted, as the deferred ANN build does, and restores it afterwards.
 */
async function runRebuildStatement(engine: BrainEngine, statement: (concurrently: string) => string): Promise<void> {
  switch (engine.kind) {
    case 'pglite':
    case 'rust':
      await engine.executeRaw(statement(''));
      return;
    case 'postgres':
      await engine.withReservedConnection(async conn => {
        await conn.executeRaw('SET statement_timeout = 0');
        try { await conn.executeRaw(statement('CONCURRENTLY ')); } finally { await conn.executeRaw('RESET statement_timeout'); }
      });
      return;
    default: {
      const unreachable: never = engine.kind;
      throw new Error(`Unsupported engine kind: ${String(unreachable)}`);
    }
  }
}
