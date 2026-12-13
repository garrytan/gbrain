/**
 * C1 journal parity: the held-file coverage read (persistence/held-reads.ts `readHeldCoverage`), which the held-file
 * notices on a read run, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: one row per unarchived source, in source id order, whose current incarnation's git hold summary counts at
 *    least one held file, with its counters (a missing counter is 0); `sourceIds` narrows the list and null reads
 *    every source. A summary under an older incarnation, a summary with count 0 and an archived source are omitted.
 *  - Regression: on a Rust brain the coverage read sent raw SQL through `executeRaw`, which the Rust engine never
 *    serves, so the read refused.
 *  - Why existing coverage misses it: test/held-read-signals.test.ts drives the read on PGLite and Postgres only, and
 *    no parity file calls it.
 *  - Seam: none. Real engines; summary rows are seeded through `insertOpCheckpointIfAbsent` and the archive through
 *    `archiveSource`.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readHeldCoverageRows, type HeldCoverageRow } from '../../src/core/engine-sql/sync-hold-store.ts';
import { readHeldCoverage } from '../../src/core/persistence/held-reads.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { seedSource } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/** The rows with numeric counters, only the case's sources. */
const numeric = (rows: HeldCoverageRow[]) => rows.filter(row => row.source_id.startsWith('c1hc-')).map(row => ({
  source_id: row.source_id, count: Number(row.count), stale: Number(row.stale), fences: Number(row.fences), concurrent: Number(row.concurrent),
  stalled: Number(row.stalled), dirty: Number(row.dirty), drift: Number(row.drift),
}));

describe('engine parity: C1 journal held-file coverage', () => {
  parityTest('the held coverage rows are the unarchived sources whose current summary counts a held file, in id order', {
    methods: ['readHeldCoverageRows'],
    timeout: 60000,
  }, async (engine, backend) => {
    const summary = (id: string, incarnation: string, counters: Record<string, number>) =>
      engine.insertOpCheckpointIfAbsent('sync-hold-summary', `${id}:${incarnation}`, [{ source_id: id, incarnation, ...counters }]);
    await summary('c1hc-beta', await seedSource(engine, backend, 'c1hc-beta'), { count: 5, stale: 1, fences: 1, concurrent: 1, stalled: 1, dirty: 0, drift: 1 });
    await summary('c1hc-alpha', await seedSource(engine, backend, 'c1hc-alpha'), { count: 3, stale: 2, stalled: 1 });
    await summary('c1hc-gamma', await seedSource(engine, backend, 'c1hc-gamma'), { count: 0, stale: 0 });
    await seedSource(engine, backend, 'c1hc-old');
    await summary('c1hc-old', randomUUID(), { count: 4, stale: 0 });
    await summary('c1hc-archived', await seedSource(engine, backend, 'c1hc-archived'), { count: 2, stale: 0 });
    expect(await engine.archiveSource('c1hc-archived', 24)).not.toBeNull();
    await seedSource(engine, backend, 'c1hc-none');

    const answers = {
      all: numeric(await strictly(() => engine.readHeldCoverageRows(null))),
      narrowed: numeric(await strictly(() => engine.readHeldCoverageRows(['c1hc-gamma', 'c1hc-beta', 'c1hc-archived', 'c1hc-old', 'c1hc-none']))),
      empty: await strictly(() => engine.readHeldCoverageRows([])),
      coverage: await strictly(() => readHeldCoverage(engine, { sourceIds: ['c1hc-alpha', 'c1hc-beta'] })),
    };
    expect(answers).toEqual({
      all: [
        { source_id: 'c1hc-alpha', count: 3, stale: 2, fences: 0, concurrent: 0, stalled: 1, dirty: 0, drift: 0 },
        { source_id: 'c1hc-beta', count: 5, stale: 1, fences: 1, concurrent: 1, stalled: 1, dirty: 0, drift: 1 },
      ],
      narrowed: [{ source_id: 'c1hc-beta', count: 5, stale: 1, fences: 1, concurrent: 1, stalled: 1, dirty: 0, drift: 1 }],
      empty: [],
      coverage: [
        { source_id: 'c1hc-alpha', missing: 1, stale: 2, stalled: 1 },
        { source_id: 'c1hc-beta', missing: 4, stale: 1, fences: 1, concurrent: 1, stalled: 1, drift: 1 },
      ],
    });
    return answers;
  });
});

// The coverage read moved behind the engine member; its text must stay the statement readHeldCoverage ran.
test('the held coverage read is the statement readHeldCoverage ran', async () => {
  let sql = "";
  await readHeldCoverageRows({ executeRaw: async (text: string) => { sql = text; return []; } } as never, null);
  expect(sql).toBe(`SELECT s.id AS source_id,
        COALESCE((h.completed_keys->0->>'count')::int,0) AS count, COALESCE((h.completed_keys->0->>'stale')::int,0) AS stale,
        COALESCE((h.completed_keys->0->>'fences')::int,0) AS fences, COALESCE((h.completed_keys->0->>'concurrent')::int,0) AS concurrent,
        COALESCE((h.completed_keys->0->>'stalled')::int,0) AS stalled, COALESCE((h.completed_keys->0->>'dirty')::int,0) AS dirty,
        COALESCE((h.completed_keys->0->>'drift')::int,0) AS drift
      FROM op_checkpoints h JOIN sources s ON h.fingerprint=s.id||':'||s.incarnation::text
      WHERE h.op=$1 AND s.archived IS NOT TRUE AND ($2::text[] IS NULL OR s.id=ANY($2::text[]))
        AND COALESCE((h.completed_keys->0->>'count')::int,0)>0
      ORDER BY s.id`);
});

// Every read must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal held-coverage case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-held.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
