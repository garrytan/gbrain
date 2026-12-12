/** Contract: belief tombstone reads fence source and probe sets; legacy claim reads are served and do not invent unrelated claims. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
/** A typed refusal fails the case: every arm serves the read (part 8 serves it on Rust with the purge path's matcher). */
async function served<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if ((error as { code?: string }).code === 'engine_capability_missing') throw new Error(`expected the read to be served: ${(error as Error).message}`);
    throw error;
  }
}
parityTest('belief tombstone lookup selects only named fingerprints in the named source', {
  methods: ['readBeliefTombstones'],
}, async (engine, backend) => {
  const row = { sourceId: 'default', visibility: 'world', subject: 'fixture', factHash: 'a'.repeat(64),
    requestId: null, actor: null, reason: null };
  if (backend === 'rust') await (engine as RustEngine).openStore('readBeliefTombstones').brain.insertFactPurge(row);
  else await engine.insertFactPurge(row);
  expect(await engine.readBeliefTombstones('default', ['a'.repeat(64)], [])).toEqual(['a'.repeat(64)]);
  expect(await engine.readBeliefTombstones('missing', ['a'.repeat(64)], [])).toEqual([]);
  expect(await engine.readBeliefTombstones('default', ['b'.repeat(64)], [])).toEqual([]);
  expect(await engine.readBeliefTombstones('default', [], [])).toEqual([]);
  expect(await engine.readBeliefTombstones('default', [], ['a'.repeat(64)])).toEqual([]);
  return (await engine.readBeliefTombstones('default', ['a'.repeat(64), 'a'.repeat(64)], [])).sort();
});
parityTest('legacy claim fingerprint reads are served and invent no claim without a legacy event', {
  methods: ['readLegacyClaimFingerprints'],
}, async (engine) => {
  expect(await served(() => engine.readLegacyClaimFingerprints('default', []))).toEqual([]);
  expect(await served(() => engine.readLegacyClaimFingerprints('default', ['fixture claim']))).toEqual([]);
  expect(await served(() => engine.readLegacyClaimFingerprints('default', [' Fixture claim ', 'fixture\tclaim']))).toEqual([]);
  expect(await served(() => engine.readLegacyClaimFingerprints('missing', ['fixture claim']))).toEqual([]);
  return [];
});
