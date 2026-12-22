/**
 * Forget repeats withdrawal discovery inside its publication transaction, whose statements end after 5 s, while
 * discovery itself allows 10 s (WITHDRAWAL_LIMITS.scanMs).
 *
 * Protects: a claim without an entity whose source scan takes between those two limits is forgotten, and the
 * publication's own statement limit is back once discovery ends.
 * Fails when: the repeat runs under the publication's 5 s limit (`withdrawal_capacity` after a passing preparation).
 * Existing coverage: withdrawal-bounded-safety calls recordFactWithdrawal without a publication; no test made the
 * repeat slow. Seams: none; the slow scan is a `pg_sleep` sent on the publication's own connection before its scan.
 */
import { expect, spyOn, test } from 'bun:test';
import { operationsByName } from '../../src/core/operations.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { hasDatabase } from './helpers.ts';

test.skipIf(!hasDatabase())('forget commits when the publication repeats a source scan longer than 5 s', () => managedBrain(async ({ engine, ctx }) => {
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts');
  const run = PostgresEngine.prototype.executeRaw;
  const limits: string[] = [];
  let slowed = 0;
  const spy = spyOn(PostgresEngine.prototype, 'executeRaw').mockImplementation(async function (this: PostgresEngine, sql: string, ...rest: unknown[]) {
    const call = (text: string, ...args: unknown[]) => (run as (...a: unknown[]) => Promise<unknown[]>).call(this, text, ...args);
    const publishing = (this as unknown as { _pageTransaction?: boolean })._pageTransaction === true;
    if (publishing && sql.includes('FROM content_chunks c JOIN pages p ON p.id=c.page_id')) { slowed++; await call('SELECT pg_sleep(5.5)'); }
    if (publishing && sql.startsWith('INSERT INTO fact_withdrawals')) {
      limits.push(((await call("SELECT current_setting('statement_timeout') AS value")) as Array<{ value: string }>)[0]!.value);
    }
    return call(sql, ...rest) as never;
  } as never);
  try {
    await operationsByName.forget.handler({ ...ctx, writeWaitMs: 30_000 }, { id: String(fact!.id) });
  } finally { spy.mockRestore(); }
  expect(slowed).toBe(1);
  expect(limits).toEqual(['5s']);
  expect(await engine.executeRaw('SELECT expired_at IS NOT NULL AS forgotten FROM facts WHERE id=$1', [fact!.id])).toEqual([{ forgotten: true }]);
}, { databaseUrl: process.env.DATABASE_URL,
  setup: async ({ engine }) => { await engine.insertFact({ fact: 'The green example lamp hums at noon.', source: 'test', visibility: 'world' }, { source_id: 'default' }); } }), 90_000);
