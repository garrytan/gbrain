/** Contract: fact purge take plans match claim hashes within source and subject boundaries and return ordered IDs. */
import { createHash } from 'node:crypto';
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const hash = createHash('sha256').update('fixture claim').digest('hex');
parityTest('fact purge take planning selects exact claim hashes within source and subject boundaries', {
  methods: ['planFactPurgeTakes','putPage','getPage','addTakesBatch'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default','other']) {
    await engine.putPage('notes/takes', { type:'note', title:'Fixture', compiled_truth:'body', frontmatter:{} }, { sourceId });
    const page = await engine.getPage('notes/takes', { sourceId });
    await engine.addTakesBatch([{ page_id:page!.id, row_num:1, claim:'Fixture claim', kind:'fact', holder:'notes/holder' }]);
  }
  const spec = { sourceId:'default', factIds:[], factHash:hash, subject:'notes/takes' };
  const rows = await engine.planFactPurgeTakes(spec);
  expect(rows).toHaveLength(1);
  const page = await engine.getPage('notes/takes', { sourceId:'default' });
  expect(rows[0]!.page_id).toBe(page!.id);
  expect(await engine.planFactPurgeTakes({ ...spec, subject:'notes/other' })).toEqual([]);
  expect(await engine.planFactPurgeTakes({ ...spec, factHash:'absent' })).toEqual([]);
  expect(await engine.planFactPurgeTakes({ ...spec, subject:'*' })).toEqual(rows);
  return { count:rows.length };
});
parityTest('fact purge take planning returns no candidates when the source has no takes', {
  methods: ['planFactPurgeTakes'],
}, async engine => {
  expect(await engine.planFactPurgeTakes({ sourceId:'default', factIds:[], factHash:hash, subject:'*' })).toEqual([]);
  return [];
});
