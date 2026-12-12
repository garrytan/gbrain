/**
 * delta parity: a delta read either returns what PGLite returns or stops on the typed `engine_capability_missing`
 * refusal. It never answers an engine refusal with an empty, degraded arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the facts a delta delivers equal PGLite's on every arm that serves the read; an arm that refuses the
 *    read surfaces the refusal, as context_pack does (turn-context.ts raceDeadline and the pack arms).
 *  - Regression: on a Rust brain listFactsKeyset refused its `eligibility` option, and the delta facts arm caught
 *    every error, so delta returned `facts: []` with `degraded_reason: 'facts'` and an exit code of 0. Its notice
 *    asked the caller to retry in 30 seconds, which can never help. The Rust store now reads the option, and the
 *    trailing tally pin fails if the Rust arm stops on a refusal again.
 *  - Why existing coverage misses it: test/delta-cursor-integrity.test.ts injects plain errors, which must still
 *    degrade; no test sent a typed refusal through a delta arm.
 *  - Seam: none. Real engines; the fact is written through insertFact.
 */
import { describe, expect, test } from 'bun:test';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { assembleDeltaContext } from '../../src/core/context/turn-context.ts';

const { parityTest } = parityArms(testBackends());

describe('delta: an engine refusal is not an empty arm', () => {
  parityTest('the facts arm delivers the stored fact, or the read stops on the typed refusal', {
    methods: ['insertFact', 'listFactsKeyset'],
  }, async (engine) => {
    await engine.insertFact(
      { fact: 'The harbor reopens in spring', kind: 'fact', visibility: 'world', entity_slug: null, source: 'parity' } as never,
      { source_id: 'default' },
    );
    const res = await assembleDeltaContext(engine, { sourceId: 'default', since: '2000-01-01T00:00:00.000Z', includePrivate: true });
    const answer = { facts: (res.facts ?? []).map(f => f.fact), arms: res.deltaArms, degradedReason: res.degradedReason ?? null };
    expect(answer).toEqual({
      facts: ['The harbor reopens in spring'],
      arms: { pages: 'ok', facts: 'ok', threads: 'ok' },
      degradedReason: null,
    });
    return answer;
  });
});

// listFactsKeyset with a read eligibility is served by the Rust store: a typed refusal fails here, not only an empty arm.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/delta-capability-refusal.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
