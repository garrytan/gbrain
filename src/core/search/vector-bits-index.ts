/**
 * The sign-bit index over chunk vectors, on Postgres brains whose full vector index doesn't fit in memory.
 *
 * A search has to read the index blocks near its question. The full index holds whole vectors (about 7 KB each), so on
 * a brain where it is larger than `shared_buffers` a new question reads thousands of them from disk, and one limited by
 * date, type or a small source many more, because the walk passes every row the filter drops. This index holds one bit
 * per number, about a twentieth of that, and stays in memory. Those searches take more of its nearest rows than they
 * need and score them with the whole vectors, so scores and order are the canonical ones. A search over most of the
 * brain keeps the full index: scoring the candidates reads about as many blocks as that walk.
 *
 * The catalog decides: only a valid, ready index with the column's dimensions is used. Without one, with the setting off
 * or when the check fails, searches use the index they used before. postgres-engine/vector-bits-build.ts builds it.
 */
import type { BrainEngine } from '../engine.ts';
import type { SearchOpts } from '../types.ts';
import { engineKey } from '../engine-key.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isPostgresEngineKind, supportsHnswIterativeScan, PGVECTOR_HNSW_VECTOR_MAX_DIMS } from '../vector-index.ts';
import { normalizeEngineColumn } from './embedding-column.ts';

export const VECTOR_BITS_INDEX_KEY = 'search.vector_bits_index';
/** What the background build remembers between runs: `retry:N`, `failed_exhausted` or `ready`. The catalog is the truth. */
export const VECTOR_BITS_STATE_KEY = 'search.vector_bits_state';

/** How long a process goes on using what it last read; `gbrain embeddings bits drop` waits this long before it drops. */
export const BITS_PLAN_TTL_MS = 60_000;

/** Catalog rows only: `pg_get_indexdef` would wait for a lock on the table, and every search asks this first. */
const BITS_PLAN_SQL = `
  SELECT (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS extversion,
         (SELECT value FROM config WHERE key = '${VECTOR_BITS_INDEX_KEY}') AS setting,
         a.atttypmod AS dims
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam AND am.amname = 'hnsw'
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'embedding' AND NOT a.attisdropped
    JOIN pg_attribute bits ON bits.attrelid = i.indexrelid AND bits.attnum = 1 AND bits.atttypmod = a.atttypmod
    JOIN pg_opclass o ON o.oid = i.indclass[0] AND o.opcname = 'bit_hamming_ops'
   WHERE i.indrelid = to_regclass('content_chunks') AND i.indexprs IS NOT NULL AND i.indpred IS NULL AND i.indisvalid AND i.indisready
     AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = i.indexrelid
                  AND d.refclassid = 'pg_class'::regclass AND d.refobjid = i.indrelid AND d.refobjsubid = a.attnum)`;

interface BitsPlanRow { extversion: string | null; setting: string | null; dims: number | null }

export function bitsIndexSettingOn(value: string | null | undefined): boolean {
  return value?.trim().toLowerCase() !== 'false';
}

export function vectorBitsIndexValueProblem(value: string): string | null {
  return value === 'true' || value === 'false' ? null : `${VECTOR_BITS_INDEX_KEY} must be true or false (got '${value}'). Nothing was written.`;
}

const plans = new WeakMap<object, { due: number; dims?: number; reading?: Promise<void> }>();

export function invalidateBitsPlan(engine: object): void {
  plans.delete(engineKey(engine));
}

async function readBitsDims(engine: Pick<BrainEngine, 'executeRaw'>): Promise<number | undefined> {
  const [row] = await engine.executeRaw<BitsPlanRow>(BITS_PLAN_SQL);
  if (!row || !bitsIndexSettingOn(row.setting) || !supportsHnswIterativeScan(row.extversion ?? undefined)) return undefined;
  return Number(row.dims);
}

/**
 * The dimensions of the sign-bit index this search may walk. Read once a minute per engine, outside any transaction; a
 * search inside a page transaction goes by the last read.
 */
export async function resolveBitsDims(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'> & object,
  embeddingDims: number,
  opts: Pick<SearchOpts, 'embeddingColumn'> | undefined,
  inTransaction: boolean,
): Promise<number | undefined> {
  if (!isPostgresEngineKind(engine.kind) || embeddingDims > PGVECTOR_HNSW_VECTOR_MAX_DIMS) return undefined;
  const column = normalizeEngineColumn(opts?.embeddingColumn);
  if (column.name !== 'embedding' || column.type !== 'vector') return undefined;
  const key = engineKey(engine);
  let plan = plans.get(key);
  if (!plan) plans.set(key, plan = { due: -Infinity });
  if (!inTransaction && performance.now() >= plan.due) {
    const current = plan;
    current.reading ??= readBitsDims(engine).then(dims => { current.dims = dims; }, error => {
      current.dims = undefined; // silent-read-ok: without this index a search walks the one it walked before
      rethrowCapabilityRefusal(error);
    }).finally(() => { current.due = performance.now() + BITS_PLAN_TTL_MS; current.reading = undefined; });
    await current.reading;
  }
  return plan.dims === embeddingDims ? plan.dims : undefined;
}
