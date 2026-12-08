/**
 * The vector catalog reads (src/core/engine-sql/embedding-catalog.ts), the stale-fact count and the stale-fact backfill
 * (src/core/engine-sql/facts-doctor.ts `countStaleFactEmbeddings`, `readStaleFactEmbeddingCensus`,
 * `listStaleFactEmbeddingBatch`, `installFactEmbeddings`), served from the store's per-vector records
 * (rust/crates/gbrain-store/src/embedding_catalog.rs, facts/doctor.rs and facts/embed_backfill.rs).
 * The backfill's version token is the MD5 of the stored fact record, not `xmin`; the store keeps the facts vector as
 * `halfvec` only, so the install refuses any other column type.
 *
 * The store has no column types. The width of the vector column is the width of the first stored chunk vector, else
 * the config `embedding_dimensions`; with neither the column reads as absent, as on a PGLite brain with no schema yet, and
 * `readEmbeddingIdentity` resolves null. The model is the first chunk vector's model, else the config `embedding_model`.
 * The store keeps every table of PRIMARY_EMBEDDING_TABLES but `query_cache`, which never holds a vector.
 * countChunkVectorCoverage counts each source's chunks with getStats, as Postgres counts them (every generation,
 * soft-deleted pages too), and none as covered: the store refuses a chunk image vector, so it holds none.
 * readChunkColumnTypes answers from readChunkVectorColumn: a vector column the store has reads as `vector(<width>)` (the
 * store keeps no `halfvec`), and a name that is not a vector column has no row, as a missing column has none on Postgres.
 * countChunkColumnCoverage counts every chunk with getStats (the store's vectors are all in `embedding`); a fixed column
 * covers none, and any other column is missing: the read fails with Postgres's message, as it does there.
 *
 * Export only BrainEngine members from this file (index.ts spreads the whole module into STORE_MEMBERS).
 */
import type { BrainEngine } from '../../engine.ts';
import { PRIMARY_EMBEDDING_TABLES } from '../../engine-sql/embedding-catalog.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readChunkVectorColumn: Member<'readChunkVectorColumn'> = (brain, column) =>
  storeCall({ member: 'readChunkVectorColumn' }, () => brain.readChunkVectorColumn({ name: column }));

export const readEmbeddingIdentity: Member<'readEmbeddingIdentity'> = (brain) =>
  storeCall({ member: 'readEmbeddingIdentity' }, () => brain.readEmbeddingIdentity());

export const listEmbeddingStores: Member<'listEmbeddingStores'> = async () => [...PRIMARY_EMBEDDING_TABLES];

export const hasStoredVectors: Member<'hasStoredVectors'> = (brain, store) =>
  storeCall({ member: 'hasStoredVectors' }, () => brain.hasStoredVectors({ name: store }));

/** The store keeps no query cache (no search result is cached on a Rust brain), so the schema-pack invalidation deletes nothing. */
export const invalidateQueryCacheRows: Member<'invalidateQueryCacheRows'> = async () => 0;
