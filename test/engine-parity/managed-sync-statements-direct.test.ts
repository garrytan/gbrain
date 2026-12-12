/**
 * Contract: named sync statements preserve cursor JSON, compare-and-swap, and prefix isolation.
 * Regression: a stale cursor must not overwrite a newer cursor. The managed-mode hold remains enabled for users.
 * This test invokes no raw SQL or external sync provider.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
const { parityTest } = parityArms(testBackends());
parityTest('named sync statements keep the production managed-mode hold', {
  methods: ['runSyncStatement'],
  declines: [{ member: 'runSyncStatement', option: 'managed persistence store' }],
}, async (engine, backend) => {
  if (backend === 'rust') {
    try { await engine.runSyncStatement('checkpoint_keys', ['p', 'a']); }
    catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
    throw new Error('expected managed persistence refusal');
  }
  expect(await engine.runSyncStatement('checkpoint_keys', ['p', 'a'])).toEqual([]);
  return [];
});
parityTest('named sync cursor updates compare JSON atomically and isolate prefixes', {
  methods: ['runSyncStatement', 'readOpCheckpointRecord'],
}, async (engine, backend) => {
  if (backend === 'rust') {
    const rust = engine as unknown as RustEngine;
    Object.defineProperty(rust, 'capabilities', { value: new Set([...rust.capabilities, 'managed_persistence']), configurable: true });
  }
  const op = 'parity-named-sync';
  const first = [{ source_id: 'default', nested: { keys: [1, true, null] } }];
  const next = [{ source_id: 'default', count: 3 }];
  const inserted = await engine.runSyncStatement('cursor_insert', [op, 'a:1', JSON.stringify(first)]);
  expect(inserted).toEqual([{ fingerprint: 'a:1' }]);
  expect(await engine.runSyncStatement('cursor_insert', [op, 'a:1', '[]'])).toEqual([]);
  expect(await engine.runSyncStatement('cursor_swap', [op, 'a:1', '[]', JSON.stringify(next)])).toEqual([]);
  expect(await engine.runSyncStatement('cursor_swap', [op, 'a:1', JSON.stringify(first), JSON.stringify(next)])).toEqual([{ fingerprint: 'a:1' }]);
  await engine.runSyncStatement('cursor_manifest_insert', [op, 'b:1', '[{"count":7}]']);
  const keys = await engine.runSyncStatement('checkpoint_keys', [op, 'a:1']);
  expect(keys).toEqual([{ completed_keys: next }]);
  await engine.runSyncStatement('prefix_delete', [op, 'a:']);
  expect(await engine.readOpCheckpointRecord(op, 'a:1')).toBeNull();
  return { keys, remaining: (await engine.readOpCheckpointRecord(op, 'b:1'))?.completed_keys, missing: await engine.runSyncStatement('checkpoint_first', [op, 'a:1']) };
});
