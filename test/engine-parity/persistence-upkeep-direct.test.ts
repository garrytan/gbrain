/**
 * Contract: upkeep reads and missing-target writes match SQL; managed persistence stays held by default.
 * Regression: Rust has no raw SQL route. A named store facade must keep its production hold.
 * The capability lift affects only the disposable test instance.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = 'c0000000-0000-4000-8000-000000000001';
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
async function fixtureStore(engine: BrainEngine, backend: string) {
  if (backend === 'rust') {
    const rust = engine as RustEngine;
    const held = await rust.persistenceUpkeepStore();
    await expect(held.renewHeldEffectClaim(99999, id)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    // The hold covers every statement but the re-arm pair, which any brain's effect pass runs, the
    // preparation-attempt floor, which any brain's consumer runs on a preparation past its ceiling, and the source-scan
    // cursor, the recovery check and the skipped-target write, which any brain's effect pass and recordFailure run.
    const exempt = ['lockRearmableEffects', 'rearmEffect', 'floorPreparationAttempts', 'nextScanSlug', 'effectRecovering', 'recordSkippedTarget'];
    const refused: string[] = [];
    for (const [key, method] of Object.entries(held)) {
      if (exempt.includes(key)) continue;
      await (method as () => Promise<unknown>)().then(() => undefined, (error: { code?: string }) => { if (error.code === 'engine_capability_missing') refused.push(key); });
    }
    expect(refused).toEqual(Object.keys(held).filter(key => !exempt.includes(key)));
    await held.floorPreparationAttempts(id, 3).catch((error: Error) => { throw new Error(`the floor is held: ${error.message}`); });
    // A refusal here must fail the case, not stop it as a typed refusal.
    const rearm = await held.lockRearmableEffects([id], 'missing').catch((error: Error) => { throw new Error(`the re-arm pair is held: ${error.message}`); });
    expect(rearm).toEqual([]);
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  }
  return engine.persistenceUpkeepStore();
}
parityTest('journal upkeep missing targets have no effects or invented receipts', {
  methods: ['persistenceUpkeepStore'],
}, async (engine, backend) => {
  if (backend === 'rust') return refusal(async () => (await engine.persistenceUpkeepStore()).renewHeldEffectClaim(99999, id));
  const store = await fixtureStore(engine, backend);
  const rows = {
    receipt: await store.lockCompactionReceipt(id, null), unfinished: await store.hasUnfinishedEffect(id),
    newest: await store.newestSyncReceiptId(id), bytes: await store.requestEffectBytes(id),
    rearm: await store.lockRearmableEffects([id], 'missing'), renewed: await store.renewHeldEffectClaim(99999, id),
    charged: await store.chargePreparationAttempt(id, id), recovering: await store.effectRecovering(99999),
    owned: await store.listOwnedBoundSources(id), health: await store.readHealthFacts([]),
  };
  expect(rows).toEqual({ receipt: null, unfinished: false, newest: null, bytes: '0', rearm: [], renewed: false,
    charged: null, recovering: null, owned: [], health: [] });
  await store.markReceiptCompacted(id, 0);
  await store.releaseTerminalBytes(['missing'], 10);
  await store.rearmEffect(99999, '{}');
  await store.floorPreparationAttempts(id, 3);
  await store.recordSkippedTarget(99999, id, '[{"slug":"notes/missing"}]', 3);
  return rows;
});
parityTest('journal upkeep scan is ordered and source filtered', {
  methods: ['persistenceUpkeepStore', 'putPage'],
}, async (engine, backend) => {
  const store = await fixtureStore(engine, backend);
  await engine.putPage('notes/z', { type: 'note', title: 'Z', compiled_truth: 'Z', timeline: '' });
  await engine.putPage('notes/ä', { type: 'note', title: 'A umlaut', compiled_truth: 'A umlaut', timeline: '' });
  const first = await store.nextScanSlug('default', null);
  const second = await store.nextScanSlug('default', first);
  const end = await store.nextScanSlug('default', second);
  const other = await store.nextScanSlug('missing', null);
  expect([first, second, end, other]).toEqual(['notes/z', 'notes/ä', null, null]);
  return [first, second, end, other];
});
