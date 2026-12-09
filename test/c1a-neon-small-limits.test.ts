import { expect, test } from 'bun:test';
import { listEmbeddingStores } from '../src/core/rust-engine/store-members/embedding-catalog.ts';
import { markSchemaInitialised } from '../src/core/rust-engine/store-members/common.ts';
import { PRIMARY_EMBEDDING_TABLES } from '../src/core/engine-sql/embedding-catalog.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';

test('embedding catalog stays absent until schema setup on the handle', async () => {
  const brain = { info: async () => ({ created: true }) } as unknown as StoreBrain;
  expect(await listEmbeddingStores(brain)).toEqual([]);
  markSchemaInitialised(brain);
  expect(await listEmbeddingStores(brain)).toEqual([...PRIMARY_EMBEDDING_TABLES]);
});
