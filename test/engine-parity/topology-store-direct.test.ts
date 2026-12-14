/**
 * Contract: topology stores preserve the managed-mode hold and source/worktree binding boundaries.
 * Regression: typed store construction must not enable held calls. Native fixture-only enablement tests records.
 * All state observations use store methods; no raw SQL fixture is needed.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
const { parityTest } = parityArms(testBackends());
const id = '00000000-0000-4000-8000-000000000001';
const host = '00000000-0000-4000-8000-000000000002';
// The production hold: until the capability is lifted, the Rust store refuses. The case ends on that refusal.
parityTest('topology store stays held until managed persistence is lifted', {
  methods: ['topologyStore'],
  declines: [{ member: 'worktreeExists', option: '(none)' }],
}, async engine => (await engine.topologyStore()).worktreeExists(id));
parityTest('topology store creates worktrees and bindings while preserving the managed hold', {
  methods: ['topologyStore', 'transaction', 'readSourceIncarnation'],
}, async (engine, backend) => {
  const source = await engine.readSourceIncarnation('default');
  return engine.transaction(async tx => {
    if (backend === 'rust') {
      const rust = tx as unknown as RustEngine;
      Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
    }
    const store = await tx.topologyStore();
    await store.markTopologyChange();
    expect(await store.worktreeExists(id)).toBe(false);
    await store.insertWorktree(id, host);
    await store.insertHostBinding(id, host, '/fixture/repo', '/fixture/coord');
    await store.upsertSourceBinding('default', source!.incarnation!, id, '');
    expect(await store.worktreeExists(id)).toBe(true);
    const owner = await store.worktreeOwner(id);
    expect(owner).toEqual({ owner_host_id: host, state: 'active' });
    const binding = await store.hostBinding(id, host);
    expect(binding).toEqual({ local_path: '/fixture/repo', coordination_path: '/fixture/coord' });
    const members = await store.worktreeMembers(id);
    expect(members).toEqual([{ source_id: 'default', relative_path: '' }]);
    await store.setWorktreeManifest(id, { version: 1, custom: ['x'] });
    const manifest = await store.worktreeManifest(id);
    expect(manifest).toEqual({ manifest: { version: 1, custom: ['x'] } });
    return { owner, binding, members, manifest, hasMember: await store.worktreeHasMember(id), unknown: await store.worktreeOwner('00000000-0000-4000-8000-000000000009') };
  });
});
parityTest('writer scope settings survive nested success and restore after a savepoint rollback', {
  methods: ['transaction', 'applyTransactionSettings', 'readTransactionSettings'],
}, async engine => engine.transaction(async tx => {
  const names = ['gbrain.write_sources', 'gbrain.git_protocol', 'gbrain.topology_change'];
  const outer = ['["default"]', '1', 'on'];
  await tx.applyTransactionSettings(names, outer);
  expect(await tx.readTransactionSettings(names)).toEqual(outer);
  try {
    await tx.transaction(async inner => {
      await inner.applyTransactionSettings(names, ['["other"]', '0', 'off']);
      throw new Error('rollback fixture');
    });
  } catch (error) { expect((error as Error).message).toBe('rollback fixture'); }
  const restored = await tx.readTransactionSettings(names);
  expect(restored).toEqual(outer);
  return restored;
}));
