/** Contract: claim selection sees queued requests; expired claims return to queued without invented host state. */
import { expect } from 'bun:test';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const host = 'd0000000-0000-4000-8000-000000000001';
parityTest('claim selection returns a queued request and stale claim recovery retains its identity', {
  methods: ['expireStaleWriteClaims', 'hasClaimableWrite', 'selectClaimableWrite', 'insertWriteRequestGroup'],
}, async (engine) => {
  let incarnation: string;
  incarnation = (await engine.readSourceMembership('default'))!.incarnation;
  await engine.lockPersistenceCounters(['fixture-claim']);
  const spec = { hostId: host, excludeRoots: [], fifoRoots: [], laneRoots: [], nonce: 'fixture', syncSeen: {}, priority: null, leaseHolder: null };
  expect(await engine.hasClaimableWrite(host, [])).toBe(false);
  expect(await engine.selectClaimableWrite(spec)).toBeNull();
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: host, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-claim'], items: [{
      requestId: host, pageId: null, slug: 'notes/claim', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  expect(await engine.hasClaimableWrite(host, [])).toBe(true);
  expect((await engine.selectClaimableWrite(spec))!.request_id).toBe(host);
  const token = 'd0000000-0000-4000-8000-000000000002';
  const stamped = await engine.stampWriteClaim(row.id, token, -1000, '{}');
  expect(stamped).not.toBeNull();
  await engine.expireStaleWriteClaims({ hostId: host, charge: false, deadOwners: [] });
  const after = await engine.readWriteRequestById(row.id);
  expect(after!.state).toBe('queued');
  expect(after!.execution_token).toBeNull();
  return { request: after!.request_id, state: after!.state, claimable: await engine.hasClaimableWrite(host, []) };
});
parityTest('host consumer reads preserve empty state', {
  methods: ['listHostConsumerRows'],
}, async engine => {
  expect(await engine.listHostConsumerRows(host)).toEqual([]);
  return [];
});
parityTest('stale claim expiry aborts before it can write', {
  methods: ['expireStaleWriteClaims'],
}, async engine => {
  const controller = new AbortController(); controller.abort(new Error('fixture aborted'));
  await expect(engine.expireStaleWriteClaims({ hostId: host, charge: false, deadOwners: [] }, { signal: controller.signal })).rejects.toThrow('aborted');
  return true;
});
parityTest('heartbeat writes abort before writes independently of consumer reads', {
  methods: ['stampWorktreeHeartbeats'],
}, async (engine) => {
  await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES ($1::uuid,$1::uuid)', [host]);
  await engine.stampWorktreeHeartbeats(host);
  const stamped = (await engine.executeRaw<{ heartbeat_at: string | null }>('SELECT heartbeat_at::text AS heartbeat_at FROM persistence_worktrees WHERE id=$1::uuid', [host]))[0]?.heartbeat_at;
  expect(stamped).not.toBeNull();
  const controller = new AbortController(); controller.abort(new Error('fixture aborted'));
  await expect(engine.stampWorktreeHeartbeats(host, { signal: controller.signal })).rejects.toThrow('aborted');
  return { stamped: stamped !== null };
});
