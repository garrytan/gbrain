/**
 * Contract: missing worktree and refresh identifiers fail closed without inventing state.
 * Regression: admission must not mistake a missing binding for a managed binding.
 * Existing admission SQL pins do not compare native store results. No raw SQL seam.
 */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
const incarnation = '00000000-0000-4000-8000-000000000002';
const deferredRequest = 'd0000000-0000-4000-8000-0000000000a3';
parityTest('unknown worktrees have no binding or refresh and refresh completion changes nothing', {
  methods: ['readWorktreeAdmission', 'completeSyncedRefresh', 'readRefreshTiming', 'transaction'],
}, async engine => {
  const key = { worktreeId: id, sourceId: 'default', sourceIncarnation: incarnation, topologyGeneration: 1 };
  const admission = await engine.transaction(tx => tx.readWorktreeAdmission(key));
  const locked = await engine.transaction(tx => tx.readWorktreeAdmission({ ...key, topologyGeneration: null }, { lockRefresh: true }));
  expect(admission).toEqual({ worktree: null, refresh: null, bound: false });
  expect(locked).toEqual(admission);
  const completed = await engine.completeSyncedRefresh(id);
  expect(completed).toBe(false);
  return { admission, locked, completed, timing: await engine.readRefreshTiming(id) };
});
parityTest('import-held counts exclude absent requests for each principal scope', {
  methods: ['countHeldBehindImport'],
}, async engine => {
  const all = await engine.countHeldBehindImport('default', null);
  expect(all).toEqual({ count: 0, bytes: 0 });
  return { all, principal: await engine.countHeldBehindImport('default', { kind: 'local_writer', id }), missing: await engine.countHeldBehindImport('unknown-source', null) };
});

parityTest('a bound source passes only its own incarnation and generation during an active refresh', {
  methods: ['readWorktreeAdmission', 'readRefreshTiming', 'completeSyncedRefresh', 'transaction'],
}, async (engine, backend) => {
  // Fixture only: these worktree/refresh writers are not part of this slice's public engine member set.
  // Native seed calls and SQL inserts establish identical rows. All observations use typed members.
  let refreshId: string;
  if (backend === 'rust') {
    const { brain } = (engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('readWorktreeAdmission');
    await brain.insertWorktree({ id, ownerEpoch: 7, topologyGeneration: 3 });
    await brain.insertSourceBinding({ sourceId: 'default', incarnation, worktreeId: id, topologyGeneration: 3 });
    const row = await brain.refreshWrite({ kind: 'insert_draining', worktreeId: id, sourceIds: ['default'], principalId: id, ownerEpoch: '7', topologyGeneration: '3', oldHead: 'old', targetHead: 'target', upstreamRef: 'origin/master', preserved: [], outcome: {} });
    refreshId = row.id;
  } else {
    await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_epoch,topology_generation) VALUES ($1::uuid,7,3)', [id]);
    await engine.executeRaw('INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id,topology_generation) VALUES ($1,$2::uuid,$3::uuid,3)', ['default', incarnation, id]);
    const [row] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktree_refreshes(worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref) VALUES ($1::uuid,ARRAY['default'],$1::uuid,7,3,'draining','old','target','origin/master') RETURNING id`, [id]);
    refreshId = row.id;
  }
  const key = { worktreeId: id, sourceId: 'default', sourceIncarnation: incarnation, topologyGeneration: 3 };
  const read = (k: typeof key) => engine.transaction(tx => tx.readWorktreeAdmission(k, { lockRefresh: true }));
  const match = await read(key);
  expect(match.worktree).toEqual({ state: 'active', owner_epoch: '7' });
  expect(match.bound).toBe(true);
  expect(match.refresh?.state).toBe('draining');
  expect(match.refresh?.source_ids).toEqual(['default']);
  expect((await engine.readRefreshTiming(refreshId))!.elapsed_ms).toBeGreaterThanOrEqual(0);
  expect(await engine.completeSyncedRefresh(refreshId)).toBe(false);
  return { worktree: match.worktree, refreshState: match.refresh?.state, bound: match.bound, wrongIncarnation: (await read({ ...key, sourceIncarnation: id })).bound, wrongGeneration: (await read({ ...key, topologyGeneration: 4 })).bound, wrongSource: (await read({ ...key, sourceId: 'missing' })).bound };
});
parityTest('admission refuses unmodelled consumer capability and counts a real deferred import hold', {
  methods: ['hasDeferralRoom', 'insertWriteRequestGroup', 'countHeldBehindImport'],
}, async (engine, backend) => {
  const worktreeId = 'd0000000-0000-4000-8000-0000000000a1';
  const hostId = 'd0000000-0000-4000-8000-0000000000a2';
  let sourceIncarnation: string;
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('countHeldBehindImport').brain;
    sourceIncarnation = (await brain.readSourceState('default')).incarnation;
    await brain.insertWorktree({ id: worktreeId, ownerHostId: hostId });
    await brain.lockPersistenceCounters(['admission-positive']);
  } else {
    sourceIncarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.executeRaw('INSERT INTO persistence_worktrees(id,owner_host_id) VALUES ($1::uuid,$2::uuid)', [worktreeId, hostId]);
    await engine.executeRaw(`INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version,capabilities,renewed_at)
      VALUES ($1::uuid,1,'fixture','worker','full','/fixture','/fixture','fixture',ARRAY['other'],now())`, [hostId]);
    await engine.lockPersistenceCounters(['admission-positive']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: hostId, operation: 'put', sourceId: 'default', sourceIncarnation,
    worktreeId: null, topologyGeneration: null, authority: { fixture: 'admission-positive' }, admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['admission-positive'],
    items: [{ requestId: deferredRequest, pageId: null, slug: 'notes/deferred-import', digest: 'admission-positive', intent: { fixture: 'admission-positive' }, intentBytes: 37, terminalReservation: 100, clientRequestId: null }] };
  const [request] = await engine.insertWriteRequestGroup(group);
  const token = 'd0000000-0000-4000-8000-0000000000a4';
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('countHeldBehindImport').brain;
    await brain.stampWriteClaim({ id: request.id, token, leaseMs: 60_000, phaseJson: '{}' });
    await brain.refreshWrite({ kind: 'hold_for_import', id: request.id, token, importFrom: '' });
  } else {
    await engine.stampWriteClaim(request.id, token, 60_000, '{}');
    await engine.executeRaw(`UPDATE persistence_requests SET state='deferred',deferred_import_from='',deferred_refresh_id=NULL,execution_token=NULL,
      claim_expires_at=NULL,blocked_reason=NULL,claim_phase=NULL,updated_at=now() WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running'
      AND recovery IS NULL AND publication_started=false AND set_config('gbrain.persistence_protocol','2',true)='2' AND set_config('gbrain.refresh_barrier','1',true)='1'`, [request.id, token]);
  }
  const held = await engine.countHeldBehindImport('default', { kind: 'local_cli', id: hostId });
  expect(held).toEqual({ count: 1, bytes: 37 });
  if (backend === 'rust') {
    const error = await engine.hasDeferralRoom(worktreeId, 'required', 60_000).then(() => null, (error:unknown) => error);
    expect(error).toMatchObject({code:'engine_capability_missing',reason:'managed_persistence'});
    expect((error as {detail:string}).detail).toContain('member=hasDeferralRoom');
    throw error;
  }
  const room = await engine.hasDeferralRoom(worktreeId, 'required', 60_000);
  expect(room).toBe(false);
  return { room, held };
});
