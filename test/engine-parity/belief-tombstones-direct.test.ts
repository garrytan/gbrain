/** Contract: belief tombstone reads fence source and probe sets; legacy aliases do not invent unrelated claims. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('belief tombstone lookup selects only named fingerprints in the named source', {
  methods: ['readBeliefTombstones'],
}, async (engine) => {
  const row = { sourceId: 'default', visibility: 'world', subject: 'fixture', factHash: 'a'.repeat(64),
    requestId: null, actor: null, reason: null };
  await engine.insertFactPurge(row);
  expect(await engine.readBeliefTombstones('default', ['a'.repeat(64)], [])).toEqual(['a'.repeat(64)]);
  expect(await engine.readBeliefTombstones('missing', ['a'.repeat(64)], [])).toEqual([]);
  expect(await engine.readBeliefTombstones('default', ['b'.repeat(64)], [])).toEqual([]);
  expect(await engine.readBeliefTombstones('default', [], [])).toEqual([]);
  expect(await engine.readBeliefTombstones('default', [], ['a'.repeat(64)])).toEqual([]);
  return (await engine.readBeliefTombstones('default', ['a'.repeat(64), 'a'.repeat(64)], [])).sort();
});
parityTest('legacy claim fingerprint reads refuse when Rust has no legacy claim store', {
  methods: ['readLegacyClaimFingerprints'],
}, async (engine) => {
  expect(await engine.readLegacyClaimFingerprints('default', [])).toEqual([]);
  expect(await engine.readLegacyClaimFingerprints('default', [' Fixture claim ', 'fixture\tclaim'])).toEqual([]);
  expect(await engine.readLegacyClaimFingerprints('missing', ['fixture claim'])).toEqual([]);
  return [];
});
