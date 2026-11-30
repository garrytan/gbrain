/**
 * A write a transaction sends while one of its nested transactions (a savepoint) is still open would run inside that
 * savepoint on the shared connection. When the nested transaction then rolled back, the write was undone, though its
 * caller saw it succeed and the outer transaction committed. Shared by test/tx-sibling-savepoint-rollback.test.ts (PGLite) and
 * test/e2e/tx-sibling-savepoint-rollback.test.ts (Postgres). The gate in src/core/page-state/transactions.ts holds such
 * a write until the nested transaction ends; without it the first, second, fifth and sixth cases lose the delete.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { expect } from 'bun:test';
import type { PGlite } from '@electric-sql/pglite';
import type { BrainEngine } from '../../src/core/engine.ts';
import { NestedTransactionUnsafeError } from '../../src/core/page-state/transactions.ts';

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

/** Below the top-level transaction too: a nested transaction's write made right after its child ended must not overtake its delete held for that child. */
export async function heldStatementsKeepTheirOrderBelowTheTop(engine: BrainEngine): Promise<void> {
  await engine.setConfig('order.k', 'original');
  await engine.transaction(async (tx) => {
    await tx.transaction(async (child) => {
      const grandchild = child.transaction(async (g) => { await g.setConfig('grandchild.k', 'kept'); await wait(100); });
      await wait(20);
      const unset = child.unsetConfig('order.k'); // held for `grandchild`
      await grandchild;
      await child.setConfig('order.k', 'replacement'); // made right after `grandchild` ended: behind the unset
      await unset;
    });
  });
  expect(await engine.getConfig('grandchild.k')).toBe('kept');
  expect(await engine.getConfig('order.k')).toBe('replacement'); // overtaken: the held unset removes the replacement
}

/**
 * A statement a nested transaction sends through the captured outer handle never queues behind an outer statement that
 * waits for that same nested transaction: that would wait for itself.
 */
export async function capturedOuterHandleInsideChildSkipsOuterWaiter(engine: BrainEngine): Promise<void> {
  await engine.transaction(async (tx) => {
    let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
    const child = tx.transaction(async (c) => {
      entered();
      await wait(30); // the outer write below is held for this nested transaction meanwhile
      const grandchild = c.transaction(async (g) => { await g.getConfig('grandchild.k'); await wait(50); });
      await wait(10);
      const inner = tx.setConfig('inner.k', 'x'); // captured outer handle, from inside `child`, while `grandchild` is open
      await grandchild;
      await inner;
    });
    await inside;
    const outer = tx.setConfig('outer.k', 'x'); // held until `child` ends
    const outcome = await Promise.race([Promise.all([child, outer]).then(() => 'done'), wait(5_000).then(() => 'stuck')]);
    expect(outcome).toBe('done');
  });
  expect(await engine.getConfig('inner.k')).toBe('x');
  expect(await engine.getConfig('outer.k')).toBe('x');
}

/** Round 4: a nested transaction's delete is a statement the PGLite statement cache has already prepared. A cached statement must wait for the open grandchild like any other. */
export async function cachedNestedDeleteSurvivesGrandchildRollback(engine: BrainEngine): Promise<void> {
  await engine.unsetConfig('warmup.k');
  await engine.unsetConfig('warmup.k'); // the same DELETE, seen twice: prepared and cached from here on
  await nestedDeleteSurvivesGrandchildRollback(engine);
}

/**
 * Round 4: a nested transaction that catches its own SQL error and returns still rolls back. A write it starts through the
 * outer handle after it returned, before its rollback is reported, belongs to it: it is refused, never committed in the
 * outer transaction. The window is a few microtasks wide, so the late write is started after each of 0..39 microtask turns.
 */
export async function failedChildLateWriteThroughOuterIsRefused(engine: BrainEngine): Promise<void> {
  const outcomes = new Set<string>();
  const nestedOutcomes = new Set<string>();
  for (let turns = 0; turns < 40; turns++) {
    let late: Promise<string> = Promise.resolve('not started');
    // A write that reaches the aborted savepoint fails, and postgres.js then fails the whole transaction: that is not a commit either.
    await engine.transaction(async (tx) => {
      const nested = await tx.transaction(async (child) => {
        await child.executeRaw('SELECT 1/0').catch(() => undefined); // the error is caught; the savepoint still rolls back
        void (async () => { for (let i = 0; i < turns; i++) await null; late = tx.setConfig('late.k', String(turns)).then(() => 'sent', () => 'rejected'); })();
      }).then(() => 'released', () => 'rolled back');
      nestedOutcomes.add(nested);
      await wait(5);
      await late;
    }).catch(() => undefined);
    outcomes.add(await late);
  }
  expect([...nestedOutcomes]).toEqual(['rolled back']);
  expect([...outcomes]).toEqual(['rejected']);
  expect(await engine.getConfig('late.k')).toBeNull(); // without the fix: a write the rolled-back nested transaction started commits
}

/**
 * Round 4: a nested transaction returns while its own nested transaction (the grandchild) is still open. An outer write
 * made after that is acknowledged; the grandchild's later rollback must not undo it.
 */
export async function unfinishedGrandchildDoesNotUndoOuterWrite(engine: BrainEngine): Promise<void> {
  await engine.setConfig('outer.k', 'before');
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let grandchild: Promise<unknown> = Promise.resolve();
  let deleted: unknown;
  await engine.transaction(async (tx) => {
    const child = tx.transaction(async (c) => {
      grandchild = c.transaction(async (g) => { await g.setConfig('grandchild.k', 'x'); await gate; throw new Error('grandchild rolls back'); }).catch(() => 'rolled back');
      await wait(20); // returns with the grandchild still open
    });
    await wait(60);
    const unset = tx.unsetConfig('outer.k');
    await wait(20);
    release();
    await child;
    deleted = await unset;
    await grandchild;
  });
  expect(deleted).toBe(1);
  expect(await engine.getConfig('grandchild.k')).toBeNull();
  expect(await engine.getConfig('outer.k')).toBeNull(); // without the fix: the grandchild's late rollback brings the value back
}

/** Round 4: a transaction whose callback returns while a nested transaction is still open commits all the work it started, not part of it. */
export async function transactionReturningWithNestedOpenCommitsAllItsWork(engine: BrainEngine): Promise<void> {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let second: Promise<string> = Promise.resolve('not started');
  const done = engine.transaction(async (tx) => {
    await tx.setConfig('first.k', 'x');
    void tx.transaction(async (n) => { await n.setConfig('nested.k', 'x'); await gate; });
    await wait(20);
    second = tx.setConfig('second.k', 'x').then(() => 'sent', () => 'rejected'); // held for the open nested transaction
  });
  await wait(60);
  release();
  await done;
  expect(await second).toBe('sent');
  expect(await engine.getConfig('first.k')).toBe('x');
  expect(await engine.getConfig('nested.k')).toBe('x');
  expect(await engine.getConfig('second.k')).toBe('x'); // without the fix: the transaction reports success without this write
}

/** Round 4: a nested transaction that waited in the queue runs its callback in its own caller's async context, not in the context of the call that ended the one before it. */
export async function queuedNestedCallbackKeepsItsCallersContext(engine: BrainEngine): Promise<void> {
  const context = new AsyncLocalStorage<string>();
  const seen: Array<string | undefined> = [];
  await engine.transaction(async (tx) => {
    const first = context.run('first caller', () => tx.transaction(async () => { seen.push(context.getStore()); await wait(50); }));
    await wait(10);
    const second = context.run('second caller', () => tx.transaction(async () => { seen.push(context.getStore()); }));
    await Promise.all([first, second]);
  });
  expect(seen).toEqual(['first caller', 'second caller']); // without the fix: the second callback sees 'first caller'
}

/** Round 4: a write started before a nested transaction opens is sent before its SAVEPOINT, so the nested transaction sees it. */
export async function writeStartedBeforeNestedIsVisibleInIt(engine: BrainEngine): Promise<void> {
  let seen: unknown;
  await engine.transaction(async (tx) => {
    const write = tx.setConfig('early.k', 'x');
    seen = await tx.transaction(async (n) => n.getConfig('early.k'));
    await write;
  });
  expect(seen).toBe('x'); // without the fix (Postgres): the nested transaction overtakes the write and reads null
  expect(await engine.getConfig('early.k')).toBe('x');
}

/** Round 5: a nested transaction's handle used after that nested transaction ended is refused with the named error, and its write never reaches the outer transaction. */
export async function endedNestedHandleIsRefused(engine: BrainEngine): Promise<void> {
  let saved!: BrainEngine;
  let outcome: unknown;
  await engine.transaction(async (tx) => {
    await tx.transaction(async (n) => { saved = n; });
    outcome = await saved.setConfig('late.k', 'x').then(() => 'sent', (error: unknown) => error);
  });
  expect(outcome).toBeInstanceOf(NestedTransactionUnsafeError);
  expect(await engine.getConfig('late.k')).toBeNull();
}

/**
 * Round 5: a nested transaction opened through the captured outer engine from inside a nested callback would run inside
 * that nested transaction while its page locks count for the outer one, so a lock its parent's rollback releases would
 * still pass as held. It is refused.
 */
export async function nestedThroughOuterInsideNestedIsRefused(engine: BrainEngine): Promise<void> {
  let outcome: unknown;
  await engine.transaction(async (tx) => {
    await tx.transaction(async () => {
      outcome = await tx.transaction(async (g) => { await g.setConfig('grandchild.k', 'x'); }).then(() => 'opened', (error: unknown) => error);
    });
  });
  expect(outcome).toBeInstanceOf(NestedTransactionUnsafeError);
  expect(await engine.getConfig('grandchild.k')).toBeNull();
}

/** Round 5: the same for a page lock taken through the captured outer engine from inside a nested callback. Taken through the outer engine's own callback, it still works. */
export async function pageLockThroughOuterInsideNestedIsRefused(engine: BrainEngine): Promise<void> {
  const key = { sourceId: 'default', slug: 'people/alice-example' };
  let outcome: unknown;
  await engine.transaction(async (tx) => {
    await tx.transaction(async () => {
      outcome = await tx.lockPageKeys([key]).then(() => 'locked', (error: unknown) => error);
    });
    await tx.lockPageKeys([key]);
  });
  expect(outcome).toBeInstanceOf(NestedTransactionUnsafeError);
}

/**
 * Round 5: a statement aborted while it is held for an open nested transaction is never sent. Returns how the
 * transaction ended (null when it committed): on Postgres the driver fails the transaction a cancelled statement was made
 * on, which is loud, not a loss.
 */
export async function abortedHeldStatementIsNotSent(engine: BrainEngine): Promise<unknown> {
  await engine.setConfig('outer.k', 'before');
  let outcome: unknown;
  const ended = await engine.transaction(async (tx) => {
    // Latches, not timers: the sibling is open when the delete is made and stays open until the abort, however slow the event loop is.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sibling = tx.transaction(async (s) => { await s.setConfig('sibling.k', 'x'); entered.resolve(); await release.promise; });
    await entered.promise;
    const abort = new AbortController();
    const deleted = tx.executeRaw("DELETE FROM config WHERE key = 'outer.k'", [], { signal: abort.signal }).then(() => 'sent', () => 'refused');
    abort.abort();
    release.resolve(); // the sibling ends only after the abort, so the held delete is refused when it is released
    outcome = await deleted;
    await sibling;
  }).then(() => null, (error: unknown) => error);
  expect(outcome).toBe('refused');
  expect(await engine.getConfig('outer.k')).toBe('before'); // without the fix (PGLite): the delete is sent when the sibling ends, and commits
  return ended;
}

/**
 * Silent loss 1: the same abort, made through the engine SQL executor (the path `renewWriteClaim` and the other
 * migrated storage methods use) instead of `executeRaw`. Returns how the transaction ended (null when it committed).
 */
export async function abortedHeldExecutorStatementIsNotSent(engine: BrainEngine): Promise<unknown> {
  await engine.setConfig('outer.k', 'before');
  let outcome: unknown;
  const ended = await engine.transaction(async (tx) => {
    const exec = (tx as unknown as { engineSql: { executeRaw(sql: string, params?: unknown[], opts?: { signal?: AbortSignal }): Promise<unknown> } }).engineSql;
    // Latches, not timers: the sibling stays open until the abort has been answered, however slow the event loop is.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sibling = tx.transaction(async (s) => { await s.setConfig('sibling.k', 'x'); entered.resolve(); await release.promise; });
    await entered.promise;
    const abort = new AbortController();
    const deleted = exec.executeRaw("DELETE FROM config WHERE key = 'outer.k'", [], { signal: abort.signal }).then(() => 'sent', (error: unknown) => (error as { name?: string }).name ?? 'refused');
    abort.abort();
    try {
      // Without the fix the held delete ignores the abort and waits for the sibling: report that instead of hanging.
      outcome = await Promise.race([deleted, wait(1000).then(() => 'still held after abort')]);
    } finally {
      release.resolve();
      await sibling;
      await deleted;
    }
  }).then(() => null, (error: unknown) => error);
  expect(outcome).toBe('AbortError');
  expect(await engine.getConfig('outer.k')).toBe('before'); // without the fix (PGLite): the caller gets AbortError, yet the delete is sent when the sibling ends, and commits
  return ended;
}

/**
 * Silent loss 2: an insert made right after an un-awaited rollback() on the top-level PGLite handle. Without the fix it
 * runs after the ROLLBACK, outside the transaction, and commits, while the rollback, the insert and the transaction all
 * report success. With it the insert is refused, and the write made before the rollback is still undone.
 */
export async function insertAfterUnawaitedRollbackIsRefused(engine: BrainEngine): Promise<{ insert: unknown; rollback: unknown; ended: unknown; before: string | null; after: string | null }> {
  let insert: unknown; let rollback: unknown;
  const ended = await engine.transaction(async (tx) => {
    const db = (tx as unknown as { db: PGlite & { rollback(): Promise<void> } }).db;
    await db.query("INSERT INTO config(key, value) VALUES ('before.k', 'x')");
    const rolling = db.rollback().then(() => 'rolled back', (error: unknown) => error);
    insert = await db.query("INSERT INTO config(key, value) VALUES ('after.k', 'x')").then(() => 'sent', (error: unknown) => error);
    rollback = await rolling;
  }).then(() => null, (error: unknown) => error);
  return { insert, rollback, ended, before: await engine.getConfig('before.k'), after: await engine.getConfig('after.k') };
}

/**
 * An explicit rollback() on the top-level handle while a nested transaction is open and a statement is held for it.
 * `captured`: the rollback function is read from the handle while nothing is open yet, and called later.
 */
export async function rootRollbackWithHeldStatementIsRefused(engine: BrainEngine, captured = false): Promise<{ rollback: unknown; held: string; value: string | null }> {
  let rollback: unknown; let held = '';
  await engine.transaction(async (tx) => {
    const db = (tx as unknown as { db: PGlite }).db;
    const idleRollback = captured ? (db as unknown as { rollback(): Promise<void> }).rollback : null;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const nested = db.transaction(async () => { await gate; });
    nested.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const heldInsert = db.sql`INSERT INTO config(key, value) VALUES ('held.k', 'x')`.then(() => 'sent', () => 'refused');
    await new Promise((resolve) => setTimeout(resolve, 10));
    rollback = await (idleRollback ? idleRollback() : (db as unknown as { rollback(): Promise<void> }).rollback()).then(() => 'rolled back', (error: unknown) => error);
    release();
    await nested;
    held = await heldInsert;
  });
  return { rollback, held, value: await engine.getConfig('held.k') };
}

/**
 * Round 7: a transaction handle's method read and written back (`h.unsafe = h.unsafe`), or replaced by a caller's own
 * wrapper around it, on the top-level handle and on a nested transaction's handle, keeps every later statement on the right transaction: a nested transaction's rollback undoes only
 * its own work, a write held beside it is kept, and the method itself still works. The write goes to that handle only,
 * never to the connection object every nested handle of the transaction shares.
 * `open` opens the top-level transaction; `handleOf` and `method` name the driver handle and the statement method
 * (Postgres: `sql` and `unsafe`; PGLite: `db` and `sql`); `send` sends one statement text through that method. Returns how
 * many statements went through the caller's wrapper.
 */
export async function handleMethodWriteBackKeepsRouting(engine: BrainEngine, open: (fn: (tx: BrainEngine) => Promise<void>) => Promise<unknown>,
  handleOf: (tx: BrainEngine) => Record<string, unknown>, method: string, mode: 'round-trip' | 'override',
  send: (handle: Record<string, unknown>, text: string) => Promise<unknown> = (handle, text) => (handle[method] as (q: string) => Promise<unknown>)(text)): Promise<number> {
  await engine.setConfig('outer.k', 'before');
  let wrapped = 0;
  await open(async (tx) => {
    const rewrite = (handle: Record<string, unknown>) => {
      if (mode === 'round-trip') { handle[method] = handle[method]; return; }
      const original = handle[method] as (...args: unknown[]) => unknown;
      handle[method] = (...args: unknown[]) => { wrapped++; return original.apply(handle, args); };
    };
    const handle = handleOf(tx);
    rewrite(handle);
    await tx.transaction(async (s) => {
      rewrite(handleOf(s)); // the same on a nested transaction's handle: it must not reach the top-level handle once this one ends
      await s.setConfig('nested.k', 'x');
      throw new Error('nested rolls back');
    }).catch(() => 'rolled back');
    await tx.transaction(async (s) => {
      await s.setConfig('nested2.k', 'kept');
      // the nested transaction's own handle reads the method from the connection object it shares with the top-level handle
      await send(handleOf(s), "UPDATE config SET value = 'nested' WHERE key = 'nested2.k'");
    });
    const sibling = rollingBackSibling(tx, 150);
    await wait(20);
    await tx.unsetConfig('outer.k');
    await sibling;
    await send(handle, "UPDATE config SET value = 'after' WHERE key = 'nested2.k' AND value = 'nested'");
  });
  expect(await engine.getConfig('nested.k')).toBeNull();
  expect(await engine.getConfig('sibling.k')).toBeNull();
  expect(await engine.getConfig('outer.k')).toBeNull();
  expect(await engine.getConfig('nested2.k')).toBe('after');
  return wrapped;
}
