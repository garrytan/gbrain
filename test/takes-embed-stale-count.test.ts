import { describe, expect, test } from 'bun:test';
import { embedStaleTakes } from '../src/core/embed-takes.ts';
import type { BrainEngine } from '../src/core/engine.ts';

describe('#12758: embedStaleTakes reports total_stale from countStaleTakes()', () => {
  test('reports full countStaleTakes() even when listStaleTakes() returns a capped batch', async () => {
    const stubEngine = {
      countStaleTakes: async () => 100_005,
      listStaleTakes: async () => [
        { id: 1, page_id: 1, slug: 'people/alice-example', source_id: 'default', take: 'Take 1', embed_skip: false },
        { id: 2, page_id: 1, slug: 'people/alice-example', source_id: 'default', take: 'Take 2', embed_skip: false },
      ],
    } as unknown as BrainEngine;

    const dry = await embedStaleTakes(stubEngine, { dryRun: true });
    expect(dry.total_stale).toBe(100_005);
    expect(dry.would_embed).toBe(2);
  });
});
