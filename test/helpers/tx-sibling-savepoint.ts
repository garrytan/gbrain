/**
 * A write a transaction sends while one of its nested transactions (a savepoint) is still open would run inside that
 * savepoint on the shared connection. When the nested transaction then rolled back, the write was undone, though its
 * caller saw it succeed and the outer transaction committed. Shared by test/tx-sibling-savepoint-rollback.test.ts (PGLite) and
 * test/e2e/tx-sibling-savepoint-rollback.test.ts (Postgres). The gate in src/core/page-state/transactions.ts holds such
 * a write until the nested transaction ends; without it the first two cases lose the delete.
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
