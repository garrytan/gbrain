/**
 * The language stamp of the keyword index. Its own file because every connect reads it: `search-vector.ts` also
 * exports the rebuild, which loads the Postgres driver (test/cli-socket-warm-graph.test.ts).
 */
import type { SqlExecutor } from './executor.ts';

/**
 * The body of the function the `pages` trigger maintains `search_vector` with, where migration v123 and
 * `gbrain reindex-search-vector` stamp the text search configuration; null before the schema exists.
 */
export async function readPageSearchVectorFunctionSource(exec: Pick<SqlExecutor, 'executeRaw'>): Promise<string | null> {
  const rows = await exec.executeRaw<{ source: string }>(
    `SELECT p.prosrc AS source FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = to_regclass('pages') AND p.proname = 'update_page_search_vector' LIMIT 1`
  );
  return rows[0]?.source ?? null;
}
