/**
 * Contract: typed checkpoint writers preserve insert-once and trend-day semantics on all engines.
 * Regression: replaying a sync run must not shift its counts into a later day.
 * Existing tests use raw statements or exercise reads only. No raw SQL seam is used here.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());

parityTest('checkpoint insertion is idempotent and source listing preserves JSON and scope', {
  methods: ['insertOpCheckpointIfAbsent', 'listSourceCheckpointRecords', 'readOpCheckpointRecord'],
}, async engine => {
  const op = 'parity-insert-once';
  const first = await engine.insertOpCheckpointIfAbsent(op, 'a', [{ source_id: 'default', nested: { keys: [1, true, null] } }]);
  const again = await engine.insertOpCheckpointIfAbsent(op, 'a', [{ source_id: 'other' }]);
  await engine.insertOpCheckpointIfAbsent(op, 'b', [{ source_id: 'other', v: 2 }]);
  await engine.insertOpCheckpointIfAbsent(op, 'empty', []);
  expect(first).toBe(true); expect(again).toBe(false);
  const scoped = await engine.listSourceCheckpointRecords(op, ['default']);
  expect(scoped).toEqual([{ fingerprint: 'a', record: { source_id: 'default', nested: { keys: [1, true, null] } } }]);
  return { first, again, scoped, all: await engine.listSourceCheckpointRecords(op, null), none: await engine.listSourceCheckpointRecords(op, []), stored: (await engine.readOpCheckpointRecord(op, 'a'))?.completed_keys };
});

parityTest('a resumed sync run replaces its counts but retains the first day', {
  methods: ['upsertFenceTrendRunRecord', 'readFenceTrendRecords', 'readOpCheckpointRecord'],
}, async engine => {
  const op = 'fence-trend';
  await engine.upsertFenceTrendRunRecord(op, 'run-a', { source_id: 'default', day: '2026-11-01', count: 2 });
  await engine.upsertFenceTrendRunRecord(op, 'run-a', { source_id: 'default', day: '2026-11-03', count: 5 });
  const rows = await engine.readFenceTrendRecords(op, ['default'], '2026-11-01');
  expect(rows).toEqual([{ source_id: 'default', day: '2026-11-01', count: 5 }]);
  return { rows, later: await engine.readFenceTrendRecords(op, ['default'], '2026-11-02'), stored: (await engine.readOpCheckpointRecord(op, 'run-a'))?.completed_keys };
});
