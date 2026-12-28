/** Contract: live slug sources use exact slug equality, exclude soft deletes and sort source IDs in byte order. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('live slug sources sort source IDs and exclude soft-deleted copies', {
  methods: ['listLiveSlugSourceIds', 'putPage', 'softDeletePage'],
}, async (engine, backend) => {
  for (const source of ['z-last','a-first']) await createSource(engine, backend, source);
  for (const sourceId of ['z-last','default','a-first']) await engine.putPage('notes/shared', { type:'note', title:'Fixture', compiled_truth:'body', frontmatter:{} }, { sourceId });
  expect(await engine.listLiveSlugSourceIds('notes/shared')).toEqual(['a-first','default','z-last']);
  await engine.softDeletePage('notes/shared', { sourceId:'default' });
  const rows = await engine.listLiveSlugSourceIds('notes/shared');
  expect(rows).toEqual(['a-first','z-last']);
  return rows;
});
parityTest('live slug sources do not interpret wildcard characters or prefixes', {
  methods: ['listLiveSlugSourceIds', 'putPage'],
}, async engine => {
  await engine.putPage('notes/exact', { type:'note', title:'Fixture', compiled_truth:'body', frontmatter:{} });
  for (const slug of ['notes/%','notes/_','notes/exac','notes/absent']) expect(await engine.listLiveSlugSourceIds(slug)).toEqual([]);
  return await engine.listLiveSlugSourceIds('notes/exact');
});
