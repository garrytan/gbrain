/**
 * The vector catalog reads that `gbrain init`, doctor and the embedding commands make (src/core/engine-sql/embedding-catalog.ts),
 * served from the store's per-vector records (rust/crates/gbrain-store/src/embedding_catalog.rs).
 *
 * The store has no column types. The width of the vector column is the width of the first stored chunk vector, else
 * the config `embedding_dimensions`; with neither the column reads as absent, as on a PGLite brain with no schema yet, and
 * `readEmbeddingIdentity` resolves null. The model is the first chunk vector's model, else the config `embedding_model`.
 * `embedding_image` and `embedding_multimodal` read as `vector(1024)`, as they are declared on every Postgres and PGLite brain.
 * The store keeps every table of PRIMARY_EMBEDDING_TABLES but `query_cache`, which never holds a vector, so
 * `listEmbeddingStores` answers the whole list for existing brains or after initSchema and `hasStoredVectors('query_cache')` is false.
 *
 * Export only BrainEngine members from this file (index.ts spreads the whole module into STORE_MEMBERS).
 */
import type { BrainEngine } from '../../engine.ts';
import { PRIMARY_EMBEDDING_TABLES } from '../../engine-sql/embedding-catalog.ts';
import { refuseMember, schemaInitialised, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readChunkVectorColumn: Member<'readChunkVectorColumn'> = (brain, column) =>
  storeCall({ member: 'readChunkVectorColumn' }, () => brain.readChunkVectorColumn({ name: column }));

export const readEmbeddingColumnTypmod: Member<'readEmbeddingColumnTypmod'> = (brain, table) =>
  storeCall({ member: 'readEmbeddingColumnTypmod' }, () => brain.readEmbeddingColumnTypmod(table));

export const readEmbeddingSignatureCensus: Member<'readEmbeddingSignatureCensus'> = (brain) =>
  storeCall({ member: 'readEmbeddingSignatureCensus' }, () => brain.readEmbeddingSignatureCensus());

export const countUnembeddedLiveFacts: Member<'countUnembeddedLiveFacts'> = (brain, excludedSources) =>
  storeCall({ member: 'countUnembeddedLiveFacts' }, () => brain.countUnembeddedLiveFacts([...excludedSources]));

export const countSynopsisTierPages: Member<'countSynopsisTierPages'> = (brain) =>
  storeCall({ member: 'countSynopsisTierPages' }, () => brain.countSynopsisTierPages());

export const countEmbedSkipNullChunks: Member<'countEmbedSkipNullChunks'> = (brain) =>
  storeCall({ member: 'countEmbedSkipNullChunks' }, () => brain.countEmbedSkipNullChunks());

export const readFalseStampedChunkCounts: Member<'readFalseStampedChunkCounts'> = (brain, column, signature, model) => {
  if (column !== 'embedding') refuseMember('readFalseStampedChunkCounts', `column ${column}; the store keeps embedding only`);
  return storeCall({ member: 'readFalseStampedChunkCounts' }, () => brain.readFalseStampedChunkCounts(signature, model));
};

/** No chunk holds an image vector: the store refuses one (the chunk writes take only the text `embedding`). */
export const hasChunkImageVectors: Member<'hasChunkImageVectors'> = async () => false;

export const readEmbeddingIdentity: Member<'readEmbeddingIdentity'> = (brain) =>
  storeCall({ member: 'readEmbeddingIdentity' }, () => brain.readEmbeddingIdentity());

export const listEmbeddingStores: Member<'listEmbeddingStores'> = async (brain) => {
  const info = await storeCall({ member: 'listEmbeddingStores' }, () => brain.info()) as { created?: unknown };
  return info.created === true && !schemaInitialised(brain) ? [] : [...PRIMARY_EMBEDDING_TABLES];
};

export const hasStoredVectors: Member<'hasStoredVectors'> = (brain, store) =>
  storeCall({ member: 'hasStoredVectors' }, () => brain.hasStoredVectors({ name: store }));
