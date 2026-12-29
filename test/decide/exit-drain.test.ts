/**
 * A short CLI run keeps its Decide receipts and spend: teardown also waits for receipts still being built and for rows
 * that arrive while it writes. Both engines (PGLite in-memory; Postgres when DATABASE_URL is set). No provider calls.
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { drainAllBackgroundWorkForCliExit } from '../../src/core/background-work.ts';
import { writeReceipts } from '../../src/core/ai/decide/receipts.ts';
import { __resetDecideStoreForTests, recordSpend, type SpendRow } from '../../src/core/ai/decide/store.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engines.push(lite);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
afterEach(__resetDecideStoreForTests);
afterAll(async () => {
  for (const engine of engines) await engine.disconnect();
  await closePostgres?.();
});

const charge = (engine: BrainEngine, request_id: string) => recordSpend(engine, {
  request_id, slot: 'evidence', provider: 'fixture', lane: 'hot', remote: true, input_tokens: 2, cost_usd: 0.1, outcome: 'ok' });
const count = async (engine: BrainEngine, table: string, column: string, value: string) =>
  (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [value]))[0]?.n;

test('a receipt written just before the command ends is saved', async () => {
  for (const engine of engines) {
    const callSite = `exit-${randomUUID()}`;
    void writeReceipts(engine, { slot: 'evidence', mode: 'on', callSite, lane: 'hot', provider: 'fixture', remote: true, state: {}, outcomes: {},
      fallbackOutcome: 'kept', questions: [{ id: '0', kind: 'noul', instructions: 'q', inputs: {} }] });
    await drainAllBackgroundWorkForCliExit();
    expect(await count(engine, 'decision_receipts', 'call_site', callSite)).toBe(1);
  }
});

test('spend recorded while the last rows are written is saved, each row once', async () => {
  for (const engine of engines) {
    const [first, second] = [randomUUID(), randomUUID()], write = engine.insertDecideSpend;
    engine.insertDecideSpend = async (rows: SpendRow[]) => {
      if (rows[0]?.request_id === first) charge(engine, second);
      await write.call(engine, rows);
    };
    try {
      charge(engine, first);
      await drainAllBackgroundWorkForCliExit();
    } finally { engine.insertDecideSpend = write; }
    expect(await count(engine, 'decide_spend', 'request_id', first)).toBe(1);
    expect(await count(engine, 'decide_spend', 'request_id', second)).toBe(1);
  }
});
