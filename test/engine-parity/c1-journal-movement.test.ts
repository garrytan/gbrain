/**
 * C1 journal parity: the managed-source movement read (persistence/sync-movement.ts `readSourceMovement`), which the
 * writer status a `remember` or `put_pages` write reports while it waits runs, on every arm (PGLite always; Postgres
 * with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the movement bindings are the active sources bound to a worktree, in source id order, each with its
 *    worktree, source incarnation and the worktree's owner host (null when unowned); a source with no binding is
 *    omitted, and `sourceIds` narrows the list. A movement read for sources with no binding is empty.
 *  - Regression: on a Rust brain the binding read sent raw SQL through `executeRaw`, which the Rust engine never
 *    serves, so the movement read refused.
 *  - Why existing coverage misses it: test/sync-movement.test.ts drives the read on PGLite only, and no parity file
 *    calls it.
 *  - Seam: none. Real engines; bindings are seeded through the typed worktree claim store. Worktree ids and
 *    incarnations differ per engine, so the case compares them by identity with the seeded values.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { SOURCE_BINDINGS_MOVEMENT_SQL } from '../../src/core/engine-sql/doctor-persistence.ts';
import { readSourceMovement } from '../../src/core/persistence/sync-movement.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HOST = 'c1000000-0000-4000-8000-00000000b001';

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

describe('engine parity: C1 journal source movement', () => {
  parityTest('the movement bindings list each bound source in id order with its worktree owner', {
    methods: ['listSourceBindingsForMovement'],
    timeout: 60000,
  }, async (engine, backend) => {
    const owned = await seedWorktree(engine, HOST);
    const unowned = await seedWorktree(engine, null);
    const seeded = {
      'c1mv-alpha': { incarnation: await seedSource(engine, backend, 'c1mv-alpha'), worktree: owned },
      'c1mv-beta': { incarnation: await seedSource(engine, backend, 'c1mv-beta'), worktree: unowned },
      'c1mv-gamma': { incarnation: await seedSource(engine, backend, 'c1mv-gamma'), worktree: owned },
    };
    await seedSource(engine, backend, 'c1mv-unbound');
    for (const [id, s] of Object.entries(seeded)) await seedSourceBinding(engine, id, s.incarnation, s.worktree, id);
    const ours = (id: string) => id.startsWith('c1mv-');
    const shape = (rows: Awaited<ReturnType<typeof engine.listSourceBindingsForMovement>>) => rows.filter(r => ours(r.source_id)).map(r => {
      const s = seeded[r.source_id as keyof typeof seeded];
      return {
        source_id: r.source_id,
        worktree: r.worktree_id.toLowerCase() === s?.worktree.toLowerCase() ? (s.worktree === owned ? 'owned' : 'unowned') : r.worktree_id,
        incarnation: String(r.source_incarnation).toLowerCase() === s?.incarnation.toLowerCase(),
        owner_host_id: r.owner_host_id === null ? null : r.owner_host_id.toLowerCase(),
      };
    });
    const answers = {
      all: shape(await strictly(() => engine.listSourceBindingsForMovement(null))),
      narrowed: shape(await strictly(() => engine.listSourceBindingsForMovement(['c1mv-gamma', 'c1mv-beta', 'c1mv-unbound']))),
      unbound: await strictly(() => engine.listSourceBindingsForMovement(['c1mv-unbound'])),
      movementUnbound: await strictly(() => readSourceMovement(engine, { sourceIds: ['c1mv-unbound'] })),
    };
    expect(answers).toEqual({
      all: [
        { source_id: 'c1mv-alpha', worktree: 'owned', incarnation: true, owner_host_id: HOST },
        { source_id: 'c1mv-beta', worktree: 'unowned', incarnation: true, owner_host_id: null },
        { source_id: 'c1mv-gamma', worktree: 'owned', incarnation: true, owner_host_id: HOST },
      ],
      narrowed: [
        { source_id: 'c1mv-beta', worktree: 'unowned', incarnation: true, owner_host_id: null },
        { source_id: 'c1mv-gamma', worktree: 'owned', incarnation: true, owner_host_id: HOST },
      ],
      unbound: [],
      movementUnbound: [],
    });
    return answers;
  });
});

// The binding read moved behind the engine member; its text must stay the statement sync-movement.ts ran.
test('the movement binding read is the statement sync-movement.ts ran', () => {
  expect(SOURCE_BINDINGS_MOVEMENT_SQL).toBe(`SELECT b.source_id, b.worktree_id::text AS worktree_id, b.source_incarnation::text AS source_incarnation, w.owner_host_id::text AS owner_host_id
    FROM persistence_source_bindings b JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation
    JOIN persistence_worktrees w ON w.id=b.worktree_id WHERE ($1::text[] IS NULL OR b.source_id=ANY($1::text[])) ORDER BY b.source_id`);
});

// Every read must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal movement case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-movement.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
