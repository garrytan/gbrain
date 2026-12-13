/** Doctor counter reads preserve SQL rows and serve Rust's existing checkpoint records without raw SQL. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readSoakCounters, SOAK_COUNTERS_OP } from '../../src/core/persistence/soak-counters.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const NOW = Date.parse('2026-01-10T12:00:00Z');
const DAYS = ['2026-01-10', '2026-01-09', '2026-01-08', '2026-01-07', '2026-01-06', '2026-01-05', '2026-01-04'];
const SQL = 'SELECT completed_keys->0 AS counts FROM op_checkpoints WHERE op=$1 AND fingerprint=ANY($2::text[])';

function observed(engine: BrainEngine) {
  const raw: unknown[][] = [], typed: unknown[][] = [];
  const reader = new Proxy(engine, { get(target, key) {
    const value = Reflect.get(target, key);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      if (key === 'executeRaw') raw.push(args);
      if (key === 'readOpCheckpointRecords') typed.push(args);
      return value.apply(target, args);
    };
  } });
  return { reader, raw, typed };
}
async function strictRead(engine: BrainEngine, days = 7) {
  // A capability refusal must fail the test, not become the harness's expected Rust stop.
  try { return await readSoakCounters(engine, days, NOW); }
  catch (error) { throw new Error(`doctor counter read failed: ${(error as Error).message}`, { cause: error }); }
}

parityTest('doctor counters preserve nonzero multi-day totals and operation/window isolation', {
  methods: ['writeOpCheckpointRecords'],
}, async (engine, backend) => {
  await engine.writeOpCheckpointRecords(SOAK_COUNTERS_OP, [
    { fingerprint: DAYS[0]!, record: { day: DAYS[0], sync_non_plain: 2, repair_apply: '3', file_drift_hold: 4 } },
    { fingerprint: DAYS[6]!, record: { day: DAYS[6], needs_human: 5, file_drift_apply: '6' } },
    { fingerprint: '2026-01-03', record: { day: '2026-01-03', needs_human: 999 } },
    { fingerprint: '2026-01-11', record: { day: '2026-01-11', file_drift_hold: 999 } },
  ]);
  await engine.writeOpCheckpointRecords('unrelated-op', [{ fingerprint: DAYS[0]!, record: { day: DAYS[0], needs_human: 999 } }]);
  const { reader, raw, typed } = observed(engine);
  const result = await strictRead(reader);
  expect(result).toEqual({ window_days: 7, since: '2026-01-04T00:00:00.000Z',
    interventions: { sync_non_plain: 2, repair_apply: 3, unblock_apply: 0, retry_held: 0, needs_human: 5, total: 10 },
    content_decisions: { file_drift_apply: 6, file_drift_hold: 4, total: 10 },
    by_day: [ { day: '2026-01-04', interventions: 5, content_decisions: 6 }, { day: '2026-01-10', interventions: 5, content_decisions: 4 } ],
  });
  expect(raw).toEqual(backend === 'rust' ? [] : [[SQL, [SOAK_COUNTERS_OP, DAYS]]]);
  expect(typed).toEqual(backend === 'rust' ? [[SOAK_COUNTERS_OP, DAYS]] : []);
  return result;
});

parityTest('doctor counters distinguish absent days from malformed stored counter values', {
  methods: ['writeOpCheckpointRecords'],
}, async engine => {
  const empty = await strictRead(engine);
  expect(empty.interventions.total).toBe(0);
  expect(empty.content_decisions.total).toBe(0);
  expect(empty.by_day).toEqual([]);
  await engine.writeOpCheckpointRecords(SOAK_COUNTERS_OP, [
    { fingerprint: DAYS[0]!, record: { day: 'stored-day', sync_non_plain: 'bad', repair_apply: -2, file_drift_hold: true } },
  ]);
  const malformed = await strictRead(engine, 1);
  expect(malformed.interventions.total).toBe(-2);
  expect(malformed.content_decisions.total).toBe(1);
  expect(malformed.by_day).toEqual([{ day: 'stored-day', interventions: -2, content_decisions: 1 }]);
  return { empty, malformed };
});

parityTest('doctor counters preserve null first-record errors instead of reporting zero', {
  methods: ['writeOpCheckpointRecords'],
}, async engine => {
  await engine.writeOpCheckpointRecords(SOAK_COUNTERS_OP, [{ fingerprint: DAYS[0]!, record: null }]);
  await expect(readSoakCounters(engine, 7, NOW)).rejects.toBeInstanceOf(TypeError);
  return { rejectedNull: true };
});

parityTest('doctor counters preserve empty checkpoint-array errors instead of reporting zero', {
  methods: ['writeOpCheckpointKeys'],
}, async engine => {
  await engine.writeOpCheckpointKeys(SOAK_COUNTERS_OP, DAYS[0]!, []);
  await expect(readSoakCounters(engine, 7, NOW)).rejects.toBeInstanceOf(TypeError);
  return { rejectedEmptyArray: true };
});

test('doctor counter Rust cases complete comparisons without refused or diverged cases', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-doctor-soak.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
