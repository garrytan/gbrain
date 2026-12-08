/** Contract: source reads preserve absent-state sentinels and source-scoped checkout and embedding state. */
import { expect } from 'bun:test';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('watermarks and checkout roots preserve missing source sentinels and configured source paths', {
  methods: ['readWriteWatermarkRow', 'readSourceCheckoutRoot'],
}, async (engine, backend) => {
  expect(await engine.readWriteWatermarkRow('missing')).toEqual({ last_commit: null, last_sync_at: null,
    pending_min: null, pending_count: 0, pending_since: null, newest_sequence: null });
  expect(await engine.readSourceCheckoutRoot('missing', null)).toBeNull();
  await createSource(engine, backend, 'fixture-watermark', {}, '/fixture/source');
  const row = await engine.readSourceCheckoutRoot('fixture-watermark', null);
  expect(row!.root).toBe('/fixture/source');
  expect(typeof row!.incarnation).toBe('string');
  const live = await engine.readWriteWatermarkRow('fixture-watermark');
  expect(Number(live.pending_count)).toBe(0);
  return { root: row!.root, last: live.last_commit, pending: Number(live.pending_count), newest: live.newest_sequence };
});
parityTest('missing embedding summaries preserve empty sources without touching another source', {
  methods: ['readUnembeddedPageSummary'],
}, async engine => {
  const missing = await engine.readUnembeddedPageSummary('missing', 'embedding');
  const present = await engine.readUnembeddedPageSummary('default', 'embedding');
  expect(Number(missing.pages)).toBe(0); expect(missing.oldest).toBeNull(); expect(Number(missing.held)).toBe(0);
  expect(Number(present.pages)).toBe(0); expect(present.oldest).toBeNull(); expect(Number(present.held)).toBe(0);
  return { pages: Number(present.pages), oldest: present.oldest, held: Number(present.held) };
});
