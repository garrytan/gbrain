/**
 * Contract: a durability store is side-effect free to construct and retains the managed-mode gate.
 * Regression: adding a typed store must not make held managed operations available to callers.
 * Empty-store parity exercises each statement. Fixture-only capability enablement tests the native implementation.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
parityTest('Git durability stores retain held calls and compare empty-state reads and no-op writes', {
  methods: ['gitDurabilityStore'],
}, async (engine, backend) => {
  if (backend === 'rust') {
    const held = await engine.gitDurabilityStore();
    await expect(held.hostBindingPaths()).rejects.toMatchObject({ code: 'engine_capability_missing' });
    // Fixture only: no user-facing capability change. Exercise the native store behind the preserved hold.
    const rust = engine as unknown as RustEngine;
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  }
  const store = await engine.gitDurabilityStore();
  const key = { worktreeId: id, sourceId: 'default', sourceIncarnation: id, reason: 'durability_disabled' };
  const rows = { plan: await store.planCatchUp(key), requeued: await store.requeueCatchUp(key, []), binding: await store.setHostBindingDurability(id, id, 'enabled'), parked: await store.parkedPushRequests(id, ['push_held']), former: await store.formerWorktreeHolds('default', id, ['push_held']), effect: await store.requeueParkedEffect('98765', {}, null), paths: await store.hostBindingPaths(), failed: await store.failedGitWorktrees() };
  expect(rows).toEqual({ plan: [], requeued: [], binding: null, parked: [], former: { effects: 0, code: null, worktree_ids: null, requests: null }, effect: null, paths: [], failed: [] });
  return rows;
});
parityTest('durability changes affect only the requested host binding and preserve its path', {
  methods: ['gitDurabilityStore'],
}, async (engine, backend) => {
  const other = '00000000-0000-4000-8000-000000000002';
  if (backend === 'rust') {
    const rust = engine as unknown as RustEngine;
    const { brain } = rust.openStore('gitDurabilityStore');
    await brain.insertWorktree({ id });
    await brain.insertHostBinding({ worktreeId: id, hostId: id, localPath: '/fixture/repo', coordinationPath: '/fixture/coord' });
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  } else {
    await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES ($1::uuid)', [id]);
    await engine.executeRaw('INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path) VALUES ($1::uuid,$1::uuid,$2,$3)', [id, '/fixture/repo', '/fixture/coord']);
  }
  const store = await engine.gitDurabilityStore();
  const enabled = await store.setHostBindingDurability(id, id, 'enabled');
  const wrongHost = await store.setHostBindingDurability(id, other, 'disabled');
  const disabled = await store.setHostBindingDurability(id, id, 'disabled');
  const cleared = await store.setHostBindingDurability(id, id, null);
  const paths = await store.hostBindingPaths();
  expect(enabled).toEqual({ git_durability: 'enabled' });
  expect(wrongHost).toBeNull();
  expect(disabled).toEqual({ git_durability: 'disabled' });
  expect(cleared).toEqual({ git_durability: null });
  expect(paths).toEqual(['/fixture/repo']);
  return { enabled, wrongHost, disabled, cleared, paths };
});
