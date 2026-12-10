/**
 * The stale-fact embedding members' master statements (PR #11356, commit 17838ef5cb): the census, the
 * batch read and the guarded vector install of `gbrain embed --stale --facts`. They sit beside the
 * master fragments they compose (embedding-identity.ts, withdrawal-join-sql.ts) and outside
 * src/core/engine-sql/, exactly where master composed them in src/core/embed-facts.ts: the composed
 * positional text and bind vectors are parity inputs, pinned byte-for-byte by
 * test/part7-facts-master-sql-pin.test.ts.
 */
import type { SqlExecutor } from '../engine-sql/executor.ts';
import type { EmbeddingBatchQuery, FactEmbeddingInstall } from '../engine-members/part7-facts.ts';
import { AUDIT_ROW_SOURCES } from './audit-sources.ts';
import { eligibleFactEmbedding, eligibleFactEmbeddingBase, notWithdrawnEmbeddingFactSql, staleFactEmbedding } from './embedding-identity.ts';
import { factFingerprintsLateralSql } from './withdrawal-join-sql.ts';

// Master's PR #11356 statements (#11350: one anti-join per fingerprint behind an OFFSET 0 lateral,
// so Postgres cannot recompute gbrain_fact_fingerprint* per (fact, withdrawal) pair). Composed from
// master's own fragments (src/core/facts/embedding-identity.ts, withdrawal-join-sql.ts) exactly as
// master's embed-facts.ts composed them; the pin test holds the composed text.
const eligibleCandidate = `f.source_id = $1 AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}`;
const eligibleScan = `${eligibleCandidate} AND ${notWithdrawnEmbeddingFactSql('fp', { sourceIdExpr: '$1' })}`;
const notWithdrawnBatch = notWithdrawnEmbeddingFactSql('fp', { sourceIdExpr: '$1', keyMatch: 'equal' });
const eligibleInstall = `f.source_id = $1 AND ${eligibleFactEmbedding} AND ${staleFactEmbedding}`;
const STALE_FACT_EMBEDDING_CENSUS_SQL = `SELECT count(*)::text AS count, COALESCE(max(f.id),0)::text AS last_id FROM facts f ${factFingerprintsLateralSql('f', 'fp')} WHERE ${eligibleScan}`;
const STALE_FACT_EMBEDDING_BATCH_SQL = `WITH candidate AS MATERIALIZED (
         SELECT f.id, f.source_id, f.fact, f.entity_slug, f.source_markdown_slug, f.visibility, f.xmin::text AS version
           FROM facts f
          WHERE ${eligibleCandidate} AND f.id > $5::bigint AND f.id <= $6::bigint
          ORDER BY f.id LIMIT $7
       )
       SELECT f.id::text, f.fact, f.version, (${notWithdrawnBatch}) AS not_withdrawn
         FROM candidate f ${factFingerprintsLateralSql('f', 'fp')}
        ORDER BY f.id`;
const INSTALL_FACT_EMBEDDINGS_SQL: Record<FactEmbeddingInstall['columnType'], string> = {
  halfvec: `UPDATE facts f SET embedding=$7::halfvec, embedded_at=now(),
             embedding_model=$3,embedded_text_hash=md5(f.fact)
             WHERE ${eligibleInstall} AND f.id=$5::bigint AND f.xmin::text=$6 RETURNING f.id::text`,
  vector: `UPDATE facts f SET embedding=$7::vector, embedded_at=now(),
             embedding_model=$3,embedded_text_hash=md5(f.fact)
             WHERE ${eligibleInstall} AND f.id=$5::bigint AND f.xmin::text=$6 RETURNING f.id::text`,
};
export async function readStaleFactEmbeddingCensus(exec: SqlExecutor, q: EmbeddingBatchQuery): Promise<{ count: number; lastId: string }> {
  const [row] = await exec.executeRaw<{ count: string; last_id: string }>(STALE_FACT_EMBEDDING_CENSUS_SQL, [q.sourceId, [...AUDIT_ROW_SOURCES], q.model, q.dims]);
  return { count: Number(row?.count ?? 0), lastId: row?.last_id ?? '0' };
}
export async function listStaleFactEmbeddingBatch(exec: SqlExecutor, q: EmbeddingBatchQuery): Promise<Array<{ id: string; fact: string; version: string; not_withdrawn: boolean }>> {
  return exec.executeRaw(STALE_FACT_EMBEDDING_BATCH_SQL, [q.sourceId, [...AUDIT_ROW_SOURCES], q.model, q.dims, q.afterId, q.lastId, q.limit]);
}
const INSTALL_SOURCE_SQL = 'SELECT incarnation::text AS incarnation, archived FROM sources WHERE id=$1 FOR SHARE';
const INSTALL_CONFIG_SQL = "SELECT key, value FROM config WHERE key IN ('embedding_model','embedding_dimensions','embedding_disabled') ORDER BY key FOR SHARE";
/**
 * The master install statement per row, in one transaction (a savepoint inside the caller's) that first re-checks what
 * the Rust member checks inside its write: the configuration still records `expect`, embeddings are not turned off,
 * and the source keeps its incarnation. A direct caller without the CLI's outer checks then cannot stamp a stale model,
 * and a row the store refuses rolls back the rows before it.
 */
export async function installFactEmbeddings(exec: SqlExecutor, q: FactEmbeddingInstall): Promise<{ installed: number }> {
  return exec.transaction(async tx => {
    const config = new Map((await tx.executeRaw<{ key: string; value: string }>(INSTALL_CONFIG_SQL)).map(row => [row.key, row.value]));
    const disabled = config.get('embedding_disabled');
    if (q.model !== q.expect.model || Number(q.expect.dims.trim()) !== q.dims || config.get('embedding_model') !== q.expect.model
      || config.get('embedding_dimensions') !== q.expect.dims || (disabled !== undefined && disabled !== 'false')) {
      throw new Error('Embedding model changed during fact backfill; rerun the scoped preview');
    }
    const [source] = await tx.executeRaw<{ incarnation: string | null; archived: boolean }>(INSTALL_SOURCE_SQL, [q.sourceId]);
    if (!source || source.archived || source.incarnation !== q.incarnation) {
      throw new Error('Source identity changed during fact backfill; rerun the scoped preview');
    }
    let installed = 0;
    for (const row of q.rows) {
      const rows = await tx.executeRaw(INSTALL_FACT_EMBEDDINGS_SQL[q.columnType], [q.sourceId, [...AUDIT_ROW_SOURCES], q.model, q.dims, row.id, row.version, row.embedding]);
      installed += rows.length;
    }
    return { installed };
  });
}
