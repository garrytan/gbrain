/**
 * C1 carry parity: the per-source held-file counts a read scope reports (src/core/persistence/held-reads.ts
 * `readHeldCoverage`), which search, query, `gbrain doctor` and `gbrain pages unsearchable` show, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each live source in the scope whose current-incarnation hold summary counts above 0 comes back once, by
 *    source, with `missing` = count - stale and the fence, concurrent, stalled, dirty and drift counters clamped so
 *    their sum never passes the count (zero counters absent). A source with a zero count, an archived source and a
 *    source out of scope are absent. An empty id list reads nothing. Every arm gives the same rows.
 *  - Regression: the read was a raw SQL statement, which the Rust engine refuses, so a Rust brain could not report
 *    held files: search swallowed the refusal and reported no held files at all (a silent 0), and doctor and
 *    `pages unsearchable` stopped on it.
 *  - Why existing coverage misses it: test/engine-parity/sync-hold-checkpoints-direct.test.ts covers the hold writes and
 *    the listing reads, not this summary read, and the held-reads unit tests run on PGLite only.
 *  - Seam: none. Real engines; the SQL text is pinned in test/held-coverage-master-sql-pin.test.ts.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure, not a skipped arm.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { archiveSource, createSource, parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { readHeldCoverage, stampHeldHits } from '../../src/core/persistence/held-reads.ts';
import { ALL_SOURCES } from '../../src/core/source-id.ts';

const { parityTest } = parityArms(testBackends());

/** The engine, with a typed refusal from any member turned into a failure. */
function strict(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${String(prop)}: typed refusal is a parity failure: ${(error as Error).message}`);
          throw error;
        });
      };
    },
  });
}

const NONE = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };

describe('C1 carry: held-file counts per source', () => {
  parityTest('readHeldCoverage reports each live source with held files, on every arm', {
    methods: ['readSourceIncarnation', 'lockGitHoldSummary', 'adjustGitHoldSummary', 'readHeldCoverageRows'],
  }, async (raw, backend) => {
    for (const id of ['alpha', 'beta', 'zeta']) await createSource(raw, backend, id, {});
    const summary = async (id: string, delta: number, weights: Partial<typeof NONE>) => {
      const inc = (await raw.readSourceIncarnation(id))!.incarnation;
      await raw.lockGitHoldSummary(id, inc);
      if (delta) await raw.adjustGitHoldSummary(id, inc, delta, { ...NONE, ...weights });
    };
    // default: 3 held, 1 of them stale, 1 a fence hold. alpha: 4 held, 2 stale, and counters that must clamp.
    await summary('default', 3, { stale: 1, fences: 1 });
    await summary('alpha', 4, { stale: 2, concurrent: 1, stalled: 1, dirty: 1, drift: 3 });
    // beta: a summary row with nothing held. zeta: held files, then archived.
    await summary('beta', 0, {});
    await summary('zeta', 1, {});
    await archiveSource(raw, backend, 'zeta');
    const e = strict(raw);
    const answers = {
      all: await readHeldCoverage(e, {}),
      allSources: await readHeldCoverage(e, { sourceId: ALL_SOURCES }),
      one: await readHeldCoverage(e, { sourceId: 'default' }),
      listed: await readHeldCoverage(e, { sourceIds: ['zeta', 'beta', 'alpha'] }),
      empty: await readHeldCoverage(e, { sourceIds: [] }),
      // The typed member itself: the raw summary counters, before readHeldCoverage clamps them.
      rows: await e.readHeldCoverageRows(null),
      // Search's held stamp for a call with no hits: every held file in scope could affect it, never a silent 0.
      couldAffect: (await stampHeldHits(e, [], {}, { all: false, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false })).couldAffect,
    };
    const alpha = { source_id: 'alpha', missing: 2, stale: 2, concurrent: 1, stalled: 1, dirty: 1, drift: 1 };
    const fallback = { source_id: 'default', missing: 2, stale: 1, fences: 1 };
    const rows = [{ source_id: 'alpha', count: 4, stale: 2, fences: 0, concurrent: 1, stalled: 1, dirty: 1, drift: 3 },
      { source_id: 'default', count: 3, stale: 1, fences: 1, concurrent: 0, stalled: 0, dirty: 0, drift: 0 }];
    expect(answers).toEqual({ all: [alpha, fallback], allSources: [alpha, fallback], one: [fallback], listed: [alpha], empty: [], rows, couldAffect: 7 });
    return answers;
  });
});

// Every case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-held-coverage.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
