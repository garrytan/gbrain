/**
 * Postgres twin of test/tx-sibling-savepoint-rollback.test.ts: a write sent beside an open nested transaction (a
 * savepoint on the transaction's one connection) was undone when that nested transaction rolled back; it pins the fix
 * (page-state/transactions.ts nestingGate). Needs DATABASE_URL; skips without it.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  (process.platform === 'win32' ? test.skip : test)('a file statement whose file is still being read when a nested transaction opens is not sent into it', async () => {
    await engine.setConfig('outer.k', 'before');
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-tx-file-'));
    const path = join(dir, 'unset.sql');
    execFileSync('mkfifo', [path]); // the read finishes only when the test writes the pipe, after the nested transaction opened
    try {
      await engine.transaction(async (tx) => {
        const sql = (tx as unknown as { sql: { file(p: string): Promise<unknown> } }).sql;
        const write = Promise.resolve(sql.file(path)); // starts the read now
        let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
        await new Promise((r) => setTimeout(r, 20));
        const nested = tx.transaction(async (child) => {
          await child.getConfig('outer.k'); entered();
          await new Promise((r) => setTimeout(r, 150));
          throw new Error('nested rolls back');
        }).catch(() => 'rolled back');
        await inside;
        await writeFile(path, "DELETE FROM config WHERE key = 'outer.k'");
        await Promise.all([write, nested]);
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(await engine.getConfig('outer.k')).toBeNull();
  }, 60_000);
  test('a native savepoint keeps the driver\'s name and array-return forms', async () => {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: { savepoint(...args: unknown[]): Promise<unknown>; unsafe(q: string): Promise<unknown> } }).sql;
      const rows = await sql.savepoint('named', (s: { unsafe(q: string): Promise<unknown> }) => [
        s.unsafe("INSERT INTO config (key, value) VALUES ('array.a', '1')"),
        s.unsafe("INSERT INTO config (key, value) VALUES ('array.b', '2')"),
      ]);
      expect(rows).toHaveLength(2);
    });
    expect(await engine.getConfig('array.a')).toBe('1');
    expect(await engine.getConfig('array.b')).toBe('2');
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
