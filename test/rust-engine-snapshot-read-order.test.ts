/**
 * The transaction settings members (`beginSnapshotRead`, `markTransactionReadOnly`) on the Rust arm and the SQL arms.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a transaction the store has aborted, each settings member answers as Postgres does: SQLSTATE `25P02`
 *    (`in_failed_sql_transaction`) with "current transaction is aborted, commands ignored until end of transaction
 *    block". A call after a query in the transaction (and a `readOnly` one) goes to the store, which orders it.
 *  - Regression: `beginSnapshotRead` without `readOnly` and `markTransactionReadOnly` were no-ops on Rust, so a read
 *    the SQL engines refuse (`SET TRANSACTION` after a query, a write after `SET TRANSACTION READ ONLY`) was served.
 *  - Why existing coverage misses it: an ordinary failed statement does not abort a Rust transaction (it is atomic per
 *    statement; only a panic or a failed undo does, rust/docs/store/transactions.md), so test/engine-parity cannot reach
 *    25P02 on the Rust arm. The query-order and read-only refusals are parity cases in
 *    test/engine-parity/transaction-settings.test.ts.
 *  - Seam: the Rust members take a fake store brain (the store's own refusal is pinned by the store's unit test
 *    `begin_snapshot_read_is_first_only_and_refuses_as_postgres_does`); the SQL arms are the real engines.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { RustEngine } from '../src/core/rust-engine.ts';
import { markTransactionReadOnly } from '../src/core/rust-engine/store-members/git-gap-census.ts';
import { beginSnapshotRead } from '../src/core/rust-engine/store-members/trust-tier-reads.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ABORTED = 'the transaction is aborted: a statement panicked or could not be undone; only a rollback can end it';
const POSTGRES_MESSAGE = 'current transaction is aborted, commands ignored until end of transaction block';
const aborted = () => Object.assign(new Error(ABORTED), { code: 'invalid_state' });

type Call = { method: string; args: unknown[] };
function inScope(failWith?: () => Error, ended = false) {
  const calls: Call[] = [];
  const record = (method: string) => async (...args: unknown[]) => { calls.push({ method, args }); if (failWith) throw failWith(); return null; };
  const brain = { beginSnapshotRead: record('beginSnapshotRead'), setTransactionReadOnly: record('setTransactionReadOnly') } as unknown as StoreBrain;
  const engine = { _txScope: { ended, brain } } as unknown as RustEngine;
  return { calls, engine, brain };
}

describe('the Rust settings members on a transaction the store has aborted', () => {
  // Value: protects=a caller's transaction settings on a Rust brain after a panic: Postgres's 25P02, never the store's raw invalid_state; fails_when=the store's aborted refusal is passed through unmapped, or the member swallows it; why_new=the parity harness cannot abort a Rust transaction without a panic; seam=fake store brain; no_claim=what the store does (its unit test)
  for (const [label, opts] of [['plain', undefined], ['readOnly', { readOnly: true }], ['readWrite', { readOnly: false }]] as const) {
    test(`beginSnapshotRead (${label}) answers 25P02 with Postgres's message`, async () => {
      const { engine, brain } = inScope(aborted);
      await expect(beginSnapshotRead.call(engine, brain, opts)).rejects.toMatchObject({ code: '25P02', message: POSTGRES_MESSAGE });
    });
  }

  test('markTransactionReadOnly answers 25P02 with Postgres\'s message', async () => {
    const { engine, brain } = inScope(aborted);
    await expect(markTransactionReadOnly.call(engine, brain)).rejects.toMatchObject({ code: '25P02', message: POSTGRES_MESSAGE });
  });

  // Value: protects=the other refusals of the settings members keep their own errors; fails_when=every store error becomes 25P02; why_new=the 25P02 mapping is local to the settings members; seam=fake store brain; no_claim=none
  test('another store refusal is not turned into 25P02', async () => {
    const other = () => Object.assign(new Error('boom'), { code: 'store_io' });
    const { engine, brain } = inScope(other);
    await expect(beginSnapshotRead.call(engine, brain)).rejects.toMatchObject({ code: 'rust_store_unreadable' });
    await expect(markTransactionReadOnly.call(engine, brain)).rejects.toMatchObject({ code: 'rust_store_unreadable' });
  });

  // Value: protects=the call reaching the store, which orders it: beginSnapshotRead goes to the store with or without readOnly; fails_when=a plain call returns early again; why_new=a plain call was a no-op; seam=fake store brain; no_claim=the store's ordering
  test('beginSnapshotRead sends the store its readOnly flag, plain or not; markTransactionReadOnly sends setTransactionReadOnly', async () => {
    const plain = inScope();
    await beginSnapshotRead.call(plain.engine, plain.brain);
    await beginSnapshotRead.call(plain.engine, plain.brain, { readOnly: true });
    expect(plain.calls).toEqual([{ method: 'beginSnapshotRead', args: [false] }, { method: 'beginSnapshotRead', args: [true] }]);
    const mark = inScope();
    await markTransactionReadOnly.call(mark.engine, mark.brain);
    expect(mark.calls).toEqual([{ method: 'setTransactionReadOnly', args: [] }]);
  });

  test('an ended transaction refuses as engine_closed; outside a transaction both do nothing and call no store', async () => {
    const ended = inScope(undefined, true);
    await expect(beginSnapshotRead.call(ended.engine, ended.brain)).rejects.toMatchObject({ code: 'engine_closed' });
    await expect(markTransactionReadOnly.call(ended.engine, ended.brain)).rejects.toMatchObject({ code: 'engine_closed' });
    const none = { _txScope: null } as unknown as RustEngine;
    await beginSnapshotRead.call(none, {} as StoreBrain, { readOnly: true });
    await markTransactionReadOnly.call(none, {} as StoreBrain);
    expect(ended.calls).toEqual([]);
  });
});

type SqlEngine = { transaction<T>(fn: (tx: any) => Promise<T>): Promise<T>; executeRaw(sql: string): Promise<unknown>; disconnect(): Promise<void> };

function sqlArm(name: string, open: () => Promise<{ engine: SqlEngine; close: () => Promise<void> }>, enabled = true) {
  describe.skipIf(!enabled)(`the SQL arm ${name}: the 25P02 the Rust members reproduce`, () => {
    let arm: { engine: SqlEngine; close: () => Promise<void> };
    beforeAll(async () => { arm = await open(); });
    afterAll(async () => { await arm?.close(); });

    // Value: protects=the shape the Rust members copy (code 25P02, Postgres's message) against what the SQL engines throw; fails_when=an engine words the aborted-transaction refusal differently; why_new=nothing else compares the Rust mapping with the engines' own error; seam=real engine, a failed statement then each settings member; no_claim=Rust reaching an aborted transaction
    for (const [label, run] of [
      ['beginSnapshotRead', (tx: any) => tx.beginSnapshotRead()],
      ['beginSnapshotRead({ readOnly: true })', (tx: any) => tx.beginSnapshotRead({ readOnly: true })],
      ['markTransactionReadOnly', (tx: any) => tx.markTransactionReadOnly()],
    ] as const) {
      test(`${label} after a failed statement throws 25P02 with Postgres's message`, async () => {
        let seen = null as { code?: string; message?: string } | null; // a cast, so tsc does not narrow seen to null across the callback that sets it
        // Postgres ends a transaction a statement failed in by rethrowing that statement's error; PGLite does not.
        await arm.engine.transaction(async (tx: any) => {
          try { await tx.executeRaw('SELECT * FROM no_such_table_for_25p02'); } catch { /* the failed statement is the setup */ }
          await run(tx).catch((error: { code?: string; message?: string }) => { seen = { code: error.code, message: error.message }; });
        }).catch(() => undefined);
        expect(seen).toEqual({ code: '25P02', message: POSTGRES_MESSAGE });
      });
    }
  });
}

sqlArm('PGLite', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  return { engine: engine as unknown as SqlEngine, close: () => engine.disconnect() };
});
sqlArm('Postgres', async () => {
  const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' });
  return { engine: engine as unknown as SqlEngine, close };
}, !!process.env.DATABASE_URL);
