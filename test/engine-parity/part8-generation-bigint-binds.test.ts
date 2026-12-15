/**
 * Engine parity: the bigint binds of the generation writes read a JavaScript number past 2^53 as the SQL engines bind it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: PGLite and Postgres bind a JavaScript number as the digits `String(n)` prints, and Postgres reads those
 *    digits with `int8in`. So `2**62` is the bigint `4611686018427388000` (not the exact double, `4611686018427387904`),
 *    `2**53 + 2` is itself, `-(2**63)` and `2**63` print digits past the range and fail 22003, and a fraction fails
 *    22P02. `activateGenerationRows` binds `liveId`, `input_size` and `restore_of`, and `recordHeldGenerationRow` binds
 *    `input_size`; each answers the same value or the same refusal on every arm, and a refused write leaves no row.
 *  - Regression: the Rust store took any double of the bigint range and stored its exact value, so past 2^53 a `liveId`
 *    named a different id than the SQL engines read (a predecessor imported with a high id was missed), and it took
 *    `-(2**63)` as `i64::MIN` where the SQL engines refuse it. The store now reads the printed digits, and the adapters
 *    check each bigint bind first so every arm answers Postgres's own code and text.
 *  - Why existing coverage misses it: the generation cases bind small ids and sizes. The stored value past 2^53 reads
 *    back through `Number()`, which cannot tell the two spellings apart, so the predecessor lookup by a high `liveId` is
 *    pinned by the store's own test (`activate_supersedes_a_live_row_named_by_the_digits_javascript_prints`).
 *  - Seam: none. The real members.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const KIND = 'bigint_binds';

/** A value, or the rejection as `{ code, message }`. */
async function settled<T>(run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try { return { value: await run() }; }
  catch (error) { return { ...rejectionOf(error), message: error instanceof Error ? error.message : String(error) }; }
}

const at = (ownerKey: string) => ({ sourceId: 'default', kind: KIND, ownerKey });
const activation = (inputSize: number | null, restoreOf: number | null) => ({ generation: 1, runId: null, operationId: 'op',
  inputPin: null, inputSize, completeness: '{}', setHash: 'h', restoreOf, activationId: null, locator: null });

const MIN = { code: '22003', message: 'value "-9223372036854776000" is out of range for type bigint' };
const MAX = { code: '22003', message: 'value "9223372036854776000" is out of range for type bigint' };
const FRACTION = { code: '22P02', message: 'invalid input syntax for type bigint: "1.5"' };

describe('engine parity: generation bigint binds past 2^53', () => {
  parityTest('activateGenerationRows reads liveId, input_size and restore_of as the digits JavaScript prints, and refuses what Postgres refuses',
    { methods: ['activateGenerationRows', 'readLiveGenerationRow'] },
    async (engine: BrainEngine) => {
      const activate = (owner: string, liveId: number | null, inputSize: number | null, restoreOf: number | null) =>
        settled(async () => { await engine.activateGenerationRows(at(owner), liveId, activation(inputSize, restoreOf), []); });
      const out = {
        large: await activate('large', null, 2 ** 62, 2 ** 62),
        nearSafe: await activate('near-safe', null, 2 ** 53 + 2, 2 ** 53 + 2),
        liveLarge: await activate('live-large', 2 ** 62, 1, null),
        liveMin: await activate('live-min', -(2 ** 63), 1, null),
        liveMax: await activate('live-max', 2 ** 63, 1, null),
        liveFraction: await activate('live-fraction', 1.5, 1, null),
        sizeMin: await activate('size-min', null, -(2 ** 63), null),
        sizeMax: await activate('size-max', null, 2 ** 63, null),
        sizeFraction: await activate('size-fraction', null, 1.5, null),
        restoreMin: await activate('restore-min', null, 1, -(2 ** 63)),
        restoreMax: await activate('restore-max', null, 1, 2 ** 63),
        restoreFraction: await activate('restore-fraction', null, 1, 1.5),
      };
      expect(out).toEqual({
        large: { value: undefined },
        nearSafe: { value: undefined },
        liveLarge: { value: undefined },
        liveMin: MIN,
        liveMax: MAX,
        liveFraction: FRACTION,
        sizeMin: MIN,
        sizeMax: MAX,
        sizeFraction: FRACTION,
        restoreMin: MIN,
        restoreMax: MAX,
        restoreFraction: FRACTION,
      });
      const live: Record<string, number | null> = {};
      for (const owner of ['large', 'near-safe', 'live-large', 'live-min', 'live-max', 'live-fraction', 'size-min', 'size-max',
        'size-fraction', 'restore-min', 'restore-max', 'restore-fraction']) {
        const row = await engine.readLiveGenerationRow(at(owner));
        if (row) live[owner] = row.input_size;
      }
      expect(live).toEqual({ large: 2 ** 62, 'near-safe': 2 ** 53 + 2, 'live-large': 1 });
      return { out, live };
    });

  parityTest('recordHeldGenerationRow reads input_size as the digits JavaScript prints, and refuses what Postgres refuses',
    { methods: ['recordHeldGenerationRow', 'listHeldGenerationRows'] },
    async (engine: BrainEngine) => {
      const held = (owner: string, inputSize: number) => settled(() => engine.recordHeldGenerationRow(at(owner),
        { holdId: `hold-${owner}`, runId: null, inputPin: null, inputSize, setHash: 'hs', reason: 'shrunk', context: '{}', proposal: null, proposalBytes: 0 }));
      const out = {
        large: await held('large', 2 ** 62),
        nearSafe: await held('near-safe', 2 ** 53 + 2),
        min: await held('min', -(2 ** 63)),
        max: await held('max', 2 ** 63),
        fraction: await held('fraction', 1.5),
      };
      expect(out).toEqual({ large: { value: undefined }, nearSafe: { value: undefined }, min: MIN, max: MAX, fraction: FRACTION });
      const owners = (await engine.listHeldGenerationRows(['default'], KIND, {})).map(row => row.owner_key).sort();
      expect(owners).toEqual(['large', 'near-safe']);
      return { out, owners };
    });
});
