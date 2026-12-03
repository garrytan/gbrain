/**
 * The check a principal session's transaction makes once more before it gives up on contention
 * (optimistic-transaction.ts refuseIfSessionLost). It runs on a stub engine whose store answers `checkScope` as a test
 * says: a refused key, a store fault, or an answer that comes late.
 */
import { describe, expect, test } from 'bun:test';
import { OperationError } from '../src/core/ops/contract.ts';
import { OPTIMISTIC_TRANSACTION_RETRIES, refuseIfSessionLost, runOptimisticTransaction } from '../src/core/rust-engine/optimistic-transaction.ts';
import { withAccessStore } from '../src/core/rust-engine/access-self-check.ts';

/** A stub engine whose store (read and write views alike) answers `checkScope(handle)` with `answer`. */
function engineAnswering(answer: () => Promise<unknown>): never {
  const brain = { checkScope: async () => answer() };
  return { storeFor: async () => ({ brain, readBrain: brain }) } as never;
}

const caught = async (p: Promise<unknown>): Promise<unknown> => { try { await p; return undefined; } catch (e) { return e; } };

describe('the last session check before a contended transaction gives up', () => {
  test('a refused session is the session\'s permission_denied', async () => {
    const engine = engineAnswering(() => Promise.reject(Object.assign(new Error('this credential cannot open a multi-user session on this brain'), { code: 'permission_denied' })));
    const error = await caught(refuseIfSessionLost(engine, '7'));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe('permission_denied');
  });

  test('a store fault reaches the caller as the mapped rust_store_unreadable error, as the transaction maps it', async () => {
    const engine = engineAnswering(() => Promise.reject(Object.assign(new Error('disk read failed'), { code: 'store_io' })));
    const error = await caught(refuseIfSessionLost(engine, '7'));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe('rust_store_unreadable');
    expect((error as OperationError).reason).toBe('store_io');
  });

  test('a check that answers after the transaction\'s deadline is the transaction deadline error, not contention', async () => {
    const engine = engineAnswering(() => new Promise((resolve) => setTimeout(resolve, 400)));
    const started = Date.now();
    const error = await caught(refuseIfSessionLost(engine, '7', Date.now() + 50));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe('timeout');
    expect((error as OperationError).reason).toBe('transaction_deadline');
    expect(Date.now() - started).toBeLessThan(300);
  });

  test('a live session passes, and no session handle skips the check', async () => {
    await refuseIfSessionLost(engineAnswering(() => Promise.resolve({})), '7');
    await refuseIfSessionLost(engineAnswering(() => Promise.reject(new Error('never asked'))), undefined);
  });
});

/**
 * A stub engine whose every transaction attempt loses its commit to a write conflict. `checkScope` is what the session's
 * store answers once the attempts run out; `begins` counts the attempts and `checks` the session checks.
 */
function contendedEngine(checkScope: () => Promise<unknown>): { engine: never; begins: () => number; checks: () => number } {
  let begins = 0;
  let checks = 0;
  const root = { checkScope: async () => { checks++; return checkScope(); } };
  class Pool { async shutdown(): Promise<void> {} }
  class Brain {
    async beginTransaction(): Promise<void> { begins++; }
    async transactionAge(): Promise<number> { return 1; }
    async commitTransaction(): Promise<never> { throw Object.assign(new Error('write conflict on key ab'), { code: 'write_conflict' }); }
    async rollbackTransaction(): Promise<void> {}
    async transactionConflicted(): Promise<boolean> { return false; }
    async clearWriteTrust(): Promise<void> {}
    async close(): Promise<void> {}
  }
  const engine = { storeFor: async () => ({ brain: root, readBrain: root }), addon: { Pool, Brain } };
  return { engine: engine as never, begins: () => begins, checks: () => checks };
}

const contextOf = { getStore: () => undefined, run: <R>(_scopes: unknown[], fn: () => R): R => fn() } as never;

describe('a session transaction that loses every run', () => {
  const inSession = <T>(fn: () => Promise<T>): Promise<T> => withAccessStore({ multiuser: true }, {}, fn, { server: true, scopeHandle: '7' });
  const refusal = () => Promise.reject(Object.assign(new Error('this credential cannot open a multi-user session on this brain'), { code: 'permission_denied' }));
  const runs = OPTIMISTIC_TRANSACTION_RETRIES + 1;

  test('a read-only one whose key was revoked is refused permission_denied at the cap, not reported as contention', async () => {
    const { engine, begins, checks } = contendedEngine(refusal);
    const error = await caught(inSession(() => runOptimisticTransaction(engine, { open: new Map() }, contextOf, { readOnly: true }, async () => undefined)));
    expect(begins()).toBe(runs);
    expect(checks()).toBe(1);
    expect((error as OperationError).code).toBe('permission_denied');
  });

  test('a write one whose key was revoked is refused permission_denied at the cap', async () => {
    const { engine, checks } = contendedEngine(refusal);
    const error = await caught(inSession(() => runOptimisticTransaction(engine, { open: new Map() }, contextOf, undefined, async () => undefined)));
    expect(checks()).toBe(1);
    expect((error as OperationError).code).toBe('permission_denied');
  });

  test('one with no session still reports contention, and asks nobody', async () => {
    const { engine, checks } = contendedEngine(refusal);
    const error = await caught(runOptimisticTransaction(engine, { open: new Map() }, contextOf, { readOnly: true }, async () => undefined));
    expect(checks()).toBe(0);
    expect((error as OperationError).code).toBe('revision_conflict');
  });
});
