/**
 * Mention coverage keeps a page that was written between the pass's count and its status write, on Postgres.
 * test/mentions-coverage-count-gap.test.ts runs the same cases on PGLite; test/helpers/mention-count-gap.ts holds them.
 *
 * Protects: see the PGLite file. Here the long-transaction cases are real: a second connection opens a transaction,
 * writes the page (its `updated_at` is then set back, as if the transaction had begun that long before), and commits
 * only after the count statement has returned, so the count's snapshot never saw the page.
 *
 * The times are fixed by SQL and a hook between the count and the write, so no case depends on how fast writes run.
 * Gated by DATABASE_URL (skips without it).
 */
import { afterAll, beforeAll, beforeEach, describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { setCliOptions } from '../../src/core/cli-options.ts';
import { defineCountGapCases, type LateWriterFactory } from '../helpers/mention-count-gap.ts';
import { page, resetMentionBrain } from '../helpers/mention-brain.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const describePg = hasDatabase() ? describe : describe.skip;

let engine: BrainEngine;

/** A write transaction on its own connection: open and uncommitted until the count has returned. */
const openTransactionWriter: LateWriterFactory = e => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let done: Promise<void> = Promise.resolve();
  let backdate = 0;
  return {
    open: async () => {
      let written: () => void = () => {};
      const ready = new Promise<void>(resolve => { written = resolve; });
      done = e.transaction(async tx => {
        await page(tx, 'notes/late', 'note', 'Late note', 'Acme Example came by.');
        written();
        await gate;
        await tx.executeRaw("UPDATE pages SET updated_at = now() - ($1::int * interval '1 second') WHERE slug = 'notes/late'", [backdate]);
      });
      await ready;
    },
    commitAfterCount: async seconds => { backdate = seconds; release(); await done; },
  };
};

describePg('mention count gap (Postgres)', () => {
  beforeAll(async () => {
    setCliOptions({ quiet: true, progressJson: false, progressInterval: 1000, explain: false, timeoutMs: null, brain: null });
    engine = await setupDB();
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
  }, 120_000);
  // setupDB keeps mention_index_status, so clear this suite's rows before the next suite counts coverage.
  afterAll(async () => { await resetMentionBrain(engine); await teardownDB(); });
  beforeEach(async () => { await resetMentionBrain(engine); });

  defineCountGapCases(() => engine, openTransactionWriter);
});
