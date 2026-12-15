import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { prepareEmbeddingProjections } from '../src/core/embedding-readiness.ts';
import { mockEmbedProjectionEngine } from './helpers/embed-projection-mock.ts';
import { countEmbedPendingProjections, type EmbedPendingScope } from '../src/core/engine-sql/embedding-readiness-reads.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';

/** A bare engine over `executeRaw` alone; the typed pending count runs its engine-sql text over that same function. */
function rawOnlyEngine(executeRaw: (sql: string, params?: unknown[]) => Promise<unknown[]>): BrainEngine {
  return { executeRaw, countEmbedPendingProjections: (scope: EmbedPendingScope) => countEmbedPendingProjections(executeRaw as EngineRawRead, scope) } as unknown as BrainEngine;
}

test('projection fixture count models its sealed snapshots', async () => {
  const engine = mockEmbedProjectionEngine();
  const snapshot = await engine.readPageSnapshot('synthetic-fixture');
  expect(snapshot?.page.text_projection_revision).toBe(snapshot?.page.knowledge_revision);
  expect(await prepareEmbeddingProjections(engine)).toEqual({ rebuilt: 0, blocked: 0 });
});

test.each([undefined, null, NaN, -1, 'unknown'])('projection readiness rejects an unknown or invalid count: %s', async n => {
  const engine = rawOnlyEngine(async (sql: string) => sql.startsWith('SELECT count(') ? [{ n }] : []);
  await expect(prepareEmbeddingProjections(engine)).rejects.toThrow('Cannot determine pending embedding projections');
});

test('projection readiness rejects missing count rows', async () => {
  const engine = rawOnlyEngine(async () => []);
  await expect(prepareEmbeddingProjections(engine)).rejects.toThrow('Cannot determine pending embedding projections');
});

test('projection readiness propagates count failures', async () => {
  const engine = rawOnlyEngine(async (sql: string) => {
    if (sql.startsWith('SELECT count(')) throw new Error('synthetic count failure');
    return [];
  });
  await expect(prepareEmbeddingProjections(engine)).rejects.toThrow('synthetic count failure');
});

test('projection recovery stops after a batch makes no progress', async () => {
  let batches = 0;
  const engine = mockEmbedProjectionEngine({
    readPageSnapshot: async () => null,
    executeRaw: async (sql: string) => {
      if (sql.startsWith('SELECT count(')) return [{ n: 1 }];
      if (sql.startsWith('SELECT p.slug,p.source_id')) {
        batches++;
        return [{ slug: 'synthetic-unavailable', source_id: 'default' }];
      }
      return [];
    },
  });
  expect(await prepareEmbeddingProjections(engine, { repair: true })).toEqual({ rebuilt: 0, blocked: 1 });
  expect(batches).toBe(1);
});

// #6223 (fix wave 12): recovery walks a keyset cursor, so several full batches
// of pages no projection can be built for are each visited once and it stops.
test('projection recovery advances past full unavailable batches and terminates', async () => {
  const cursors: unknown[] = [];
  const engine = mockEmbedProjectionEngine({
    readPageSnapshot: async () => null,
    executeRaw: async (sql: string, params?: unknown[]) => {
      if (sql.startsWith('SELECT count(')) return [{ n: 5 }];
      if (sql.startsWith('SELECT p.slug,p.source_id')) {
        const after = Number(params![params!.length - 2]);
        cursors.push(after);
        return [1, 2, 3, 4, 5].filter(id => id > after).slice(0, 2).map(id => ({ id, slug: `synthetic-unavailable-${id}`, source_id: 'default' }));
      }
      return [];
    },
  });
  expect(await prepareEmbeddingProjections(engine, { repair: true, limit: 2 })).toEqual({ rebuilt: 0, blocked: 5 });
  expect(cursors).toEqual([0, 2, 4]);
});
