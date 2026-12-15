import type { PGlite } from '@electric-sql/pglite';
import { supportsHnswIterativeScan } from '../vector-index.ts';
import { VECTOR_EXTENSION_VERSION_SQL } from '../search/vector-statement.ts';
import { VECTOR_SETTING_DEFAULTS } from '../search/vector-settings.ts';
import { hnswScanSettings, type HnswScanOpts } from '../postgres-engine/jit-off-statement.ts';

const PGLITE_ITERATIVE_SUPPORT = Symbol('gbrain.pgliteHnswIterativeSupport');

type PgliteWithCache = Pick<PGlite, 'query' | 'transaction'> & {
  [PGLITE_ITERATIVE_SUPPORT]?: boolean;
};

// engine-sql-ok: pgvector HNSW GUC SET LOCAL / version probe is an engine session capability check
export async function runPgliteHnswScan<T>(
  rootDb: PgliteWithCache,
  conn: Pick<PGlite, 'query' | 'transaction'>,
  nested: boolean,
  sql: string,
  params: unknown[] | undefined,
  scan: HnswScanOpts,
): Promise<T[]> {
  let iterative = rootDb[PGLITE_ITERATIVE_SUPPORT];
  if (iterative === undefined) {
    if (nested) {
      await conn.query('SAVEPOINT _gbrain_hnsw_probe');
      try {
        const res = await conn.query<{ extversion?: string }>(VECTOR_EXTENSION_VERSION_SQL);
        iterative = supportsHnswIterativeScan(res.rows[0]?.extversion);
        await conn.query('RELEASE SAVEPOINT _gbrain_hnsw_probe');
        rootDb[PGLITE_ITERATIVE_SUPPORT] = iterative;
      } catch {
        // silent-read-ok: savepoint rollback cleanup after failed pg_extension probe; falls back to non-iterative HNSW scan
        await conn.query('ROLLBACK TO SAVEPOINT _gbrain_hnsw_probe').catch(() => {});
        // silent-read-ok: savepoint release cleanup after failed pg_extension probe; falls back to non-iterative HNSW scan
        await conn.query('RELEASE SAVEPOINT _gbrain_hnsw_probe').catch(() => {});
        iterative = false;
      }
    } else {
      try {
        const res = await conn.query<{ extversion?: string }>(VECTOR_EXTENSION_VERSION_SQL);
        iterative = supportsHnswIterativeScan(res.rows[0]?.extversion);
        rootDb[PGLITE_ITERATIVE_SUPPORT] = iterative;
      } catch { // silent-read-ok: failed pg_extension probe safely falls back to non-iterative HNSW scan and retries next call
        iterative = false;
      }
    }
  }
  const { sql: setStmts, map } = hnswScanSettings(scan, iterative);
  if (!nested) {
    return conn.transaction(async tx => {
      for (const stmt of setStmts) await tx.query(stmt);
      return (await tx.query<T>(sql, params)).rows;
    });
  }
  const names = Object.keys(map);
  const prev = (await conn.query<{ name: string; value: string | null }>(
    'SELECT name, current_setting(name, true) AS value FROM unnest($1::text[]) AS s(name)',
    [names],
  )).rows;
  const setSql = 'SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS s(name, value)';
  await conn.query(setSql, [names, names.map(n => map[n]!)]);
  const res = await conn.query<T>(sql, params);
  await conn.query(setSql, [prev.map(r => r.name), prev.map(r => r.value ?? VECTOR_SETTING_DEFAULTS[r.name] ?? 'on')]);
  return res.rows;
}
