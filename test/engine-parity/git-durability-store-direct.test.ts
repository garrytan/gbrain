/**
 * Contract: a durability store is side-effect free to construct and retains the managed-mode gate.
 * Regression: adding a typed store must not make held managed operations available to callers.
 * Empty-store parity exercises each statement. Fixture-only capability enablement tests the native implementation.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
parityTest('Git durability stores retain their production managed-persistence hold', {
  methods: ['gitDurabilityStore'], requires: 'managed_persistence',
}, async (engine) => {
  const store = await engine.gitDurabilityStore();
  expect(await store.hostBindingPaths()).toEqual([]);
  return [];
});
parityTest('durability changes affect only the requested host binding and preserve its path', {
  methods: ['gitDurabilityStore'],
}, async (engine) => {
  const other = '00000000-0000-4000-8000-000000000002';
  await engine.executeRaw('INSERT INTO persistence_worktrees(id) VALUES ($1::uuid)', [id]);
  await engine.executeRaw('INSERT INTO persistence_host_bindings(worktree_id,host_id,local_path,coordination_path) VALUES ($1::uuid,$1::uuid,$2,$3)', [id, '/fixture/repo', '/fixture/coord']);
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
