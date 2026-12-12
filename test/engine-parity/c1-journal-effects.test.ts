/**
 * C1 journal parity: the effect worker's end-of-pass re-arm probe and re-arm (persistence/effect-journal.ts
 * `hasRearmableTargets`, `rearmWithheldTargets`), which every effect pass of a `remember` or `put_pages` write runs for the requests it touched, on every arm (PGLite
 * always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `hasRearmableTargets` is true only when one of the requests has a queued or failed, unclaimed Git or
 *    embedding effect with no recovery that parked a target under `withdrawal_mirror_failed`, and the request's
 *    withdrawal mirror has committed. It is false for no request ids, an unknown id, an effect that parked nothing, a
 *    target parked under another code, and a parked target whose mirror has not committed (still claimed, or failed
 *    so the Git effect parked its target while the mirror never committed). `rearmWithheldTargets` queues each such
 *    effect again in the caller's transaction: it drops the targets parked under the mirror code, keeps the others,
 *    and returns how many effects it re-armed; a second call re-arms none.
 *  - Regression: on a Rust brain the helper sent raw SQL through `executeRaw`, which the Rust engine never serves, so
 *    the effect pass that settles a write refused at its re-arm probe and at its re-arm.
 *  - Why existing coverage misses it: test/helpers/effect-settle-scenarios.ts runs the helper on PGLite and Postgres
 *    only, and no parity file calls it.
 *  - Seam: none. Real engines; effects are seeded and settled through the typed journal members the worker uses.
 *    Generated ids and times are left out.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hasRearmableTargets, rearmWithheldTargets } from '../../src/core/persistence/effect-journal.ts';
import { WITHHELD_BY_MIRROR } from '../../src/core/persistence/effect-model.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const WRITER = 'a0000000-0000-4000-8000-0000000000c1';
const KEYS = [`principal:local_cli:${WRITER}`, 'brain'];
const HOST = 'c1000000-0000-4000-8000-0000000000c1';
const TOKEN = 'b1000000-0000-4000-8000-0000000000c1';
const UNKNOWN = 'b0000000-0000-4000-8000-0000000000cf';
const TARGETS = [{ slug: 'people/alice-example', page_id: 1, revision: 'e0000000-0000-4000-8000-0000000000e1' }];

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** Admits one queued remember request for the local writer; returns its id. */
async function admit(engine: BrainEngine, requestId: string): Promise<string> {
  const source = await engine.readSourceMembership('default');
  await engine.lockPersistenceCounters(KEYS);
  return (await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'remember', sourceId: 'default',
    sourceIncarnation: source!.incarnation, pageId: null, slug: 'people/alice-example', worktreeId: null, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind: 'remember', slug: 'people/alice-example' }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  })).id;
}

type Claimed = { id: string | number; kind: string; data: Record<string, unknown> | null };

/**
 * Settles every claimable effect of the request in claim order: the withdrawal mirror commits when `mirror` is
 * 'commit', fails when it is 'fail' (the Git effect is then claimable while the mirror never committed), and stays
 * claimed when it is 'hold'. The Git effect parks its target under `code` (or parks nothing when `code` is null), and
 * an embedding effect commits. Returns the kinds in the order they settled.
 */
async function settle(engine: BrainEngine, opts: { mirror: 'commit' | 'hold' | 'fail'; code: string | null; also?: string }): Promise<string[]> {
  const order: string[] = [];
  for (let i = 0; i < 5; i++) {
    const next = await engine.selectClaimableEffect<Claimed>(HOST, []);
    if (!next) break;
    const claimed = await engine.stampEffectClaim<Claimed>({ id: next.id, token: TOKEN, ownerJson: '{}' });
    if (!claimed) break;
    order.push(claimed.kind);
    if (claimed.kind === 'withdrawal-mirror' && opts.mirror === 'hold') break;
    if (claimed.kind === 'withdrawal-mirror' && opts.mirror === 'fail') {
      await engine.failEffectRow({ id: claimed.id, token: TOKEN, reason: 'mirror_failed' });
      continue;
    }
    if (claimed.kind === 'git' && opts.code) {
      const parked = [{ slug: TARGETS[0]!.slug, error_code: opts.code }, ...(opts.also ? [{ slug: 'people/charlie-example', error_code: opts.also }] : [])];
      await engine.parkEffectRow({ id: claimed.id, token: TOKEN, dataJson: JSON.stringify({ ...(claimed.data ?? {}), parked }) });
    } else {
      await engine.completeEffectRow({ id: claimed.id, token: TOKEN, outcomeJson: '{}' });
    }
  }
  return order;
}

describe('engine parity: C1 journal effect worker probes', () => {
  parityTest('hasRearmableTargets is true only for a target parked under the mirror code once the mirror committed', {
    methods: ['hasRearmableTargets', 'insertWithdrawalEffects', 'transaction', 'selectClaimableEffect', 'stampEffectClaim', 'parkEffectRow',
      'completeEffectRow', 'failEffectRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async engine => {
    const probe = (ids: readonly string[]) => strictly(() => hasRearmableTargets(engine, ids));
    const seed = async (requestId: string) => {
      const id = await admit(engine, requestId);
      await engine.transaction(tx => tx.insertWithdrawalEffects({ requestId: id, sourceId: 'default', targets: TARGETS }));
      return id;
    };
    const parkedNothing = await seed('b0000000-0000-4000-8000-0000000000c1');
    const settledNothing = await settle(engine, { mirror: 'commit', code: null });
    const otherCode = await seed('b0000000-0000-4000-8000-0000000000c2');
    const settledOther = await settle(engine, { mirror: 'commit', code: 'git_busy' });
    const withheld = await seed('b0000000-0000-4000-8000-0000000000c3');
    const settledWithheld = await settle(engine, { mirror: 'commit', code: WITHHELD_BY_MIRROR });
    const answers = {
      settled: { nothing: settledNothing, other: settledOther, withheld: settledWithheld },
      none: await probe([]),
      unknown: await probe([UNKNOWN]),
      parkedNothing: await probe([parkedNothing]),
      otherCode: await probe([otherCode]),
      withheld: await probe([withheld]),
      withheldAmongOthers: await probe([UNKNOWN, parkedNothing, withheld, withheld]),
      held: false as boolean,
      uncommittedMirror: false as boolean,
    };
    // A target parked under the mirror code while the request's mirror is still claimed does not re-arm.
    const held = await seed('b0000000-0000-4000-8000-0000000000c4');
    const heldOrder = await settle(engine, { mirror: 'hold', code: WITHHELD_BY_MIRROR });
    answers.held = await probe([held]);
    // A target parked under the mirror code while the request's mirror failed (never committed) does not re-arm: the
    // only case where the committed-mirror condition alone decides the answer.
    const failedMirror = await seed('b0000000-0000-4000-8000-0000000000c5');
    const failedOrder = await settle(engine, { mirror: 'fail', code: WITHHELD_BY_MIRROR });
    answers.uncommittedMirror = await probe([failedMirror]);
    // The member itself answers for the code it is asked about.
    const direct = { mirrorCode: await engine.hasRearmableTargets([withheld], WITHHELD_BY_MIRROR), otherCode: await engine.hasRearmableTargets([withheld], 'git_busy') };
    expect(direct).toEqual({ mirrorCode: true, otherCode: false });
    expect(heldOrder).toEqual(['withdrawal-mirror']);
    expect(failedOrder).toEqual(['withdrawal-mirror', 'git', 'embedding']);
    expect(answers).toMatchObject({ none: false, unknown: false, parkedNothing: false, otherCode: false, withheld: true, withheldAmongOthers: true, held: false,
      uncommittedMirror: false });
    expect(answers.settled.withheld).toContain('git');
    return { ...answers, heldOrder, failedOrder, direct };
  });

  parityTest('rearmWithheldTargets queues the withheld targets again in the caller transaction and keeps the other parks', {
    methods: ['persistenceUpkeepStore', 'hasRearmableTargets', 'insertWithdrawalEffects', 'transaction', 'selectClaimableEffect', 'stampEffectClaim',
      'parkEffectRow', 'completeEffectRow', 'readSourceMembership', 'lockPersistenceCounters', 'insertWriteRequest'],
    timeout: 60000,
  }, async engine => {
    const rearm = (ids: readonly string[]) => strictly(() => engine.transaction(tx => rearmWithheldTargets(tx, ids)));
    const seed = async (requestId: string) => {
      const id = await admit(engine, requestId);
      await engine.transaction(tx => tx.insertWithdrawalEffects({ requestId: id, sourceId: 'default', targets: TARGETS }));
      return id;
    };
    const withheld = await seed('b0000000-0000-4000-8000-0000000000d1');
    const settled = await settle(engine, { mirror: 'commit', code: WITHHELD_BY_MIRROR, also: 'git_busy' });
    const none = await rearm([]);
    const unknown = await rearm([UNKNOWN]);
    const first = await rearm([UNKNOWN, withheld, withheld]);
    const second = await rearm([withheld]);
    const after = await strictly(() => hasRearmableTargets(engine, [withheld]));
    // The re-armed Git effect is claimable again, with only the other park left on it.
    const next = await engine.selectClaimableEffect<Claimed>(HOST, []);
    const reclaimed = next ? await engine.stampEffectClaim<Claimed>({ id: next.id, token: 'b1000000-0000-4000-8000-0000000000d2', ownerJson: '{}' }) : null;
    const answers = { settled, none, unknown, first, second, after, reclaimed: reclaimed ? { kind: reclaimed.kind, data: reclaimed.data } : null };
    expect(answers).toMatchObject({ none: 0, unknown: 0, first: 1, second: 0, after: false, reclaimed: { kind: 'git' } });
    expect((reclaimed!.data as { parked?: unknown }).parked).toEqual([{ slug: 'people/charlie-example', error_code: 'git_busy' }]);
    return answers;
  });
});

// Every probe must run on the Rust store: a refusal in any of them fails here and in the cases.
test('the Rust arm compares every C1 journal effect case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-effects.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
