/**
 * A write a transaction sends while one of its nested transactions (a savepoint) is still open would run inside that
 * savepoint on the shared connection. When the nested transaction then rolled back, the write was undone, though its
 * caller saw it succeed and the outer transaction committed. Shared by test/tx-sibling-savepoint-rollback.test.ts (PGLite) and
 * test/e2e/tx-sibling-savepoint-rollback.test.ts (Postgres). The gate in src/core/page-state/transactions.ts holds such
 * a write until the nested transaction ends; without it the first, second, fifth and sixth cases lose the delete.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A nested transaction that writes, stays open for `ms`, then throws, so its savepoint rolls back. */
const rollingBackSibling = (tx: BrainEngine, ms: number) =>
  tx.transaction(async (s) => { await s.setConfig('sibling.k', 'x'); await wait(ms); throw new Error('sibling rolls back'); }).catch(() => 'rolled back');

export async function outerConfigDeleteSurvivesSiblingRollback(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  let deleted: unknown;
  await engine.transaction(async (tx) => {
    const sibling = rollingBackSibling(tx, 200);
    await wait(20);
    deleted = await tx.unsetConfig('outer.k');
    await sibling;
  });
  expect(deleted).toBe(1);
  expect(await engine.getConfig('sibling.k')).toBeNull();
  expect(await engine.getConfig('outer.k')).toBeNull(); // without the gate: the value is back
}

export async function outerPageDeleteSurvivesSiblingRollback(engine: BrainEngine): Promise<void> {
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice works on widgets.', timeline: '' });
  await engine.transaction(async (tx) => {
    const sibling = rollingBackSibling(tx, 200);
    await wait(20);
    await tx.deletePage('people/alice-example');
    await sibling;
  });
  expect(await engine.getPage('people/alice-example')).toBeNull(); // without the gate: the page is back
}

/** Control: the same delete after the nested transaction has finished is kept. */
export async function deleteAfterSiblingFinishedIsKept(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  await engine.transaction(async (tx) => {
    await rollingBackSibling(tx, 20);
    await tx.unsetConfig('outer.k');
  });
  expect(await engine.getConfig('outer.k')).toBeNull();
}

/** A statement sent through the outer handle from inside the nested transaction's own callback is part of that nested
 * transaction: it runs at once (no wait for itself) and rolls back with it. */
export async function outerHandleInsideNestedRunsInIt(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  const outcome = await engine.transaction(async (tx) =>
    Promise.race([
      tx.transaction(async () => { await tx.setConfig('outer.k', 'inside'); throw new Error('nested rolls back'); }).catch(() => 'rolled back'),
      wait(5_000).then(() => 'stuck'),
    ]));
  expect(outcome).toBe('rolled back');
  expect(await engine.getConfig('outer.k')).toBe('before');
}

/** The same holds one level down: a nested transaction's own delete, sent beside its rolling-back child, is kept. */
export async function nestedDeleteSurvivesGrandchildRollback(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  await engine.transaction(async (tx) => {
    await tx.transaction(async (nested) => {
      const grandchild = rollingBackSibling(nested, 200);
      await wait(20);
      await nested.unsetConfig('outer.k');
      await grandchild;
    });
  });
  expect(await engine.getConfig('sibling.k')).toBeNull();
  expect(await engine.getConfig('outer.k')).toBeNull();
}

/** A delete held by a committing nested transaction must not slip into the rolling-back one queued right behind it. */
export async function heldDeleteSurvivesQueuedSecondSibling(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  let deleted: unknown;
  await engine.transaction(async (tx) => {
    const first = tx.transaction(async (s) => { await s.setConfig('first.k', 'kept'); await wait(100); });
    const second = rollingBackSibling(tx, 200);
    await wait(20);
    deleted = tx.unsetConfig('outer.k');
    await first;
    deleted = await deleted;
    await second;
  });
  expect(deleted).toBe(1);
  expect(await engine.getConfig('first.k')).toBe('kept');
  expect(await engine.getConfig('sibling.k')).toBeNull();
  expect(await engine.getConfig('outer.k')).toBeNull(); // without the final check at send: the value is back
}

/** A write held for a nested transaction must not be sent after its own transaction ended: the failed transaction rolls back, and the write with it. */
export async function heldWriteDoesNotOutliveItsTransaction(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  let held: Promise<unknown> = Promise.resolve();
  const failure = await engine.transaction(async (tx) => {
    void tx.transaction(async (s) => { await s.setConfig('sibling.k', 'x'); await wait(150); }).catch(() => undefined); // it outlives its parent, so it ends with an error
    await wait(20);
    held = tx.unsetConfig('outer.k').then(() => 'sent', () => 'rejected');
    throw new Error('the transaction fails while a nested one is open');
  }).catch((error: Error) => error.message);
  expect(failure).toBe('the transaction fails while a nested one is open');
  expect(await held).toBe('rejected');
  await wait(300);
  expect(await engine.getConfig('outer.k')).toBe('before'); // without the end check: the delete runs after the ROLLBACK
  expect(await engine.getConfig('sibling.k')).toBeNull();
}

/** Held statements go out in the order they were made: a write sent right after the nested transaction ended must not overtake the delete held for it. */
export async function heldStatementsKeepTheirOrder(engine: BrainEngine): Promise<void> {
  await engine.setConfig('order.k', 'original');
  await engine.transaction(async (tx) => {
    const first = tx.transaction(async (s) => { await s.setConfig('first.k', 'kept'); await wait(100); });
    await wait(20);
    const unset = tx.unsetConfig('order.k'); // held for `first`
    await first;
    await tx.setConfig('order.k', 'replacement'); // made right after `first` ended: behind the unset
    await unset;
  });
  expect(await engine.getConfig('order.k')).toBe('replacement');
}

/** A statement sent through the outer handle from inside a nested transaction still waits for that nested transaction's own open child. */
export async function outerHandleInsideChildWaitsForGrandchild(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  await engine.transaction(async (tx) => {
    await tx.transaction(async (child) => {
      const grandchild = rollingBackSibling(child, 200);
      await wait(20);
      await tx.unsetConfig('outer.k'); // the captured outer handle, from inside `child`, while `grandchild` is open
      await grandchild;
    });
  });
  expect(await engine.getConfig('sibling.k')).toBeNull();
  expect(await engine.getConfig('outer.k')).toBeNull();
}
