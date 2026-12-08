/**
 * Contract: missing worktree and refresh identifiers fail closed without inventing state.
 * Regression: admission must not mistake a missing binding for a managed binding.
 * Existing admission SQL pins do not compare native store results. No raw SQL seam.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
const incarnation = '00000000-0000-4000-8000-000000000002';
parityTest('unknown worktrees have no binding or refresh and refresh completion changes nothing', {
  methods: ['readWorktreeAdmission', 'completeSyncedRefresh', 'readRefreshTiming', 'hasDeferralRoom', 'transaction'],
}, async engine => {
  const key = { worktreeId: id, sourceId: 'default', sourceIncarnation: incarnation, topologyGeneration: 1 };
  const admission = await engine.transaction(tx => tx.readWorktreeAdmission(key));
  const locked = await engine.transaction(tx => tx.readWorktreeAdmission({ ...key, topologyGeneration: null }, { lockRefresh: true }));
  expect(admission).toEqual({ worktree: null, refresh: null, bound: false });
  expect(locked).toEqual(admission);
  const completed = await engine.completeSyncedRefresh(id);
  expect(completed).toBe(false);
  return { admission, locked, completed, timing: await engine.readRefreshTiming(id), room: await engine.hasDeferralRoom(id, 'deferral', 60000) };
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
