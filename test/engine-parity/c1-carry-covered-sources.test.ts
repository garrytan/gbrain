/**
 * C1 carry parity: listCoveredSources, the read the v0.28.0 takes backfill and every `takes rebuild` make first
 * (core/cycle/extract-takes.ts extractTakesFromDb -> belief/coverage-report.ts coveredSources).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the sources with a coverage belief event (subject_kind 'coverage', subject key COVERAGE_KEY) in their
 *    current incarnation, by id, are the same on every arm; an event about another key, or under an incarnation the
 *    source no longer has, does not count, and a brain with no event has none (the control).
 *  - Regression: the member had no parity case, so a Rust store that listed a source on any coverage event, or on a
 *    stale incarnation, would make the takes backfill skip or include the wrong sources with no test failing.
 *  - Why existing coverage misses it: only test/migrations-v0_28_0-engines.serial.test.ts reaches the member, through a
 *    brain with no coverage event, so its answer is always [].
 *  - Seam: the member's return value. The events are written the way test/engine-parity/ledger-source-direct.test.ts
 *    writes them: the store's native append on Rust (its public adapter is held), insertBeliefEvents on PGLite and
 *    Postgres.
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { COVERAGE_KEY } from '../../src/core/belief/keys.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function incarnation(engine: BrainEngine, backend: ParityBackend, sourceId: string): Promise<string> {
  const source = backend === 'rust'
    ? await (engine as unknown as RustEngine).openStore('readLedgerSource').brain.readLedgerSource(sourceId)
    : await engine.readLedgerSource(sourceId);
  return source!.incarnation;
}

async function event(engine: BrainEngine, backend: ParityBackend, sourceId: string, opts: { key?: string; incarnation?: string } = {}) {
  const row: BeliefEventInsertRow = {
    event_key: randomUUID().replaceAll('-', ''), source_id: sourceId,
    source_incarnation: opts.incarnation ?? await incarnation(engine, backend, sourceId),
    page_lifetime: null, slug: '', subject_kind: 'coverage', subject_key: opts.key ?? COVERAGE_KEY, event_type: 'coverage.started',
    origin: 'live', trust_tier: 'operator_curated', writer_tier: null, tier_basis: 'row', visibility: 'world',
    publication_id: randomUUID(), ord: 0, source_time: null, valid_from: null, valid_until: null,
    value: '{}', value_hash: null, prior_hash: null, state_hash: 'fixture', cause: '{}', claim_fp: null,
    purged: false, redacted_fields: null,
  };
  const inserted = backend === 'rust'
    ? await (engine as unknown as RustEngine).openStore('readLedgerSource').brain.insertBeliefEvents([row])
    : await engine.insertBeliefEvents([row]);
  expect(inserted).toBe(1);
}

parityTest('covered sources: a coverage event in the current incarnation lists the source; another key or a stale incarnation does not', {
  methods: ['listCoveredSources'],
}, async (engine, backend) => {
  const none = await engine.listCoveredSources(COVERAGE_KEY);
  await event(engine, backend, 'default');
  const one = await engine.listCoveredSources(COVERAGE_KEY);
  await createSource(engine, backend, 'beta-example');
  await event(engine, backend, 'beta-example', { key: '["other"]' });
  await event(engine, backend, 'beta-example', { incarnation: randomUUID() });
  const ignored = await engine.listCoveredSources(COVERAGE_KEY);
  const otherKey = await engine.listCoveredSources('["other"]');
  await event(engine, backend, 'beta-example');
  const both = await engine.listCoveredSources(COVERAGE_KEY);
  const result = { none, one, ignored, otherKey, both };
  expect(result).toEqual({ none: [], one: ['default'], ignored: ['default'], otherKey: ['beta-example'], both: ['beta-example', 'default'] });
  return result;
});
