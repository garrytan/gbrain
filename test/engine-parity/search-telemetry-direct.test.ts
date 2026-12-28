/** Contract: explicit search counter writes aggregate by mode and intent, with an inclusive date window. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const bucket = {date:'2026-01-02',mode:'keyword',intent:'lookup',count:2,sum_results:4,sum_tokens:10,sum_budget_dropped:1,cache_hit:1,cache_miss:1,sum_rank1_score:1.5,count_rank1:2,rank1_lt_solid:0,rank1_solid:1,rank1_high:1};
parityTest('search telemetry adds repeated buckets and retains counter sums', {methods:['recordSearchTelemetry','readSearchStats']}, async engine => {
  await engine.recordSearchTelemetry(bucket);
  await engine.recordSearchTelemetry(bucket);
  const rows = await engine.readSearchStats('2026-01-02');
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect(row.count).toBe(4);
  expect(row.sum_results).toBe(8);
  expect(row.sum_tokens).toBe(20);
  expect(row.sum_rank1_score).toBe(3);
  expect(row.cache_hit).toBe(2);
  expect(Number.isFinite(Date.parse(row.first_seen))).toBe(true);
  expect(Number.isFinite(Date.parse(row.last_seen))).toBe(true);
  const {first_seen,last_seen,...stable} = row;
  return stable;
});
parityTest('search telemetry honors date cutoff and keeps modes separate', {methods:['recordSearchTelemetry','readSearchStats']}, async engine => {
  await engine.recordSearchTelemetry(bucket);
  await engine.recordSearchTelemetry({...bucket,date:'2026-01-03',mode:'hybrid'});
  const rows = await engine.readSearchStats('2026-01-03');
  expect(rows.map(r => r.mode)).toEqual(['hybrid']);
  expect(await engine.readSearchStats('2026-01-04')).toEqual([]);
  return rows.map(({first_seen,last_seen,...stable}) => stable);
});
