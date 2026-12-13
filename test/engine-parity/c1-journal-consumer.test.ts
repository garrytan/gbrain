/**
 * C1 journal parity: the statements a `remember` or `put_pages` consumer runs around its own write (persistence/consumer.ts
 * tick phases and its one-shot housekeeping turn), on every arm (PGLite always; Postgres with DATABASE_URL; Rust through
 * test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: persistence/housekeeping-turn.ts `claimHousekeepingTurn` grants a host's turn once: a second claim while
 *    the lease holds is refused, another host gets its own turn, and after `completeHousekeepingTurn` the next claim waits
 *    for the interval (an interval of 0 grants it at once). The op_checkpoints row reads `leased` while held and `done`
 *    once finished.
 *  - Regression: on a Rust brain the turn claim and its completion sent raw SQL through `executeRaw`, which the Rust
 *    engine never serves, so a one-shot command's housekeeping turn refused at its shutdown.
 *  - Why existing coverage misses it: op-checkpoint.test.ts and persistence.test.ts call the engine members
 *    `claimHousekeepingTurn` and `completeHousekeepingTurn` directly, not the wrappers the consumer calls;
 *    write-roundtrips-gbra156.test.ts calls the wrappers on PGLite only.
 *  - Seam: none. Real engines; the wrappers run as the consumer calls them.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { claimHousekeepingTurn, completeHousekeepingTurn, HOUSEKEEPING_TURN_OP } from '../../src/core/persistence/housekeeping-turn.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HOST = 'c1000000-0000-4000-8000-0000000000f1';
const OTHER_HOST = 'c1000000-0000-4000-8000-0000000000f2';

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

describe('engine parity: C1 journal consumer statements', () => {
  parityTest('the housekeeping turn is granted once per host, leased until done, and due again after its interval', {
    methods: ['claimHousekeepingTurn', 'completeHousekeepingTurn', 'readOpCheckpointKeys'],
  }, async engine => {
    const keys = async () => (await engine.readOpCheckpointKeys(HOUSEKEEPING_TURN_OP, HOST)).keys;
    const answers = {
      first: await strictly(() => claimHousekeepingTurn(engine, HOST, 60_000)),
      leasedKeys: await keys(),
      whileLeased: await strictly(() => claimHousekeepingTurn(engine, HOST, 60_000)),
      otherHost: await strictly(() => claimHousekeepingTurn(engine, OTHER_HOST, 60_000)),
      completed: await strictly(() => completeHousekeepingTurn(engine, HOST)).then(() => true),
      doneKeys: await keys(),
      inInterval: await strictly(() => claimHousekeepingTurn(engine, HOST, 600_000)),
      noInterval: await strictly(() => claimHousekeepingTurn(engine, HOST, 0)),
      releasedKeys: await keys(),
    };
    expect(answers).toEqual({ first: true, leasedKeys: ['leased'], whileLeased: false, otherHost: true, completed: true, doneKeys: ['done'],
      inInterval: false, noInterval: true, releasedKeys: ['leased'] });
    return answers;
  });
});

// Every probe must run on the Rust store: a refusal in any of them fails here and in the cases.
test('the Rust arm compares every C1 journal consumer case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-consumer.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
