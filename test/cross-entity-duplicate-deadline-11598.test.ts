/**
 * #11598: the advisory cross-entity duplicate lookup must not hold the reply to
 * an already-committed remember until the session statement_timeout.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { findCrossEntityDuplicates } from '../src/core/facts/cross-entity-duplicate.ts';

describe('findCrossEntityDuplicates deadline (#11598)', () => {
  test('returns no matches promptly when the database statement hangs', async () => {
    const engine = {
      getConfig: async () => null,
      executeRaw: () => new Promise(() => {}),
    } as unknown as BrainEngine;
    const started = Date.now();
    const outcome = await Promise.race([
      findCrossEntityDuplicates(engine, {
        sourceId: 'default', savedId: 1, fact: 'Prefers email', entitySlug: 'people/a',
        visibility: 'world', remote: false, deadlineMs: 100,
      }),
      new Promise<string>(resolve => setTimeout(() => resolve('hung'), 3000)),
    ]);
    expect(outcome).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2500);
  });
});
