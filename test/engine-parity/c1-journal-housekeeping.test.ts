/**
 * C1 journal parity: the receipt housekeeping pass (persistence/compaction-pass.ts `housekeepReceipts`) and the reads
 * it starts with, on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the receipt target is the stored `persistence.housekeeping.receipt_target_bytes` as a whole number,
 *    the default (8 GiB) when unset, and an `invalid_params` refusal for any other text. `readStoredConfigValue` is the
 *    stored text of a key, null without a row.
 *  - Regression: on a Rust brain the target read sent raw SQL through `executeRaw`, which the Rust engine never
 *    serves, so housekeeping and doctor's capacity check refused.
 *  - Why existing coverage misses it: test/engine-landing-members-persistence.test.ts calls `readStoredConfigValue` on
 *    PGLite only, and no parity file calls the target read.
 *  - Seam: none. Real engines; config rows are written through `setConfig` and removed through `unsetConfig`.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { describe, expect, test } from 'bun:test';
import { DEFAULT_RECEIPT_TARGET_BYTES, RECEIPT_TARGET_KEY, readReceiptTargetBytes } from '../../src/core/persistence/limits.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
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

/** The error code a call rejects with, or 'resolved'. */
const rejection = (run: () => Promise<unknown>) => run().then(() => 'resolved', (error: unknown) => String((error as { code?: unknown }).code));

describe('engine parity: C1 journal receipt housekeeping', () => {
  parityTest('the receipt target is the stored whole number, the default when unset, and refused when malformed', {
    methods: ['readStoredConfigValue', 'setConfig', 'unsetConfig'],
    timeout: 60000,
  }, async engine => {
    const unset = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await strictly(() => readReceiptTargetBytes(engine)) };
    await engine.setConfig(RECEIPT_TARGET_KEY, '1048576');
    const set = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await strictly(() => readReceiptTargetBytes(engine)) };
    await engine.setConfig(RECEIPT_TARGET_KEY, '0');
    const off = await strictly(() => readReceiptTargetBytes(engine));
    await engine.setConfig(RECEIPT_TARGET_KEY, '12 GB');
    const malformed = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await rejection(() => readReceiptTargetBytes(engine)) };
    await engine.unsetConfig(RECEIPT_TARGET_KEY);
    const cleared = { stored: await strictly(() => engine.readStoredConfigValue(RECEIPT_TARGET_KEY)), target: await strictly(() => readReceiptTargetBytes(engine)) };
    const answers = { unset, set, off, malformed, cleared };
    expect(answers).toEqual({
      unset: { stored: null, target: DEFAULT_RECEIPT_TARGET_BYTES },
      set: { stored: '1048576', target: 1048576 },
      off: 0,
      malformed: { stored: '12 GB', target: 'invalid_params' },
      cleared: { stored: null, target: DEFAULT_RECEIPT_TARGET_BYTES },
    });
    return answers;
  });
});

// Every read must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal housekeeping case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-housekeeping.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
