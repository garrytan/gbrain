/**
 * Contract: writer release exposes blockers and mode epochs without enabling managed activation for callers.
 * Regression: raw release SQL has no Rust route; the typed facade keeps its production hold.
 * Capability lift affects only the disposable test engine.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = '90000000-0000-4000-8000-000000000001';
async function fixtureStore(engine: BrainEngine, backend: string) {
  if (backend === 'rust') {
    const rust = engine as RustEngine;
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  }
  return engine.writerReleaseStore();
}
// The production hold: until the capability is lifted, the Rust store refuses. The case ends on that refusal.
parityTest('writer release stays held until managed persistence is lifted', {
  methods: ['writerReleaseStore'],
  declines: [{ member: 'adminLockValue', option: '(none)' }],
}, async engine => (await engine.writerReleaseStore()).adminLockValue());
parityTest('writer release empty blockers and bindings match the SQL facade', {
  methods: ['writerReleaseStore'],
}, async (engine, backend) => {
  const store = await fixtureStore(engine, backend);
  const result = { lock: await store.adminLockValue(), blocking: await store.blockingRequests(10), topology: await store.recoveringTopologyChanges(),
    effects: await store.releaseEffects('blocking'), failed: await store.releaseEffects('failed'), recovering: await store.hasRecoveringEffect(),
    leases: await store.liveLeases(), roots: await store.liveWorktreeRoots(), claims: await store.claimRoots(), bound: await store.boundSourceIds(),
    bindings: await store.sourceBindingCount(), live: await store.liveBoundSourceCount(), owner: await store.ownerHostBinding(id, id),
    local: await store.sourceLocalPaths(), hosts: await store.hostBindingRoots(), audit: await store.auditPages('missing', '', 10) };
  expect(result).toEqual({ lock: null, blocking: [], topology: [], effects: [], failed: [], recovering: false, leases: [], roots: [], claims: [], bound: [],
    bindings: 0, live: 0, owner: null, local: [], hosts: [], audit: [] });
  const sources = await store.configuredSources(false);
  expect(sources.map(s => s.id)).toEqual(['default']);
  return { result, sources: sources.map(s => ({ id: s.id, path: s.local_path, kind: s.kind })) };
});
parityTest('writer release mode epochs advance and page audits respect source and cursor', {
  methods: ['writerReleaseStore', 'putPage', 'readManagedModeRows'],
}, async (engine, backend) => {
  const store = await fixtureStore(engine, backend);
  const first = await store.setBrainEnabled(true);
  expect(await engine.readManagedModeRows()).toEqual([{ enabled: true }]);
  const second = await store.setBrainEnabled(false);
  expect(Number(second)).toBe(Number(first) + 1);
  expect(await engine.readManagedModeRows()).toEqual([{ enabled: false }]);
  await engine.putPage('notes/a', { type: 'note', title: 'Audit', compiled_truth: 'body', timeline: '' });
  const audit = await store.auditPages('default', '', 10);
  expect(audit.map(r => r.slug)).toEqual(['notes/a']);
  expect(await store.auditPages('default', 'notes/a', 10)).toEqual([]);
  await store.releaseBindings([]);
  return { step: Number(second) - Number(first), audit: audit.map(r => ({ slug: r.slug, source_path: r.source_path, source_uri: r.source_uri, database_only_reason: r.database_only_reason })) };
});
