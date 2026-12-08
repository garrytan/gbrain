/**
 * Mention coverage keeps a page that was written between the pass's count and its status write, on Postgres.
 * test/mentions-coverage-count-gap.test.ts runs the same cases on PGLite; test/helpers/mention-count-gap.ts holds them.
 *
 * Protects: see the PGLite file. Here the long-transaction cases are real: a second connection opens a transaction,
 * writes the page (its `updated_at` is then set back from the count statement's time, as if the transaction had begun
 * that long before the count), and commits only after the count statement has returned, so the count's snapshot never
 * saw the page. The writer always ends: a pass that fails before its count still releases and joins it.
 *
 * The times are fixed by SQL and a hook between the count and the write, so no case depends on how fast writes run.
 * Gated by DATABASE_URL (skips without it).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { setCliOptions } from '../../src/core/cli-options.ts';
import { BACKDATE_LATE_NOTE, defineCountGapCases, type LateWriterFactory } from '../helpers/mention-count-gap.ts';
import { MENTION_COUNT_MARGIN_SECONDS } from '../../src/core/mentions/pass.ts';
import { readMentionCoverage } from '../../src/core/mentions/coverage.ts';
import { page, resetMentionBrain, sweep } from '../helpers/mention-brain.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const describePg = hasDatabase() ? describe : describe.skip;

let engine: BrainEngine;

/** A write transaction on its own connection: open and uncommitted until the count has returned. */
const openTransactionWriter: LateWriterFactory = e => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let done: Promise<void> = Promise.resolve();
  let backdate: { seconds: number; countedAt: string } | null = null;
  return {
    open: async () => {
      let written: () => void = () => {};
      const ready = new Promise<void>(resolve => { written = resolve; });
      done = e.transaction(async tx => {
        await page(tx, 'notes/late', 'note', 'Late note', 'Acme Example came by.');
        written();
        await gate;
        if (backdate) await tx.executeRaw(BACKDATE_LATE_NOTE, [backdate.countedAt, backdate.seconds]);
      });
      // A failed insert rejects `done` before `ready` resolves: report it instead of waiting forever.
      await Promise.race([ready, done]);
    },
    commitAfterCount: async (seconds, countedAt) => { backdate = { seconds, countedAt }; release(); await done; },
    settle: async () => { release(); await done; },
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

  // A role or database can default every transaction to REPEATABLE READ, so the count cannot assume READ COMMITTED.
  // Here the recount runs more than one margin after its transaction's snapshot, and a page committed in between
  // (after the snapshot, so the count cannot see it) must still be added by coverage. Real clock: about 6 seconds.
  test('a recount under REPEATABLE READ, long after its snapshot, still counts a page committed after the snapshot', async () => {
    await page(engine, 'companies/acme', 'company', 'Acme Example', 'A company.');
    await page(engine, 'notes/n1', 'note', 'n1', 'Met Acme Example today.');
    await sweep(engine);
    // The row was counted by another release, so the next coverage read recounts and saves.
    await engine.executeRaw("UPDATE mention_index_status SET policy_fingerprint = split_part(policy_fingerprint, ';', 1) || ';v0.0' WHERE source_id = 'default'");
    await engine.transaction(async tx => {
      await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await tx.executeRaw('SELECT count(*) FROM pages'); // takes the snapshot
      await page(engine, 'notes/late', 'note', 'Late note', 'Acme Example came by.'); // another connection, committed
      await tx.executeRaw(`SELECT pg_sleep(${MENTION_COUNT_MARGIN_SECONDS + 1})`);
      await readMentionCoverage(tx, ['default']);
    });
    expect(await readMentionCoverage(engine, ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
  }, 30_000);
});
