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
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
async function fixtureStore(engine: BrainEngine, backend: string) {
  if (backend === 'rust') {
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
parityTest('grouped publication store remains held without an internal capability lift', {
  methods: ['groupPublishStore'], requires: 'managed_persistence',
  declines: [{ member: 'hostBinding', option: '(none)' }],
}, async (engine, backend) => {
  const store = await engine.groupPublishStore();
  if (backend === 'rust') return refusal(() => store.hostBinding(id));
  expect(await store.hostBinding(id)).toEqual([]);
  return [];
});
