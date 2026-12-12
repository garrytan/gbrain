/**
 * C1 journal parity: the receipt housekeeping pass (persistence/compaction-pass.ts `housekeepReceipts`) and the reads
 * it starts with, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * The compacted-reservation sweep (persistence/receipt-true-up.ts `sweepCompactedReservations`) walks the journal in
 * sequence order through `listReservationsAfter` and records how far it got.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the receipt target is the stored `persistence.housekeeping.receipt_target_bytes` as a whole number,
 *    the default (8 GiB) when unset, and an `invalid_params` refusal for any other text. `readStoredConfigValue` is the
 *    stored text of a key, null without a row.
 *  - Regression: on a Rust brain the target read sent raw SQL through `executeRaw`, which the Rust engine never
 *    serves, so housekeeping and doctor's capacity check refused.
 *  - Why existing coverage misses it: test/engine-landing-members-persistence.test.ts calls `readStoredConfigValue` on
 *    PGLite only, and no parity file calls the target read.
 *  - Seam: none. Real engines; config rows are written through `setConfig` and removed through `unsetConfig`.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { housekeepReceipts } from '../../src/core/persistence/compaction-pass.ts';
import { COMPACTED_SWEEP_KEY, sweepCompactedReservations } from '../../src/core/persistence/receipt-true-up.ts';
import { DEFAULT_RECEIPT_TARGET_BYTES, RECEIPT_RETENTION_KEY, RECEIPT_TARGET_KEY, readReceiptTargetBytes } from '../../src/core/persistence/limits.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** Admits one queued put_page outside a transaction, so the brain counter reserves 4096 terminal bytes. */
async function admitOne(engine: BrainEngine, requestId = 'b0000000-0000-4000-8000-00000000c1a1'): Promise<string> {
  const source = await engine.readSourceMembership('default');
  const keys = ['principal:local_cli:c1hk-writer', 'brain'];
  await engine.lockPersistenceCounters(keys);
  return (await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: 'c1hk-writer', requestId, operation: 'put_page', sourceId: 'default',
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'notes/c1hk-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: 'notes/c1hk-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'c1hk', admitterHostId: null, counterKeys: keys,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  })).id;
}

/** The error code a call rejects with, or 'resolved'. */
const rejection = (run: () => Promise<unknown>) => run().then(() => 'resolved', (error: unknown) => String((error as { code?: unknown }).code));

describe('engine parity: C1 journal receipt housekeeping', () => {
  parityTest('the receipt target is the stored whole number, the default when unset, and refused when malformed', {
    methods: ['readStoredConfigValue', 'setConfig', 'unsetConfig'],
    timeout: 60000,
  }, async engine => {
    const unset = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await strictly(() => readReceiptTargetBytes(engine)) };
    await engine.setConfig(RECEIPT_TARGET_KEY, '1048576');
    const set = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await strictly(() => readReceiptTargetBytes(engine)) };
    await engine.setConfig(RECEIPT_TARGET_KEY, '0');
    const off = await strictly(() => readReceiptTargetBytes(engine));
    await engine.setConfig(RECEIPT_TARGET_KEY, '12 GB');
    const malformed = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await rejection(() => readReceiptTargetBytes(engine)) };
    await engine.unsetConfig(RECEIPT_TARGET_KEY);
    const cleared = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await strictly(() => readReceiptTargetBytes(engine)) };
    const answers = { unset, set, off, malformed, cleared };
    expect(answers).toEqual({
      unset: { stored: null, target: DEFAULT_RECEIPT_TARGET_BYTES },
      set: { stored: '1048576', target: 1048576 },
      off: 0,
      malformed: { stored: '12 GB', target: 'invalid_params' },
      cleared: { stored: null, target: DEFAULT_RECEIPT_TARGET_BYTES },
    });
    return answers;
  });

  // Each pass stops before it lists candidates: with an explicit retention (the operator's), with the target 0 (off),
  // and while the reserved bytes are within the target. Every stop needs the target and the receipt budget reads.
  parityTest('receipt housekeeping keeps receipts under an explicit retention, a target of 0 and a budget within the target', {
    methods: ['readStoredConfigValue', 'readReceiptBudget', 'setConfig', 'unsetConfig', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async engine => {
    await admitOne(engine);
    const budget = await strictly(() => engine.readReceiptBudget(RECEIPT_RETENTION_KEY, 7));
    await engine.setConfig(RECEIPT_TARGET_KEY, '1');
    await engine.setConfig(RECEIPT_RETENTION_KEY, '90');
    const explicitRetention = await strictly(() => housekeepReceipts(engine));
    await engine.unsetConfig(RECEIPT_RETENTION_KEY);
    await engine.setConfig(RECEIPT_TARGET_KEY, '0');
    const targetOff = await strictly(() => housekeepReceipts(engine));
    await engine.setConfig(RECEIPT_TARGET_KEY, '1048576');
    const withinTarget = await strictly(() => housekeepReceipts(engine));
    const days = (Date.now() - Date.parse(budget.cutoff)) / 86_400_000;
    const answers = { budget: { retention: budget.retention, used: Number(budget.used), cutoffDays: Math.round(days) }, explicitRetention, targetOff, withinTarget };
    const kept = { compacted: 0, freed_bytes: 0, skipped_by_reason: {} };
    expect(answers).toEqual({ budget: { retention: null, used: 4096, cutoffDays: 7 }, explicitRetention: kept, targetOff: kept, withinTarget: kept });
    return answers;
  });

  // The sweep walks every request once, `scan` at a time, then records `done`; none is compacted, so it frees nothing.
  parityTest('the compacted-reservation sweep walks the journal in sequence order and then records done', {
    methods: ['listReservationsAfter', 'getConfig', 'setConfig', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async engine => {
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push(await admitOne(engine, `b0000000-0000-4000-8000-00000000c1b${n}`));
    const all = await strictly(() => engine.listReservationsAfter('0', 10));
    const base = BigInt(all[0]!.sequence);
    // Each window row as the position of its request among those admitted, its sequence past the first, and compacted.
    const shape = (rows: typeof all) => rows.map(r => ({ request: ids.indexOf(r.id), step: Number(BigInt(r.sequence) - base), compacted: r.compacted }));
    const windows = {
      all: shape(all),
      firstTwo: shape(await strictly(() => engine.listReservationsAfter('0', 2))),
      afterFirst: shape(await strictly(() => engine.listReservationsAfter(all[0]!.sequence, 10))),
      afterLast: shape(await strictly(() => engine.listReservationsAfter(all[2]!.sequence, 10))),
    };
    const cursor = async () => {
      const value = await engine.getConfig(COMPACTED_SWEEP_KEY);
      return value === null || value === 'done' ? value : Number(BigInt(value) - base);
    };
    const passes: Array<{ result: { freed_bytes: number; done: boolean }; cursor: number | string | null }> = [];
    for (let i = 0; i < 3; i++) passes.push({ result: await strictly(() => sweepCompactedReservations(engine, 2)), cursor: await cursor() });
    const answers = { windows, passes };
    expect(answers.windows.all.map(r => r.request)).toEqual([0, 1, 2]);
    expect(answers).toEqual({
      windows: {
        all: windows.all,
        firstTwo: windows.all.slice(0, 2),
        afterFirst: windows.all.slice(1),
        afterLast: [],
      },
      passes: [
        { result: { freed_bytes: 0, done: false }, cursor: windows.all[1]!.step },
        { result: { freed_bytes: 0, done: false }, cursor: windows.all[2]!.step },
        { result: { freed_bytes: 0, done: true }, cursor: 'done' },
      ],
    });
    expect(windows.all.every(r => r.compacted === false)).toBe(true);
    return answers;
  });

  // The window selects `sequence::text AS sequence`; it must order by the bigint column, not that text name, or
  // sequence 10 sorts before 2 and the sweep's cursor skips 2..9.
  parityTest('the reservation window lists 11 requests in numeric sequence order', {
    methods: ['listReservationsAfter', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async engine => {
    const ids: string[] = [];
    for (let n = 1; n <= 11; n++) ids.push(await admitOne(engine, `b0000000-0000-4000-8000-0000000c1d${n.toString(16).padStart(2, '0')}`));
    const all = await strictly(() => engine.listReservationsAfter('0', 20));
    const base = BigInt(all[0]!.sequence);
    const shape = (rows: typeof all) => rows.map(r => ({ request: ids.indexOf(r.id), step: Number(BigInt(r.sequence) - base) }));
    const windows = {
      all: shape(all),
      afterFirstThree: shape(await strictly(() => engine.listReservationsAfter(all[0]!.sequence, 3))),
      afterNinth: shape(await strictly(() => engine.listReservationsAfter(all[8]!.sequence, 20))),
    };
    const order = Array.from({ length: 11 }, (_, i) => i);
    expect(windows.all.map(r => r.request)).toEqual(order);
    expect(windows.all.every((r, i) => i === 0 || r.step > windows.all[i - 1]!.step)).toBe(true);
    expect(windows.afterFirstThree.map(r => r.request)).toEqual([1, 2, 3]);
    expect(windows.afterNinth.map(r => r.request)).toEqual([9, 10]);
    return windows;
  });
});

// Every read must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal housekeeping case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-housekeeping.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
