/**
 * Postgres twin of test/tx-sibling-savepoint-rollback.test.ts: a write sent beside an open nested transaction (a
 * savepoint on the transaction's one connection) was undone when that nested transaction rolled back; it pins the fix
 * (page-state/transactions.ts nestingGate). Needs DATABASE_URL; skips without it.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { deleteAfterSiblingFinishedIsKept, nestedDeleteSurvivesGrandchildRollback, outerHandleInsideNestedRunsInIt, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback } from '../helpers/tx-sibling-savepoint.ts';

const d = hasDatabase() ? describe : describe.skip;
let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
type Query = Promise<unknown> & { state: unknown; execute(): Query };
let close: () => Promise<void>;
d('a delete beside a nested transaction that rolls back (Postgres)', () => {
  beforeAll(async () => { template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { await close(); });
  test('an acknowledged config delete stays deleted', async () => { await outerConfigDeleteSurvivesSiblingRollback(engine); }, 60_000);
  test('an acknowledged page delete stays deleted', async () => { await outerPageDeleteSurvivesSiblingRollback(engine); }, 60_000);
  test('control: a delete after the nested transaction finished is kept', async () => { await deleteAfterSiblingFinishedIsKept(engine); }, 60_000);
  test('a statement through the outer handle inside the nested transaction runs in it, with no wait', async () => { await outerHandleInsideNestedRunsInIt(engine); }, 60_000);
  test('one level down: a nested delete beside a rolling-back grandchild stays deleted', async () => { await nestedDeleteSurvivesGrandchildRollback(engine); }, 60_000);
  test('with no nested transaction open, statements are sent at once and pipeline on the connection', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: (s: TemplateStringsArray) => Query }).sql;
      const slow = sql`SELECT pg_sleep(0.3)`.execute();
      const fast = sql`SELECT 1 AS one`.execute();
      await new Promise((r) => setTimeout(r, 100));
      expect(fast.state).not.toBeNull(); // written behind the running statement, not held back
      await Promise.all([slow, fast]);
    });
  }, 60_000);
  test('a statement from another async context is not sent while a nested transaction is open', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: (s: TemplateStringsArray) => Query }).sql;
      let finish!: () => void;
      const nested = tx.transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
      await new Promise((r) => setTimeout(r, 50));
      const outer = sql`SELECT 1 AS one`.execute();
      await new Promise((r) => setTimeout(r, 50));
      expect(outer.state).toBeNull(); // held until the nested transaction ends
      finish();
      await nested;
      expect(await outer).toEqual([{ one: 1 }]);
    });
  }, 60_000);
});
