/**
 * Contract: sync holds keep summary, row CAS, conversion order and pass lease isolation across engines.
 * Regression: a different lease must not replace an open pass; a stale hold record must not overwrite a newer hold.
 * Existing integration fixtures include later-part members. These cases use only part-five typed members.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('hold summary and record reads preserve CAS and source incarnation boundaries', {
  methods: ['readSourceIncarnation', 'lockGitHoldSummary', 'adjustGitHoldSummary', 'readGitHoldRow', 'writeGitHoldRow', 'replaceGitHoldRow', 'deleteGitHoldRow', 'countGitHolds', 'readGitHoldRecords', 'readGitHoldReportInputs', 'readGitHoldListingRows', 'readGitHoldCodeCountRows', 'readGitImageHoldCountRows', 'readGitHoldRetryRequest'],
}, async engine => {
  const inc = (await engine.readSourceIncarnation('default'))!.incarnation;
  expect(await engine.lockGitHoldSummary('default', inc)).toBe(0);
  const weights = { stale: 0, images: 1, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
  const record = { source_id: 'default', incarnation: inc, path: 'a.md', code: 'image', run_id: 'run-a' };
  await engine.writeGitHoldRow('default', inc, 'a.md', record);
  await engine.adjustGitHoldSummary('default', inc, 1, weights);
  expect(await engine.countGitHolds('default', inc)).toBe(1);
  expect(await engine.replaceGitHoldRow('default', inc, 'a.md', { bad: true }, record)).toBe(false);
  const next = { ...record, code: 'invalid_fence' };
  expect(await engine.replaceGitHoldRow('default', inc, 'a.md', record, next)).toBe(true);
  expect(await engine.readGitHoldRow<typeof next>('default', inc, 'a.md')).toEqual(next);
  expect((await engine.readGitHoldRecords({ sourceIds: ['default'], runId: 'run-a' })).map(r => r.record)).toEqual([next]);
  expect(await engine.readGitHoldCodeCountRows(['default'])).toEqual([{ source_id: 'default', code: 'invalid_fence', n: 1 }]);
  expect(await engine.readGitImageHoldCountRows(['default'])).toEqual([{ source_id: 'default', images: 1 }]);
  const listing = await engine.readGitHoldListingRows(['default'], 5);
  expect(listing.length).toBe(1);
  const report = await engine.readGitHoldReportInputs('default', `default:${inc}`);
  expect(report.summary?.count).toBe(1);
  expect(await engine.readGitHoldRetryRequest('missing')).toBeNull();
  await engine.deleteGitHoldRow('default', inc, 'a.md');
  await engine.adjustGitHoldSummary('default', inc, -1, Object.fromEntries(Object.entries(weights).map(([k,v]) => [k,-v])) as typeof weights);
  return { count: await engine.countGitHolds('default', inc), missing: await engine.readGitHoldRow('default', inc, 'a.md'), wrongIncarnation: await engine.readGitHoldRow('default', 'other', 'a.md'), scoped: await engine.readGitHoldRecords({ sourceIds: [] }) };
});
parityTest('pass row leases and conversions retain newest current-incarnation state', {
  methods: ['readSourceIncarnation', 'writeSyncPassRow', 'readSyncPassRow', 'readLiveSyncPassRows', 'recordSyncConversion', 'readSyncConversionRows'],
}, async engine => {
  const inc = (await engine.readSourceIncarnation('default'))!.incarnation;
  const value: { source_id: string; incarnation: string; lease_token: string; telemetry: { outcome: string; started_at?: string }; step: number } = { source_id: 'default', incarnation: inc, lease_token: 'first', telemetry: { outcome: 'open' }, step: 1 };
  expect(await engine.writeSyncPassRow('default', inc, value, { onlyOpen: true })).toBe(false);
  expect(await engine.writeSyncPassRow('default', inc, value, { pin: true, clock: true })).toBe(true);
  expect((await engine.readSyncPassRow<typeof value>('default', inc))!.value!.telemetry.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(await engine.writeSyncPassRow('default', inc, { ...value, lease_token: 'other' })).toBe(false);
  expect(await engine.writeSyncPassRow('default', inc, Object.assign({}, value, { step: 2, telemetry: { outcome: 'open', started_at: 'kept' } }))).toBe(true);
  const row = await engine.readSyncPassRow<typeof value>('default', inc);
  expect(row!.value!.step).toBe(2);
  expect(row!.updated_at).toBeInstanceOf(Date);expect(row!.read_at).toBeInstanceOf(Date);
  expect((await engine.readLiveSyncPassRows(['default'])).length).toBe(1);
  for (const n of [1,2]) await engine.recordSyncConversion('default', inc, { request_id: `r${n}`, path: null, slug: null, run_id: 'run', outcome: 'held', converted_at: '2026-11-01T00:00:00.000Z' });
  const rows = await engine.readSyncConversionRows<{ request_id: string }>(['default']);
  const requests = rows[0].conversions!.map(r => r.request_id);
  expect(requests).toEqual(['r2','r1']);
  return { requests, step: row!.value!.step, missing: await engine.readSyncPassRow('default', 'other'), scoped: await engine.readLiveSyncPassRows([]) };
});
