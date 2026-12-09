import { expect, test } from 'bun:test';
import { resolveFrozenHits } from '../src/core/rust-engine/store-members/chunk-queries.ts';

test('resolveFrozenHits derives the safe-chunk fence from excludePrivate', async () => {
  const calls: unknown[] = [];
  const brain = {
    ownerOnlyMarkState() {
      return { closed: false, rowSecurity: false, held: false };
    },
    resolveFrozenHits(input: unknown) {
      calls.push(input);
      return [];
    },
  };

  await resolveFrozenHits(brain as never, [{ source_id: 'default', slug: 'notes/frozen', chunk_id: 1, ord: 0 }], { excludePrivate: true });

  expect(calls).toMatchObject([{ scope: { requireSafeChunks: true } }]);
});
