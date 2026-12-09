/**
 * Contract: readLedgerSource returns real native source/coverage/purge data, and batch probes report stored mode
 * and switch the transaction's planner setting in call order. A refusal is a failure, not parity coverage.
 * Regression: the native method exists but RustEngine still refuses it; separate read/set wrappers can race.
 * Fixtures alone use native append/mode methods on Rust (their public adapters remain held), SQL equivalents on
 * SQL engines. Every observation calls the public member and asserts its returned value; no C1 operation is run.
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { LedgerSource } from '../../src/core/engine-sql/belief.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { COVERAGE_KEY } from '../../src/core/belief/keys.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Do not let the parity harness treat an early typed refusal as a passing implementation test.
async function actual<T>(answer: Promise<T>): Promise<T> {
  try { return await answer; }
  catch (cause) { throw new Error('A real ledger-source result is required; refusal is not coverage', { cause }); }
}
function view(row: LedgerSource | null) {
  if (!row) return null;
  expect(row.incarnation).toMatch(UUID);
  return { ...row, incarnation: 'source-incarnation' };
}
const plain = { incarnation: 'source-incarnation', purgeEpoch: 0, coverage: null, purgesPossible: false };

async function coverage(engine: BrainEngine, backend: ParityBackend, eventType: string) {
  const source = backend === 'rust'
    ? await (engine as unknown as RustEngine).openStore('readLedgerSource').brain.readLedgerSource('default')
    : await actual(engine.readLedgerSource('default'));
  const row: BeliefEventInsertRow = {
    event_key: randomUUID().replaceAll('-', ''), source_id: 'default', source_incarnation: source!.incarnation,
    page_lifetime: null, slug: '', subject_kind: 'coverage', subject_key: COVERAGE_KEY, event_type: eventType,
    origin: 'live', trust_tier: 'operator_curated', writer_tier: null, tier_basis: 'row', visibility: 'world',
    publication_id: randomUUID(), ord: 0, source_time: null, valid_from: null, valid_until: null,
    value: '{}', value_hash: null, prior_hash: null, state_hash: 'fixture', cause: '{}', claim_fp: null,
    purged: false, redacted_fields: null,
  };
  const inserted = backend === 'rust'
    ? await (engine as unknown as RustEngine).openStore('readLedgerSource').brain.insertBeliefEvents([row])
    : await engine.insertBeliefEvents([row]);
  expect(inserted).toBe(1);
}
async function mode(engine: BrainEngine, backend: ParityBackend, enabled: boolean) {
  if (backend === 'rust') {
    await (engine as unknown as RustEngine).openStore('readLedgerSource').brain.setBrainEnabled(enabled);
  } else await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [enabled]);
}

parityTest('ledger source returns plain and explicit batch-false data and null for unknown sources', {
  methods: ['readLedgerSource'],
}, async engine => {
  const implicit = view(await actual(engine.readLedgerSource('default')));
  const explicit = view(await actual(engine.readLedgerSource('default', { batch: false })));
  const missing = await actual(engine.readLedgerSource('missing', { batch: false }));
  expect(implicit).toEqual(plain);
  expect(explicit).toEqual(plain);
  expect(missing).toBeNull();
  return { implicit, explicit, missing };
});

parityTest('ledger source batch probes return actual stored managed mode inside and outside transactions', {
  methods: ['readLedgerSource', 'transaction', 'readTransactionSettings'],
}, async (engine, backend) => {
  await mode(engine, backend, true);
  const root = view(await actual(engine.readLedgerSource('default', { batch: true })));
  const inside = await engine.transaction(async tx => {
    const missing = await actual(tx.readLedgerSource('missing', { batch: true }));
    const row = view(await actual(tx.readLedgerSource('default', { batch: true })));
    const setting = await tx.readTransactionSettings(['plan_cache_mode']);
    return { missing, row, setting };
  });
  const expected = { ...plain, managedRows: [{ enabled: true }], planModePrev: 'auto' };
  expect(root).toEqual(expected);
  expect(inside).toEqual({ missing: null, row: expected, setting: ['auto'] });
  await mode(engine, backend, false);
  const off = view(await actual(engine.readLedgerSource('default', { batch: true })));
  expect(off).toEqual({ ...expected, managedRows: [{ enabled: false }] });
  return { root, inside, off };
});

parityTest('ledger source coverage start switches only batch probes and stopped coverage preserves the prior mode', {
  methods: ['readLedgerSource', 'transaction', 'applyTransactionSettings', 'readTransactionSettings'],
}, async (engine, backend) => {
  await coverage(engine, backend, 'coverage.started');
  const started = await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['plan_cache_mode'], ['force_custom_plan']);
    const noBatch = view(await actual(tx.readLedgerSource('default', { batch: false })));
    const before = await tx.readTransactionSettings(['plan_cache_mode']);
    const batch = view(await actual(tx.readLedgerSource('default', { batch: true })));
    const after = await tx.readTransactionSettings(['plan_cache_mode']);
    return { noBatch, before, batch, after };
  });
  expect(started).toEqual({ noBatch: { ...plain, coverage: 'coverage.started' }, before: ['force_custom_plan'],
    batch: { ...plain, coverage: 'coverage.started', managedRows: [{ enabled: false }], planModePrev: 'force_custom_plan' },
    after: ['force_generic_plan'] });
  await coverage(engine, backend, 'coverage.stopped');
  await coverage(engine, backend, 'coverage.restored'); // restored is not a new coverage state.
  const stopped = await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['plan_cache_mode'], ['force_custom_plan']);
    const row = view(await actual(tx.readLedgerSource('default', { batch: true })));
    return { row, after: await tx.readTransactionSettings(['plan_cache_mode']) };
  });
  expect(stopped).toEqual({ row: { ...plain, coverage: 'coverage.stopped', managedRows: [{ enabled: false }],
    planModePrev: 'force_custom_plan' }, after: ['force_custom_plan'] });
  return { started, stopped };
});

parityTest('ledger source concurrent probes and explicit setting calls preserve submission order', {
  methods: ['readLedgerSource', 'transaction', 'applyTransactionSettings', 'readTransactionSettings'],
}, async (engine, backend) => {
  await coverage(engine, backend, 'coverage.started');
  const result = await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['plan_cache_mode'], ['force_custom_plan']);
    const first = actual(tx.readLedgerSource('default', { batch: true }));
    const second = actual(tx.readLedgerSource('default', { batch: true }));
    const reset = tx.applyTransactionSettings(['plan_cache_mode'], ['auto']);
    const third = actual(tx.readLedgerSource('default', { batch: true }));
    const after = tx.readTransactionSettings(['plan_cache_mode']);
    const [a, b, , c, setting] = await Promise.all([first, second, reset, third, after]);
    return { previous: [a!.planModePrev, b!.planModePrev, c!.planModePrev], setting };
  });
  expect(result).toEqual({ previous: ['force_custom_plan', 'force_generic_plan', 'auto'], setting: ['force_generic_plan'] });
  return result;
});

parityTest('ledger source is source-filtered and batch settings roll back with a nested savepoint', {
  methods: ['readLedgerSource', 'transaction', 'applyTransactionSettings', 'readTransactionSettings'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  await coverage(engine, backend, 'coverage.started');
  const result = await engine.transaction(async tx => {
    await tx.applyTransactionSettings(['plan_cache_mode'], ['force_custom_plan']);
    const other = view(await actual(tx.readLedgerSource('other', { batch: true })));
    let captured: string | undefined;
    await expect(tx.transaction(async inner => {
      const row = await actual(inner.readLedgerSource('default', { batch: true }));
      captured = row!.planModePrev;
      expect(await inner.readTransactionSettings(['plan_cache_mode'])).toEqual(['force_generic_plan']);
      throw new Error('rollback fixture');
    })).rejects.toThrow('rollback fixture');
    return { other, captured, after: await tx.readTransactionSettings(['plan_cache_mode']) };
  });
  expect(result).toEqual({ other: { ...plain, managedRows: [{ enabled: false }], planModePrev: 'force_custom_plan' },
    captured: 'force_custom_plan', after: ['force_custom_plan'] });
  return result;
});
