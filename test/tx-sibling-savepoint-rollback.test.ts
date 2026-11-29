/**
 * PGLite: a write sent beside an open nested transaction was undone when that nested transaction rolled back
 * (test/helpers/tx-sibling-savepoint.ts). Postgres twin: test/e2e/tx-sibling-savepoint-rollback.test.ts.
 * It pins the fix for a data loss the TS engine had with or without shadow mode (page-state/transactions.ts nestingGate).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Transaction } from '@electric-sql/pglite';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { composablePgliteTransaction, setHeldStatementWarningForTest } from '../src/core/page-state/transactions.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { deleteAfterSiblingFinishedIsKept, heldDeleteSurvivesQueuedSecondSibling, heldStatementsKeepTheirOrder, heldWriteDoesNotOutliveItsTransaction, outerHandleInsideChildWaitsForGrandchild, nestedDeleteSurvivesGrandchildRollback, outerHandleInsideNestedRunsInIt, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback } from './helpers/tx-sibling-savepoint.ts';

let engine: PGLiteEngine;
describe('a delete beside a nested transaction that rolls back (PGLite)', () => {
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); });
  test('an acknowledged config delete stays deleted', async () => { await outerConfigDeleteSurvivesSiblingRollback(engine); }, 30_000);
  test('an acknowledged page delete stays deleted', async () => { await outerPageDeleteSurvivesSiblingRollback(engine); }, 30_000);
  test('control: a delete after the nested transaction finished is kept', async () => { await deleteAfterSiblingFinishedIsKept(engine); }, 30_000);
  test('a statement through the outer handle inside the nested transaction runs in it, with no wait', async () => { await outerHandleInsideNestedRunsInIt(engine); }, 30_000);
  test('a delete held by one nested transaction stays deleted when the next queued one rolls back', async () => { await heldDeleteSurvivesQueuedSecondSibling(engine); }, 30_000);
  test('a write held for a nested transaction is dropped when its own transaction fails first', async () => { await heldWriteDoesNotOutliveItsTransaction(engine); }, 30_000);
  test('held statements are sent in the order they were made', async () => { await heldStatementsKeepTheirOrder(engine); }, 30_000);
  test('the outer handle used inside a nested transaction waits for its open child', async () => { await outerHandleInsideChildWaitsForGrandchild(engine); }, 30_000);
  test('one level down: a nested delete beside a rolling-back grandchild stays deleted', async () => { await nestedDeleteSurvivesGrandchildRollback(engine); }, 30_000);
});

/** A stand-in transaction handle that records each statement when it is sent. */
function recordingHandle() {
  const sent: string[] = [];
  const record = (sql: string) => { sent.push(sql); return Promise.resolve({ rows: [] }); };
  return { sent, handle: { query: record, exec: record, listen: record } as unknown as Transaction };
}

describe('the nested-transaction gate on a PGLite handle', () => {
  test('with no nested transaction open, a statement is sent at once (no added wait)', () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    void tx.query('SELECT 1');
    void tx.exec('SELECT 2');
    expect(sent).toEqual(['SELECT 1', 'SELECT 2']); // sent synchronously, before any await
  });

  test('a statement from another async context waits for the open nested transaction, then is sent after its release', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    let finish!: () => void;
    const nested = tx.transaction(async (child) => { await child.query('INSIDE'); await new Promise<void>((r) => { finish = r; }); });
    await new Promise((r) => setTimeout(r, 0));
    const outer = tx.query('OUTER');
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'INSIDE']);
    finish();
    await nested; await outer;
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'INSIDE', 'RELEASE SAVEPOINT gbrain_nested_1', 'OUTER']);
  });

  test('a held statement is never sent inside the next queued nested transaction', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    let finish!: () => void;
    const first = tx.transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
    const second = tx.transaction(async () => undefined);
    await new Promise((r) => setTimeout(r, 0));
    const outer = tx.query('OUTER');
    finish();
    await first; await second; await outer;
    // Sent after the first nested transaction ends; whether before or after the queued second one opens, never inside a savepoint.
    let depth = 0;
    const depthAtOuter = sent.map((s) => { if (s.startsWith('SAVEPOINT')) depth++; if (s.startsWith('RELEASE')) depth--; return s === 'OUTER' ? depth : -1; }).filter((d) => d >= 0);
    expect(depthAtOuter).toEqual([0]);
    expect(sent.length).toBe(5);
  });

  test('a listen from another async context waits for the open nested transaction like a statement', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    let finish!: () => void;
    const nested = tx.transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
    await new Promise((r) => setTimeout(r, 0));
    const listening = (tx as unknown as { listen(channel: string): Promise<unknown> }).listen('LISTEN');
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1']);
    finish();
    await nested; await listening;
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'RELEASE SAVEPOINT gbrain_nested_1', 'LISTEN']);
  });

  test('the captured outer handle used inside the nested callback is not held (no deadlock)', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    await tx.transaction(async () => { await tx.query('THROUGH OUTER'); });
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'THROUGH OUTER', 'RELEASE SAVEPOINT gbrain_nested_1']);
  });

  test('a statement held past the warning delay logs one line naming the hang pattern, once, and is still sent after the release', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    const lines: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
    setHeldStatementWarningForTest(20);
    try {
      let finish!: () => void;
      const nested = tx.transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
      await new Promise((r) => setTimeout(r, 0));
      const first = tx.query('HELD 1');
      const second = tx.query('HELD 2');
      await new Promise((r) => setTimeout(r, 60));
      finish();
      await nested; await first; await second;
      const warned = lines.filter((l) => l.includes('waits for a later call on its enclosing transaction'));
      expect(warned.length).toBe(1);
      expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'RELEASE SAVEPOINT gbrain_nested_1', 'HELD 1', 'HELD 2']);
    } finally {
      stderr.mockRestore();
      setHeldStatementWarningForTest(30_000);
    }
  });
});
