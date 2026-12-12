/**
 * BrainEngine parity — `backfillSearchVectors` made from an outer transaction while a nested transaction is open keeps its
 * order with that nested transaction (round 23, mu-153 / mu-164).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a backfill pass an outer transaction makes while a nested transaction is open runs after that nested
 *    transaction ends. It saves its checkpoint (`backfill.<name>.last_id`), a write of the outer transaction, so the
 *    checkpoint is kept when the nested transaction rolls back.
 *  - Regression: the Rust engine listed the backfill as a read member, so it ran at once inside the open nested
 *    transaction's savepoint and the checkpoint it saved was lost when that rolled back.
 *  - Why existing coverage misses it: search-vector-backfill.test.ts runs the pass on the engine itself, never inside a
 *    transaction with a nested one open.
 *  - Seam: typed members only (no executeRaw: D18).
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const pause = (ms = 40) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('backfillSearchVectors inside a transaction with a nested transaction open', () => {
  parityTest('the checkpoint saved from the outer flow is kept when the nested transaction rolls back', {
    methods: ['transaction', 'putPage', 'backfillSearchVectors', 'getConfig'],
  }, async (engine) => {
    await engine.putPage('notes/backfill-order', { type: 'note', title: 'Backfill order', compiled_truth: 'Backfill order body', timeline: '' });
    let rows = -1;
    await engine.transaction(async (tx) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const nested = tx.transaction(async () => { await gate; throw new Error('drop the nested transaction'); }).catch(() => undefined);
      await pause();
      const pass = tx.backfillSearchVectors('pages', { lang: 'english', checkpoint: 'audit', range: 10 });
      await pause();
      release();
      await nested;
      rows = await pass;
    });
    expect(rows).toBeGreaterThan(0);
    return { checkpoint: await engine.getConfig('backfill.audit.last_id') };
  });
});
