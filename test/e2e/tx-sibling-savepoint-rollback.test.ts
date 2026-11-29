/**
 * Postgres twin of test/tx-sibling-savepoint-rollback.test.ts: a write sent beside an open nested transaction (a
 * savepoint on the transaction's one connection) was undone when that nested transaction rolled back; it pins the fix
 * (page-state/transactions.ts nestingGate). Needs DATABASE_URL; skips without it.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { deleteAfterSiblingFinishedIsKept, heldDeleteSurvivesQueuedSecondSibling, heldStatementsKeepTheirOrder, heldWriteDoesNotOutliveItsTransaction, outerHandleInsideChildWaitsForGrandchild, nestedDeleteSurvivesGrandchildRollback, outerHandleInsideNestedRunsInIt, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback } from '../helpers/tx-sibling-savepoint.ts';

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
  test('a delete held by one nested transaction stays deleted when the next queued one rolls back', async () => { await heldDeleteSurvivesQueuedSecondSibling(engine); }, 60_000);
  test('a write held for a nested transaction is dropped when its own transaction fails first', async () => { await heldWriteDoesNotOutliveItsTransaction(engine); }, 60_000);
  test('held statements are sent in the order they were made', async () => { await heldStatementsKeepTheirOrder(engine); }, 60_000);
  test('the outer handle used inside a nested transaction waits for its open child', async () => { await outerHandleInsideChildWaitsForGrandchild(engine); }, 60_000);
  test('one level down: a nested delete beside a rolling-back grandchild stays deleted', async () => { await nestedDeleteSurvivesGrandchildRollback(engine); }, 60_000);
  test('with no nested transaction open, a statement is handed to the driver at once', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: (s: TemplateStringsArray) => Query }).sql;
      const query = sql`SELECT 1 AS one`.execute();
      await new Promise((r) => setTimeout(r, 20));
      expect(query.state).not.toBeNull(); // sent, not held
      await query;
    });
  }, 60_000);
  test('a statement from another async context is not sent while a nested transaction is open', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: (s: TemplateStringsArray) => Query }).sql;
      let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
      let finish!: () => void;
      const nested = tx.transaction(async () => { entered(); await new Promise<void>((r) => { finish = r; }); });
      await inside;
      const outer = sql`SELECT 1 AS one`.execute();
      await new Promise((r) => setTimeout(r, 50));
      expect(outer.state).toBeNull(); // held until the nested transaction ends
      finish();
      await nested;
      expect(await outer).toEqual([{ one: 1 }]);
    });
  }, 60_000);
  test('a native savepoint opened on the driver handle holds outer statements too', async () => {
    await engine.setConfig('outer.k', 'before');
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: { savepoint(fn: (s: (t: TemplateStringsArray) => Promise<unknown>) => Promise<unknown>): Promise<unknown> } }).sql;
      const savepoint = sql.savepoint(async (s) => { await s`SELECT 1`; await new Promise((r) => setTimeout(r, 150)); throw new Error('rolls back'); }).catch(() => 'rolled back');
      await new Promise((r) => setTimeout(r, 20));
      await tx.unsetConfig('outer.k');
      await savepoint;
    });
    expect(await engine.getConfig('outer.k')).toBeNull();
  }, 60_000);
});
