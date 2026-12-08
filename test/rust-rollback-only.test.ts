/** Rollback-only reads close one attempt without commit validation, age reads, or a conflict probe. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { expect, test } from 'bun:test';
import { runOptimisticTransaction, withRollbackOnly } from '../src/core/rust-engine/optimistic-transaction.ts';
import type { RustEngine, RustTransactionScope } from '../src/core/rust-engine.ts';

for (const fails of [false, true]) {
  test(`rollback-only ${fails ? 'failure' : 'success'} opens once, rolls back once, and never probes or commits`, async () => {
    const calls: string[] = [];
    class Pool { async shutdown() { calls.push('shutdown'); } }
    class Brain {
      async clearWriteTrust() {}
      async close() {}
      async beginTransaction() { calls.push('begin'); }
      async rollbackTransaction() { calls.push('rollback'); }
      async commitTransaction() { calls.push('commit'); }
      async transactionConflicted() { calls.push('probe'); return true; }
      async transactionAge() { calls.push('age'); return 1; }
    }
    const engine = { storeFor: async () => ({ brain: {} }), addon: { Pool, Brain } } as unknown as RustEngine;
    const failure = Object.assign(new Error('write conflict'), { code: 'write_conflict' });
    const out = runOptimisticTransaction(engine, { open: new Map() }, new AsyncLocalStorage<RustTransactionScope[]>(),
      withRollbackOnly(undefined), async () => { calls.push('callback'); if (fails) throw failure; return 42; });
    if (fails) await expect(out).rejects.toBe(failure);
    else expect(await out).toBe(42);
    expect(calls).toEqual(['begin', 'callback', 'rollback', 'shutdown']);
  });
}
