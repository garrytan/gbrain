/**
 * BrainEngine parity — the three locking reads inside a read-only transaction: `readSourceState` with `lock: 'share'`
 * (engine-sql/write-misc.ts), `readConfigForUpdate` (engine-sql/part7b-7375-t.ts) and `readForgetTarget` with `lock: true`
 * (engine-sql/memory-mutation-reads.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the SQL engines issue SELECT ... FOR SHARE or SELECT ... FOR UPDATE, which Postgres refuses in a READ ONLY
 *    transaction with SQLSTATE 25006 and `cannot execute SELECT FOR SHARE|UPDATE in a read-only transaction`, for a row
 *    that exists and for one that does not. Without the lock the same read answers in a read-only transaction, and with
 *    the lock it answers in a read-write one.
 *  - Regression: the Rust adapters ran the plain read (readSourceState ignored `lock`, readConfigForUpdate was getConfig,
 *    readForgetTarget dropped `lock`), so a read-only transaction answered a row or null where the SQL engines refuse.
 *  - Why existing coverage misses it: part7b-7375-t.test.ts and the forget tests call these reads only in read-write
 *    transactions; part7b-review-a-reads.test.ts checks the read-only refusal for lockFactRows only.
 *  - Seam: none; typed methods only. PGLite's `transaction` ignores `{ readOnly }`, so there the mode is set with SQL
 *    inside the transaction, as in part7b-review-a-reads.test.ts. Each read compares the whole settled outcome.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

const outcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};

/** Runs `read` inside a read-only transaction on every arm. */
const readOnly = <T>(b: string, e: BrainEngine, read: (tx: BrainEngine) => Promise<T>) => outcome(() => b === 'pglite'
  ? e.transaction(async tx => { await tx.executeRaw('SET TRANSACTION READ ONLY'); return read(tx); })
  : e.transaction(tx => read(tx), { readOnly: true }));

const refusal = (lock: 'SHARE' | 'UPDATE') => ({ code: '25006', message: `cannot execute SELECT FOR ${lock} in a read-only transaction` });

const forget = (id: number, lock: boolean) => ({ id, sourceId: 'default', worldOnly: false, remoteFloor: false, lock, ownPage: null });

parityTest('a locking read inside a read-only transaction refuses with 25006 as SELECT FOR SHARE or FOR UPDATE does, for a present and a missing row', { methods: ['readSourceState', 'readConfigForUpdate', 'readForgetTarget', 'setConfig', 'transaction'] }, async (e, b) => {
  await e.setConfig('locking-reads.present', 'value');
  const out = {
    sourceShare: await readOnly(b, e, tx => tx.readSourceState('default', { lock: 'share' })),
    sourceShareMissing: await readOnly(b, e, tx => tx.readSourceState('missing-source', { lock: 'share' })),
    configForUpdate: await readOnly(b, e, tx => tx.readConfigForUpdate('locking-reads.present')),
    configForUpdateMissing: await readOnly(b, e, tx => tx.readConfigForUpdate('locking-reads.missing')),
    forgetForUpdateMissing: await readOnly(b, e, tx => tx.readForgetTarget(forget(1_000_000, true))),
  };
  expect(out).toEqual({
    sourceShare: refusal('SHARE'),
    sourceShareMissing: refusal('SHARE'),
    configForUpdate: refusal('UPDATE'),
    configForUpdateMissing: refusal('UPDATE'),
    forgetForUpdateMissing: refusal('UPDATE'),
  });
  return out;
});

parityTest('without the lock the same reads answer in a read-only transaction, and with it they answer in a read-write one', { methods: ['readSourceState', 'readConfigForUpdate', 'readForgetTarget', 'setConfig', 'transaction'] }, async (e, b) => {
  await e.setConfig('locking-reads.present', 'value');
  const plainSource = await readOnly(b, e, tx => tx.readSourceState('default'));
  const plainForget = await readOnly(b, e, tx => tx.readForgetTarget(forget(1_000_000, false)));
  const writing = await outcome(() => e.transaction(async tx => ({
    source: (await tx.readSourceState('default', { lock: 'share' }))?.archived ?? null,
    missingSource: await tx.readSourceState('missing-source', { lock: 'share' }),
    config: await tx.readConfigForUpdate('locking-reads.present'),
    missingConfig: await tx.readConfigForUpdate('locking-reads.missing'),
    forget: await tx.readForgetTarget(forget(1_000_000, true)),
  })));
  const out = { plainSource: 'value' in plainSource ? { archived: (plainSource.value as { archived: boolean } | null)?.archived ?? null } : plainSource, plainForget, writing };
  expect(out).toEqual({
    plainSource: { archived: false },
    plainForget: { value: null },
    writing: { value: { source: false, missingSource: null, config: 'value', missingConfig: null, forget: null } },
  });
  return out;
});
