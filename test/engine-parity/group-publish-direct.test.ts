/**
 * Contract: grouped publication keeps its managed hold; checkpoint CAS and empty reads match all engines.
 * Regression: Rust cannot execute publication SQL; the typed facade must not enable managed writes for users.
 * Capability lift affects the disposable fixture instance only.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = 'a0000000-0000-4000-8000-000000000001';
async function fixtureStore(engine: BrainEngine, backend: string) {
  if (backend === 'rust') {
    const held = await engine.groupPublishStore();
    await expect(held.hostBinding(id)).rejects.toMatchObject({ code: 'engine_capability_missing' });
    const rust = engine as RustEngine;
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  }
  return engine.groupPublishStore();
}
parityTest('grouped publication checkpoint CAS retains existing and mismatched records', {
  methods: ['groupPublishStore'],
}, async (engine, backend) => {
  const store = await fixtureStore(engine, backend);
  const a = JSON.stringify([{ source: 'default', version: 1 }]);
  const b = JSON.stringify([{ source: 'default', version: 2 }]);
  expect(await store.readImportCheckpoints('group-fixture', ['a', 'b'])).toEqual([]);
  await store.insertImportCheckpoints('group-fixture', ['a'], [a]);
  await store.insertImportCheckpoints('group-fixture', ['a'], [b]);
  expect(await store.readImportCheckpoints('group-fixture', ['a'])).toEqual([{ fingerprint: 'a', completed_keys: [{ source: 'default', version: 1 }] }]);
  await store.deleteImportCheckpoints('group-fixture', ['a'], [b]);
  const kept = await store.readImportCheckpoints('group-fixture', ['a']);
  expect(kept.length).toBe(1);
  await store.deleteImportCheckpoints('other-fixture', ['a'], [a]);
  expect((await store.readImportCheckpoints('group-fixture', ['a'])).length).toBe(1);
  await store.deleteImportCheckpoints('group-fixture', ['a'], [a]);
  expect(await store.readImportCheckpoints('group-fixture', ['a'])).toEqual([]);
  return kept;
});
parityTest('grouped publication empty reads and claim writes have no effects', {
  methods: ['groupPublishStore'],
}, async (engine, backend) => {
  const store = await fixtureStore(engine, backend);
  const result = { bindings: await store.hostBinding(id), state: await store.requestState('local_cli', id, id),
    config: await store.sourceTrustConfig('missing'), roots: await store.importRoots(id),
    recovery: await store.recoveryBlocked(id, []), claimed: await store.claimFollowers({ worktree_id: id, sequence: 0 }, 'fixture', 10, 10000, {}),
    renewed: await store.renewClaims([], 10000), dispatched: await store.markDispatched([]), started: await store.startPublication([]),
    completed: await store.completeGroup([], [], 'fixture', null), recorded: await store.recordRecoveries([], 0, []),
    cleared: await store.clearRecoveries([], [], null) };
  expect(result).toEqual({ bindings: [], state: null, config: [], roots: [{ id: 'default', local_path: null, relative_path: null, worktree_path: null }], recovery: false, claimed: [], renewed: [], dispatched: [],
    started: [], completed: [], recorded: [], cleared: [] });
  return result;
});
