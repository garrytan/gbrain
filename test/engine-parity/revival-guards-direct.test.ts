/** Contract: revival reads list only soft-deleted pages with exact slug and source; segment storage presence stays boolean. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('revival reads list only soft-deleted pages in source order and retain exact slug fences', {
  methods: ['listRevivalPages', 'putPage', 'softDeletePage'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default','other']) await engine.putPage('notes/revival', { type: 'note', title: 'Fixture', compiled_truth: 'body', frontmatter: {} }, { sourceId });
  expect(await engine.listRevivalPages('notes/revival', null)).toEqual([]);
  await engine.softDeletePage('notes/revival', { sourceId: 'default' });
  const rows = await engine.listRevivalPages('notes/revival', null);
  expect(rows.map(r => r.source_id)).toEqual(['default']);
  expect(await engine.listRevivalPages('notes/revival', 'other')).toEqual([]);
  expect(await engine.listRevivalPages('notes/absent', null)).toEqual([]);
  return rows.map(r => r.source_id);
});
parityTest('segment storage presence reports no stored segments or stagings', {
  methods: ['hasSegmentStorage'],
}, async engine => {
  expect(await engine.hasSegmentStorage()).toBe(false);
  return await engine.hasSegmentStorage();
});
