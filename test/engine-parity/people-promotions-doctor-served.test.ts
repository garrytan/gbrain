/**
 * BrainEngine parity: doctor's `people_promotions_pending` check answers on PGLite, Postgres and the Rust engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: doctor's wave check `people_promotions_pending` reads the promote receipts through the typed members
 *    (listPendingPeoplePromotions, with insertPeoplePromotionReceipt and patchPeoplePromotionReceipt to set them up),
 *    and gives the same result on every engine: ok on a brain with no unsettled promote, a warning that names the
 *    oldest unsettled receipt otherwise, and ok again when the scope names another source.
 *  - Regression: a Rust engine that refuses the receipt reads (a member classed persistence_journal that the store stops
 *    serving, or a check that goes back to raw SQL). Doctor's wave runner turns any throw into an "unknown" finding, and
 *    a plain parityTest counts a typed refusal as a stopped case, so both would pass. Here every call goes through
 *    `served`, the runner's state must be ok or finding (never unknown), and the closing check pins that each member
 *    was reached on each arm.
 *  - Why existing coverage misses it: people-promotion-receipts.test.ts is a plain parityTest; on Rust a refusal of
 *    every member there ends the case as "refused", which the harness accepts.
 *  - Seam: none. Receipts are written with the typed members.
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runWaveChecks } from '../../src/commands/doctor/wave-checks.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt', 'listPendingPeoplePromotions'];

afterAll(() => {
  for (const backend of selected()) for (const name of MEMBERS) expect(reached.has(`${backend}:${name}`), `${backend}:${name} not reached`).toBe(true);
});

async function served<T>(backend: string, name: string, call: () => Promise<T>): Promise<T> {
  try {
    const result = await call();
    reached.add(`${backend}:${name}`);
    return result;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

const IDS = new Set(['people_promotions_pending']);

/** Doctor's wave runner for this one check; the row keeps what an operator reads, not the clock. */
async function doctorRow(engine: BrainEngine, backend: string, sourceIds?: string[]) {
  const [finding] = await served(backend, 'listPendingPeoplePromotions', () => runWaveChecks(engine, { ids: IDS, sourceIds }));
  const receipts = (finding!.check.details?.receipts as Array<Record<string, unknown>> | undefined)
    ?.map(({ updated_at: _clock, ...rest }) => rest);
  return { state: finding!.state, status: finding!.check.status, message: finding!.check.message, pending: finding!.check.details?.pending, receipts };
}

const receipt = (id: string, candidate: string) => ({ id, source_id: 'default', source_incarnation: 'inc', candidate_id: candidate,
  digest: `digest-${candidate}`, mode: 'create' as const, target_slug: `people/${candidate}`, plan: { moves: [] } });

describe('engine parity: doctor people_promotions_pending is served', () => {
  parityTest('doctor reads the promote receipts on every engine: ok, then the unsettled one, then ok for another source', {
    methods: ['insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt', 'listPendingPeoplePromotions'], timeout: 60000,
  }, async (engine: BrainEngine, backend) => {
    const empty = await doctorRow(engine, backend);
    expect(empty.state).toBe('ok');
    expect(await served(backend, 'insertPeoplePromotionReceipt', () => engine.insertPeoplePromotionReceipt(receipt('receipt-a', 'cand-a')))).toBe(true);
    await served(backend, 'patchPeoplePromotionReceipt', () => engine.patchPeoplePromotionReceipt('receipt-a', { step: 'moves' }));
    const pending = await doctorRow(engine, backend);
    expect([pending.state, pending.status, pending.pending]).toEqual(['finding', 'warn', 1]);
    expect(pending.message).toContain('receipt receipt-a, step moves');
    expect(pending.message).not.toContain('people/cand-a');
    const elsewhere = await doctorRow(engine, backend, ['other-source']);
    expect([elsewhere.state, elsewhere.pending]).toEqual(['ok', 0]);
    await served(backend, 'patchPeoplePromotionReceipt', () => engine.patchPeoplePromotionReceipt('receipt-a', { state: 'committed', step: 'done' }));
    const settled = await doctorRow(engine, backend);
    expect(settled.state).toBe('ok');
    return { empty, pending, elsewhere, settled };
  });
});
