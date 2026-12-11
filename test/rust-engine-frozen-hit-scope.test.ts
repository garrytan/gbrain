import { expect, test } from 'bun:test';
import { resolveFrozenHits } from '../src/core/rust-engine/store-members/chunk-queries.ts';

test('resolveFrozenHits derives the safe-chunk fence from excludePrivate', async () => {
  const calls: unknown[] = [];
  const brain = {
    ownerOnlyMarkState() {
      return { closed: false, rowSecurity: false, held: false };
    },
    // A native store's seed id reads null (no seed wrote to it), so the seeded-copy gate in
    // private-provenance.ts serves this double instead of refusing it as a copy.
    storedSeedId() {
      return Promise.resolve(null);
    },
    resolveFrozenHits(input: unknown) {
      calls.push(input);
      return [];
    },
  };

  await resolveFrozenHits(brain as never, [{ source_id: 'default', slug: 'notes/frozen', chunk_id: 1, ord: 0 }], { excludePrivate: true });

  expect(calls).toMatchObject([{ scope: { requireSafeChunks: true } }]);
});
