/**
 * Repro (opt-in: GBRAIN_TEST_REPRO_RESET_DEADLOCK=1 and a Postgres DATABASE_URL) for the timeline-add parity flake:
 * the harness row reset (resetPostgres) fails with 40P01 when a page-locking transaction starts after its
 * waitForOpenTransactions check. The background side here is the same call the leaked persistence consumer's
 * projection pass makes first: engine.transaction(tx => tx.lockPageKeys([key])) (projections.ts rebuild).
 *
 * Timing seam: GBRAIN_TEST_REPRO_DELETE_PAUSE_MS holds the reset just after its `DELETE FROM pages`, so the order is
 * fixed: reset deletes pages -> lockPageKeys takes sources FOR SHARE, the guard, and waits on the deleted page row ->
 * reset resumes, reaches page_write_guards/sources and waits on the lockPageKeys transaction. The lockPageKeys side's
 * deadlock check (1 s) fires while the reset still sleeps, finds no cycle, and never re-runs, so the reset's own check
 * finds the cycle and Postgres aborts the reset: the flake's error. The assertion states the wanted behaviour (the
 * reset survives concurrent page work), so this test fails while the bug is present.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from '#postgres';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { resetPostgres } from '../engine-parity/harness.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';

const ON = process.env.GBRAIN_TEST_REPRO_RESET_DEADLOCK === '1' && !!process.env.DATABASE_URL;
const SLUG = 'people/alice-example';
let iso: { engine: PostgresEngine; databaseUrl: string; close: () => Promise<void> } | undefined;

beforeAll(async () => { if (ON) iso = await isolatedPersistencePostgres(process.env.DATABASE_URL!); });
afterAll(async () => { await iso?.close(); });

async function oneRound(pauseMs: number): Promise<{ reset: string; background: string }> {
  const engine = iso!.engine;
  await engine.putPage(SLUG, { type: 'person' as never, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '', frontmatter: {} });
  const side = postgres(iso!.databaseUrl, { max: 1, prepare: false, onnotice: () => undefined });
  const previous = process.env.GBRAIN_TEST_REPRO_DELETE_PAUSE_MS;
  process.env.GBRAIN_TEST_REPRO_DELETE_PAUSE_MS = String(pauseMs);
  try {
    const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; message?: string }) => `${e?.code ?? 'error'}: ${e?.message ?? e}`);
    const reset = outcome(resetPostgres(engine));
    // Wait (bounded) until the reset sits in its pause, i.e. it has deleted pages inside its open transaction.
    const until = Date.now() + 10_000;
    for (;;) {
      const rows = await side.unsafe(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep' AND query LIKE 'DO $truncate$%'`);
      if (rows.length > 0) break;
      if (Date.now() > until) throw new Error('reset never reached its pause');
      await new Promise(r => setTimeout(r, 10));
    }
    const background = outcome(engine.transaction(async tx => { await tx.lockPageKeys([{ sourceId: 'default', slug: SLUG }]); }));
    return { reset: await reset, background: await background };
  } finally {
    if (previous === undefined) delete process.env.GBRAIN_TEST_REPRO_DELETE_PAUSE_MS; else process.env.GBRAIN_TEST_REPRO_DELETE_PAUSE_MS = previous;
    await side.end({ timeout: 1 });
  }
}

test.skipIf(!ON)('the parity row reset survives a page-locking transaction that starts after its open-transaction check', async () => {
  const result = await oneRound(Number(process.env.GBRAIN_TEST_REPRO_PAUSE_MS ?? '2000'));
  console.log(`[reset-deadlock-repro] ${JSON.stringify(result)}`);
  expect(result.reset).toBe('ok');
}, 60_000);
