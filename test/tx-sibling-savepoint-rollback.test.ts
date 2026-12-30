/**
 * PGLite: a write sent beside an open nested transaction was undone when that nested transaction rolled back
 * (test/helpers/tx-sibling-savepoint.ts). Postgres twin: test/e2e/tx-sibling-savepoint-rollback.test.ts.
 * It pins the fix for a data loss the TS engine had with or without shadow mode (page-state/transactions.ts Scope).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { NestedTransactionUnsafeError, composablePgliteTransaction, runTransaction, setHeldStatementWarningForTest } from '../src/core/page-state/transactions.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { capturedOuterHandleInsideChildSkipsOuterWaiter, deleteAfterSiblingFinishedIsKept, heldStatementsKeepTheirOrderBelowTheTop, heldDeleteSurvivesQueuedSecondSibling, heldStatementsKeepTheirOrder, heldWriteDoesNotOutliveItsTransaction, outerHandleInsideChildWaitsForGrandchild, nestedDeleteSurvivesGrandchildRollback, outerHandleInsideNestedRunsInIt, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback, cachedNestedDeleteSurvivesGrandchildRollback, failedChildLateWriteThroughOuterIsRefused, unfinishedGrandchildDoesNotUndoOuterWrite, transactionReturningWithNestedOpenCommitsAllItsWork, queuedNestedCallbackKeepsItsCallersContext, writeStartedBeforeNestedIsVisibleInIt, endedNestedHandleIsRefused, nestedThroughOuterInsideNestedIsRefused, pageLockThroughOuterInsideNestedIsRefused, abortedHeldStatementIsNotSent, abortedHeldExecutorStatementIsNotSent, insertAfterUnawaitedRollbackIsRefused, rootRollbackWithHeldStatementIsRefused, handleMethodWriteBackKeepsRouting } from './helpers/tx-sibling-savepoint.ts';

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
  test('held statements keep their order below the top-level transaction', async () => { await heldStatementsKeepTheirOrderBelowTheTop(engine); }, 30_000);
  test('a statement a nested transaction sends through the outer handle does not wait behind an outer statement waiting for it', async () => { await capturedOuterHandleInsideChildSkipsOuterWaiter(engine); }, 30_000);
  test('round 4: a cached statement in a nested transaction waits for its open grandchild (statement cache)', async () => { await cachedNestedDeleteSurvivesGrandchildRollback(engine); }, 30_000);
  test('round 4: a write a rolled-back nested transaction starts after it returned is refused, not committed', async () => { await failedChildLateWriteThroughOuterIsRefused(engine); }, 30_000);
  test('round 4: a grandchild left open by its returning parent cannot undo a later outer write', async () => { await unfinishedGrandchildDoesNotUndoOuterWrite(engine); }, 30_000);
  test('round 4: a transaction that returns with a nested transaction open commits all its work', async () => { await transactionReturningWithNestedOpenCommitsAllItsWork(engine); }, 30_000);
  test("round 4: a queued nested transaction runs its callback in its own caller's async context", async () => { await queuedNestedCallbackKeepsItsCallersContext(engine); }, 30_000);
  test('round 4: a write started before a nested transaction opens is visible inside it', async () => { await writeStartedBeforeNestedIsVisibleInIt(engine); }, 30_000);
  test('round 5: a nested transaction\'s handle used after it ended is refused with NestedTransactionUnsafeError', async () => { await endedNestedHandleIsRefused(engine); }, 30_000);
  test('round 5: a nested transaction opened through the captured outer engine inside a nested callback is refused', async () => { await nestedThroughOuterInsideNestedIsRefused(engine); }, 30_000);
  test('round 5: a page lock taken through the captured outer engine inside a nested callback is refused', async () => { await pageLockThroughOuterInsideNestedIsRefused(engine); }, 30_000);
  test('round 5: a statement aborted while it is held for a nested transaction is never sent', async () => { expect(await abortedHeldStatementIsNotSent(engine)).toBeNull(); }, 30_000);
  test('silent loss 1: a statement through the engine SQL executor aborted while it is held is never sent', async () => { expect(await abortedHeldExecutorStatementIsNotSent(engine)).toBeNull(); }, 30_000);
  test('silent loss 2: an insert made right after an un-awaited rollback() is refused, not committed outside the transaction', async () => {
    const r = await insertAfterUnawaitedRollbackIsRefused(engine);
    expect(r.after).toBeNull(); // without the fix: 'x', committed after the ROLLBACK
    expect(r.insert).toBeInstanceOf(Error);
    expect(String((r.insert as Error).message)).toContain('transaction ended');
    expect(r.rollback).toBe('rolled back');
    expect(r.before).toBeNull(); // the write made before the rollback is still undone
  }, 30_000);
  test('round 5: rollback() on a nested transaction\'s handle, open or ended, is refused and the outer work commits', async () => {
    const outcomes: unknown[] = [];
    await engine.transaction(async (tx) => {
      await tx.setConfig('outer.k', 'kept');
      let saved!: Transaction;
      await tx.transaction(async (n) => {
        saved = (n as unknown as { db: Transaction }).db;
        outcomes.push(await saved.rollback().then(() => 'rolled back', (error: unknown) => error));
      });
      outcomes.push(await saved.rollback().then(() => 'rolled back', (error: unknown) => error));
    });
    expect(outcomes[0]).toBeInstanceOf(NestedTransactionUnsafeError);
    expect(outcomes[1]).toBeInstanceOf(NestedTransactionUnsafeError);
    expect(await engine.getConfig('outer.k')).toBe('kept'); // without the fix: the nested handle's rollback() undoes the whole transaction, which still reports success
  }, 30_000);
  test('round 5: a rollback() on the top-level handle with a nested transaction open and a statement held is refused, not followed by the held write', async () => {
    const result = await rootRollbackWithHeldStatementIsRefused(engine);
    expect(result.rollback).toBeInstanceOf(NestedTransactionUnsafeError);
    // without the fix: rollback() resolved, the transaction reported success, and the held insert still committed
    expect(result.rollback === 'rolled back' && result.value !== null).toBe(false);
  }, 30_000);
  test('round 6: a rollback() read from the top-level handle while nothing was open, and called once a nested transaction is open and a statement is held, is refused', async () => {
    const result = await rootRollbackWithHeldStatementIsRefused(engine, true);
    expect(result.rollback).toBeInstanceOf(NestedTransactionUnsafeError);
    // without the fix: the captured rollback() resolved, then the held insert was sent and committed with no error
    expect(result.rollback === 'rolled back' && result.value !== null).toBe(false);
  }, 30_000);
  // sql, not query: inside a transaction the statement cache serves query and exec itself and ignores an instance override
  const dbOf = (tx: unknown) => (tx as { db: Record<string, unknown> }).db;
  const sendSql = (handle: Record<string, unknown>, text: string) => (handle.sql as (s: TemplateStringsArray) => Promise<unknown>)(Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray);
  test('round 7: sql read and written back on the top-level and a nested handle keeps later statements on the right transaction', async () => {
    // without the fix: the write lands on the connection object the nested handles share, so the top-level handle later calls the ended nested handle's method and is refused
    await handleMethodWriteBackKeepsRouting(engine, fn => engine.transaction(fn), dbOf, 'sql', 'round-trip', sendSql);
  }, 30_000);
  test("round 7: sql replaced by a caller's own wrapper on the top-level and a nested handle keeps later statements on the right transaction", async () => {
    expect(await handleMethodWriteBackKeepsRouting(engine, fn => engine.transaction(fn), dbOf, 'sql', 'override', sendSql)).toBeGreaterThan(0);
  }, 30_000);
  test('round 5 control: a write made right after a nested transaction is opened waits for it (PGLite sends at once)', async () => {
    await engine.setConfig('race.k', 'start');
    await engine.transaction(async (tx) => {
      const db = (tx as unknown as { db: PGlite }).db;
      const nested = db.transaction(async (n) => { await n.query("UPDATE config SET value = 'nested' WHERE key = 'race.k'"); });
      const outer = db.query("UPDATE config SET value = 'outer' WHERE key = 'race.k'");
      await Promise.all([nested, outer]);
    });
    expect(await engine.getConfig('race.k')).toBe('outer');
  }, 30_000);
});

/** A stand-in transaction handle that records each statement when it is sent. */
/** A nested callback's handle is a composable handle too; PGLite's Transaction type does not say so. */
const asPglite = (handle: Transaction): PGlite => handle as unknown as PGlite;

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

  test('held statements keep their order below the top-level transaction (no overtaking once a grandchild ends)', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    await tx.transaction(async (child) => {
      let finish!: () => void;
      const grandchild = asPglite(child).transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
      await new Promise((r) => setTimeout(r, 0));
      const first = child.query('FIRST'); // held for the grandchild
      finish();
      await grandchild;
      await child.query('SECOND');
      await first;
    });
    expect(sent.indexOf('FIRST')).toBeGreaterThan(-1);
    expect(sent.indexOf('FIRST')).toBeLessThan(sent.indexOf('SECOND'));
  });

  test('another connection\'s top-level transaction opened inside a nested callback does not hold this connection\'s statements', async () => {
    const a = recordingHandle();
    const b = recordingHandle();
    const txA = composablePgliteTransaction(a.handle);
    let outcome: string | undefined;
    await txA.transaction(async () => {
      const txB = composablePgliteTransaction(b.handle); // an independent transaction, started inside A's nested callback
      let finish!: () => void;
      const nestedB = txB.transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
      await new Promise((r) => setTimeout(r, 0));
      outcome = await Promise.race([txA.query('A READ').then(() => 'sent'), new Promise((r) => setTimeout(r, 100)).then(() => 'stuck')]) as string;
      finish();
      await nestedB;
    });
    expect(outcome).toBe('sent');
    expect(b.sent).toEqual(['SAVEPOINT gbrain_nested_1', 'RELEASE SAVEPOINT gbrain_nested_1']);
  });

  test('a write a nested transaction sends through the outer handle is dropped when that nested transaction rolls back first', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    let finish!: () => void;
    let held: Promise<string> = Promise.resolve('unset');
    const queued = Promise.withResolvers<void>();
    const nested = tx.transaction(async (child) => {
      void asPglite(child).transaction(async () => { await new Promise<void>((r) => { finish = r; }); }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 0));
      held = tx.query('LEAK').then(() => 'sent', () => 'rejected'); // held for the grandchild
      queued.resolve();
      throw new Error('the nested transaction rolls back');
    }).catch(() => undefined);
    await queued.promise;
    expect(await held).toBe('rejected'); // refused when the callback failed, before the grandchild ends
    finish(); // the nested transaction ends only after its open grandchild
    await nested;
    expect(sent).not.toContain('LEAK');
  });

  test('a nested transaction queued in a nested transaction that rolled back never starts', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    let finish!: () => void;
    let second: Promise<string> = Promise.resolve('unset');
    const nested = tx.transaction(async (child) => {
      void asPglite(child).transaction(async () => { await new Promise<void>((r) => { finish = r; }); }).catch(() => undefined);
      second = asPglite(child).transaction(async (s: Transaction) => { await s.query('SECOND BODY'); }).then(() => 'ran', () => 'rejected');
      await new Promise((r) => setTimeout(r, 0));
      throw new Error('the nested transaction fails while its first child is open');
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    expect(await second).toBe('rejected');
    finish();
    await nested;
    expect(sent).not.toContain('SECOND BODY');
  });

  test('a nested transaction opened through the outer handle inside a nested callback is refused at once (no self-wait, no misplaced savepoint)', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    const outcome = await Promise.race([
      tx.transaction(() => tx.transaction(async (inner) => { await inner.query('INNER'); return 'done'; })).catch((error: Error) => error),
      new Promise((r) => setTimeout(r, 200)).then(() => 'stuck'),
    ]);
    expect(outcome).toBeInstanceOf(NestedTransactionUnsafeError);
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'ROLLBACK TO SAVEPOINT gbrain_nested_1', 'RELEASE SAVEPOINT gbrain_nested_1']);
  });

  test('a top-level transaction whose callback returns with nested transactions open waits for them and sends what they hold', async () => {
    const { sent, handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    let finish!: () => void;
    let held: Promise<string> = Promise.resolve('unset');
    let ended = false;
    const queued = Promise.withResolvers<void>();
    const done = runTransaction(tx, async () => {
      void tx.transaction(async (child) => {
        const grandchild = asPglite(child).transaction(async () => { await new Promise<void>((r) => { finish = r; }); });
        await new Promise((r) => setTimeout(r, 0));
        held = child.query('HELD IN CHILD').then(() => 'sent', () => 'rejected');
        queued.resolve();
        await held;
        await grandchild;
      });
    }).then(() => { ended = true; });
    await queued.promise;
    await new Promise((r) => setTimeout(r, 5));
    expect(ended).toBe(false); // its COMMIT waits for the open child and grandchild
    finish();
    await done;
    expect(await held).toBe('sent');
    expect(sent).toEqual(['SAVEPOINT gbrain_nested_1', 'SAVEPOINT gbrain_nested_2', 'RELEASE SAVEPOINT gbrain_nested_2', 'HELD IN CHILD', 'RELEASE SAVEPOINT gbrain_nested_1']);
  });

  test('a handle that wraps a nested transaction\'s handle is refused (its statements would pass the gate)', async () => {
    const { handle } = recordingHandle();
    const tx = composablePgliteTransaction(handle);
    await tx.transaction(async (child) => {
      expect(composablePgliteTransaction(child as unknown as Transaction) as unknown).toBe(child);
      const wrapper = new Proxy(child, {}) as unknown as Transaction;
      expect(() => composablePgliteTransaction(wrapper)).toThrow("wraps a nested transaction's handle");
    });
  });
});
