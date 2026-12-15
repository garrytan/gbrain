import type { EngineRawRead } from './cli-reads-ops.ts';

/**
 * Default HNSW scan bounds for filtered fact-neighbour lookups.
 *
 * `idx_facts_embedding_hnsw` is a global HNSW index across all active facts.
 * Filtered lookups (same entity/source, visibility, freshness, or conflict band)
 * therefore run with bounded pgvector iterative scanning (`strict_order` so
 * `FETCH FIRST N ROWS WITH TIES` sees monotone distances) and fall back to an
 * exact scan ONLY when the indexed pass returns fewer than `limit` candidates
 * AND a cheap `hasMore` probe confirms an unseen eligible row exists (for
 * example on pgvector < 0.8.0 without iterative scan or when >20,000 excluded
 * neighbours precede the target pool).
 */
export const FACT_HNSW_MAX_SCAN_TUPLES = 20_000;
export const FACT_HNSW_MIN_EF_SEARCH = 200;

export interface HnswFactLookupOpts<T> {
  /** Primary HNSW-indexed query (pure single-key `ORDER BY <=>` + `FETCH FIRST N ROWS WITH TIES` + outer tie-break). */
  indexedSql: string;
  /** Exact fallback query breaking HNSW order (`+ 0`) when the indexed pass underfills and `hasMore` finds unseen rows. */
  exactSql: string;
  params: unknown[];
  /** Optional parameter list for `exactSql` when its placeholder count differs from `indexedSql` (defaults to `params`). */
  exactParams?: unknown[];
  /** Candidate budget N (inner `FETCH FIRST N ROWS WITH TIES` and outer `LIMIT N`). */
  limit: number;
  /** Cheap existence check run ONLY on underfill (`rows.length < limit`). Returning 0 rows skips the exact fallback. */
  hasMore?:
    | { sql: string; params: (rows: T[]) => unknown[] }
    | ((rows: T[]) => { sql: string; params: unknown[] });
  maxScanTuples?: number;
  mode?: 'strict_order' | 'relaxed_order';
  jitOff?: boolean;
  timeoutMs?: number;
}

export async function runHnswFactLookup<T>(
  raw: EngineRawRead,
  opts: HnswFactLookupOpts<T>,
): Promise<T[]> {
  const rows = await raw<T>(opts.indexedSql, opts.params, {
    jitOff: opts.jitOff ?? true,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    hnswScan: {
      limit: Math.max(opts.limit, FACT_HNSW_MIN_EF_SEARCH),
      mode: opts.mode ?? 'strict_order',
      maxScanTuples: opts.maxScanTuples ?? FACT_HNSW_MAX_SCAN_TUPLES,
    },
  });
  if (rows.length >= opts.limit) return rows;
  if (opts.hasMore) {
    const probe = typeof opts.hasMore === 'function'
      ? opts.hasMore(rows)
      : { sql: opts.hasMore.sql, params: opts.hasMore.params(rows) };
    const more = await raw<Record<string, unknown>>(probe.sql, probe.params, {
      jitOff: opts.jitOff ?? true,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    if (more.length === 0) return rows;
  }
  return raw<T>(opts.exactSql, opts.exactParams ?? opts.params, {
    jitOff: opts.jitOff ?? true,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
}
