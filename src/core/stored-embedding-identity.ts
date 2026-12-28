import type { BrainEngine } from './engine.ts';

export async function readPrimaryEmbeddingStores(
  engine: Pick<BrainEngine, 'listEmbeddingStores'>,
): ReturnType<BrainEngine['listEmbeddingStores']> {
  return engine.listEmbeddingStores();
}

export async function readStoredEmbeddingIdentity(
  engine: Pick<BrainEngine, 'readEmbeddingIdentity'>,
): ReturnType<BrainEngine['readEmbeddingIdentity']> {
  return engine.readEmbeddingIdentity();
}
