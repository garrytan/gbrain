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
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
parityTest('Git durability stores retain their production managed-persistence hold', {
  methods: ['gitDurabilityStore'], requires: 'managed_persistence',
  declines: [{ member: 'hostBindingPaths', option: '(none)' }],
}, async (engine, backend) => {
  const store = await engine.gitDurabilityStore();
  if (backend === 'rust') return refusal(() => store.hostBindingPaths());
  expect(await store.hostBindingPaths()).toEqual([]);
  return [];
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
