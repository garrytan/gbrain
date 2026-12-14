/**
 * Group c2's two reads. `readReindexSpendInputs` is the statement `estimateReindexSpend` (reindex-consent.ts) ran through
 * `executeRaw`; `listFactRowsByIds` has no SQL caller on master, so its statement is the one the Rust store answers
 * (rust/crates/gbrain-store/src/facts/remember_reads.rs): the whole rows of these ids within these sources, in id order.
 */
import type { RawQuery } from './executor.ts';
import type { FactRowSqlShape } from './facts.ts';

export const PART7B_74_C2_SQL = {
  reindexSpend: `SELECT COUNT(*)::bigint AS n, COALESCE(SUM(LENGTH(compiled_truth) + LENGTH(timeline)), 0)::bigint AS chars
         FROM pages
        WHERE page_kind = 'markdown' AND (chunker_version < $1 OR contextual_retrieval_mode IS NULL)
          AND deleted_at IS NULL AND ($2::text IS NULL OR type = $2)`,
  factRowsByIds: 'SELECT * FROM facts WHERE source_id = ANY($1::text[]) AND id = ANY($2::bigint[]) ORDER BY id',
} as const;

/** The markdown pages a reindex would re-chunk, and the characters of their bodies (a NULL body adds none). */
export interface ReindexSpendInputs { pages: number; chars: number }

/** The live markdown pages whose chunker version is below `chunkerVersion` or whose contextual-retrieval mode was never decided, of type `type` when one is named. */
export async function readReindexSpendInputs(raw: RawQuery, chunkerVersion: number, type: string | null): Promise<ReindexSpendInputs> {
  const rows = await raw.executeRaw<{ n: string | number; chars: string | number | null }>(PART7B_74_C2_SQL.reindexSpend, [chunkerVersion, type]);
  return { pages: Number(rows[0]?.n ?? 0), chars: Number(rows[0]?.chars ?? 0) };
}

/** The whole fact rows of these ids within these sources, by id. */
export async function listFactRowsByIds(raw: RawQuery, sourceIds: readonly string[], ids: readonly number[]): Promise<FactRowSqlShape[]> {
  return raw.executeRaw<FactRowSqlShape>(PART7B_74_C2_SQL.factRowsByIds, [[...sourceIds], [...ids]]);
}
