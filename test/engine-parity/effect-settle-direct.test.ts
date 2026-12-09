/** Contract: a claimed effect is picked by the claim read, then settles once under its token as advanced, retried, requeued or parked, and the mirror gate read lists only unsettled withdrawal mirrors. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const host = 'c1000000-0000-4000-8000-000000000001';
const requestId = 'a1000000-0000-4000-8000-000000000011';
const token = 'b1000000-0000-4000-8000-000000000011';
const otherToken = 'b1000000-0000-4000-8000-000000000012';

/** One request with one withdrawal-mirror effect, queued and due; returns the request and effect ids. */
async function seedEffect(engine: BrainEngine, backend: ParityBackend): Promise<{ request: string; effect: string }> {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as unknown as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-effect-settle']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-effect-settle']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: requestId, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-effect-settle'], items: [{
      requestId, pageId: null, slug: 'notes/settle', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  await engine.insertRemirrorEffects(row.id, 'default', {});
  const claimable = await engine.selectClaimableEffect<{ id: string | number; request_id: string }>(host, []);
  expect(claimable).not.toBeNull();
  return { request: row.id, effect: String(claimable!.id) };
}

/** The state and error code of the request's withdrawal-mirror effect (the one the claim read picks first). */
async function effectStates(engine: BrainEngine, request: string): Promise<Array<{ state: string; error_code: string | null }>> {
  const rows = await engine.readRemirrorEffects(request);
  return rows.filter(r => r.kind === 'withdrawal-mirror').map(r => ({ state: r.state, error_code: r.error_code ?? null }));
}

parityTest('the claim read finds a due queued effect, and a claimed effect leaves it until released', {
  methods: ['selectClaimableEffect', 'stampEffectClaim', 'insertWriteRequestGroup', 'insertRemirrorEffects'],
  timeout: 60000,
}, async (engine, backend) => {
  const { effect } = await seedEffect(engine, backend);
  const claimed = await engine.stampEffectClaim({ id: effect, token, ownerJson: '{"token":"x"}' });
  expect(claimed?.state).toBe('running');
  const afterClaim = await engine.selectClaimableEffect(host, []);
  expect(afterClaim).toBeNull();
  const nothingForOthers = await engine.selectClaimableEffect('c1000000-0000-4000-8000-000000000002', ['1:n:s']);
  expect(nothingForOthers).toBeNull();
  return { claimedState: claimed!.state, afterClaim: afterClaim === null };
});

parityTest('retry requeues the claimed effect with the reason and a wait, and only under its own token', {
  methods: ['readRemirrorEffects', 'retryEffectRow', 'stampEffectClaim', 'selectClaimableEffect', 'insertWriteRequestGroup', 'insertRemirrorEffects'],
  timeout: 60000,
}, async (engine, backend) => {
  const { request, effect } = await seedEffect(engine, backend);
  await engine.stampEffectClaim({ id: effect, token, ownerJson: '{}' });
  await engine.retryEffectRow({ id: effect, token: otherToken, reason: 'wrong_token', delayMs: 0 });
  const wrongToken = await effectStates(engine, request);
  expect(wrongToken[0]!.state).toBe('running');
  await engine.retryEffectRow({ id: effect, token, reason: 'retry_me', delayMs: 3_600_000 });
  const waiting = await effectStates(engine, request);
  expect(waiting[0]).toEqual({ state: 'queued', error_code: 'retry_me' });
  expect(await engine.selectClaimableEffect(host, [])).toBeNull();
  await engine.retryEffectRow({ id: effect, token, reason: 'again', delayMs: 0 });
  const settledTwice = await effectStates(engine, request);
  expect(settledTwice[0]).toEqual({ state: 'queued', error_code: 'retry_me' });
  return { wrongToken: wrongToken[0], waiting: waiting[0], settledTwice: settledTwice[0] };
});

parityTest('a busy retry keeps the busy streak and writer_busy, and an advance records the scan cursor', {
  methods: ['readRemirrorEffects', 'retryBusyEffectRow', 'advanceEffectRow', 'stampEffectClaim', 'selectClaimableEffect', 'insertWriteRequestGroup', 'insertRemirrorEffects'],
  timeout: 60000,
}, async (engine, backend) => {
  const { request, effect } = await seedEffect(engine, backend);
  await engine.stampEffectClaim({ id: effect, token, ownerJson: '{}' });
  await engine.retryBusyEffectRow({ id: effect, token, dataJson: '{"busy_streak":2}', delayMs: 0 });
  const busy = await effectStates(engine, request);
  expect(busy[0]).toEqual({ state: 'queued', error_code: 'writer_busy' });
  const again = await engine.selectClaimableEffect<{ data: Record<string, unknown> }>(host, []);
  expect(again?.data.busy_streak).toBe(2);
  await engine.stampEffectClaim({ id: effect, token: otherToken, ownerJson: '{}' });
  await engine.advanceEffectRow({ id: effect, token: otherToken, slug: 'notes/after' });
  const advanced = await engine.selectClaimableEffect<{ data: Record<string, unknown> }>(host, []);
  expect(advanced?.data.after_slug).toBe('notes/after');
  return { busy: busy[0], busyStreak: again!.data.busy_streak, afterSlug: advanced!.data.after_slug };
});

parityTest('a requeue replaces the data and reason, and a park fails the effect as targets_parked', {
  methods: ['requeueEffectRow', 'parkEffectRow', 'readRemirrorEffects', 'stampEffectClaim', 'selectClaimableEffect', 'insertWriteRequestGroup', 'insertRemirrorEffects'],
  timeout: 60000,
}, async (engine, backend) => {
  const { request, effect } = await seedEffect(engine, backend);
  await engine.stampEffectClaim({ id: effect, token, ownerJson: '{}' });
  await engine.requeueEffectRow({ id: effect, token, dataJson: '{"requeued":true}', reason: 'requeued_for_test', delayMs: 0 });
  const requeued = await effectStates(engine, request);
  expect(requeued[0]).toEqual({ state: 'queued', error_code: 'requeued_for_test' });
  const row = await engine.selectClaimableEffect<{ data: Record<string, unknown> }>(host, []);
  expect(row?.data).toEqual({ requeued: true });
  await engine.stampEffectClaim({ id: effect, token: otherToken, ownerJson: '{}' });
  await engine.parkEffectRow({ id: effect, token: otherToken, dataJson: '{"parked":true}' });
  const parked = await effectStates(engine, request);
  expect(parked[0]).toEqual({ state: 'failed', error_code: 'targets_parked' });
  // The parked mirror no longer holds its request's git effect back.
  const released = await engine.selectClaimableEffect<{ kind: string }>(host, []);
  expect(released?.kind).toBe('git');
  return { requeued: requeued[0], parked: parked[0], released: released!.kind };
});

parityTest('the mirror gate read lists the unsettled withdrawal mirror of a request and nothing for an unknown one', {
  methods: ['readMirrorGateRows', 'listEffectRecoveries', 'insertWriteRequestGroup', 'insertRemirrorEffects'],
  timeout: 60000,
}, async (engine, backend) => {
  const { request } = await seedEffect(engine, backend);
  const none = await engine.readMirrorGateRows(['a1000000-0000-4000-8000-0000000000ff']);
  expect(none).toEqual([]);
  const gates = await engine.readMirrorGateRows([request]);
  const recoveries = await engine.listEffectRecoveries(host, null, 10);
  expect(recoveries).toEqual([]);
  return { none, gates: gates.map(g => ({ request: g.request_id === request, state: g.state })), recoveries };
});
