/**
 * Contract: a forecast journal that needs SQL-only coverage refuses before raw SQL runs.
 * Regression: Rust reached executeRaw in coverageIntervals after reading predictions and horizons.
 * Existing coverage: parity records a raw_sql stop but does not prove where the refusal happens.
 * Seam: narrow engine double; any raw SQL call fails the test, and the typed refusal names the journal.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readForecastJournal } from '../src/core/forecast-journal.ts';

test('forecast journal refuses unsupported coverage before it attempts raw SQL', async () => {
  let rawCalls = 0;
  const engine = {
    capabilities: new Set(['takes', 'belief_ledger']),
    readForecastPredictions: async () => [{ id: 1, source_id: 'default', page_slug: 'notes/example', row_num: 1,
      claim: 'Example will ship', kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2026-01-01',
      resolved_quality: null, resolved_at: null, resolved_by: null, resolved_source: null }],
    listTakeHorizons: async () => [],
    executeRaw: async () => { rawCalls++; throw new Error('unexpected raw SQL'); },
  } as unknown as BrainEngine;
  const error = await readForecastJournal(engine, { asOf: new Date('2026-10-16T00:00:00Z') }).then(
    () => null, (caught: unknown) => caught as { code: string; message: string });
  expect(rawCalls).toBe(0);
  expect(error?.code).toBe('engine_capability_missing');
  expect(error?.message).toContain('forecast journal coverage');
});
