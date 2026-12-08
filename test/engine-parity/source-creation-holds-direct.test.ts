/** Contract: source creation preserves JSON; page-size holds retain source and slug filters. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('source creation preserves configuration and its exclusive lock has no read result', {
  methods: ['insertSource', 'readSourceRow', 'lockSourceForUpdate'],
}, async engine => {
  await engine.insertSource({ id: 'fixture-source', name: 'Fixture Source', local_path: '/fixture/repo', config: { nested: { active: true }, labels: ['fixture'] } });
  const row = await engine.readSourceRow('fixture-source');
  expect(row!.config).toEqual({ nested: { active: true }, labels: ['fixture'] });
  expect(row!.local_path).toBe('/fixture/repo');
  await engine.lockSourceForUpdate('fixture-source');
  await engine.lockSourceForUpdate('missing');
  return row;
});
parityTest('page embedding holds retain size source and slug filters', {
  methods: ['putPage', 'getPage', 'readPageSizeRows', 'holdPageEmbedding'],
}, async engine => {
  await engine.putPage('notes/size', { type: 'note', title: 'Size fixture', compiled_truth: 'fixture body', timeline: '' });
  const page = (await engine.getPage('notes/size'))!;
  expect(await engine.readPageSizeRows('default', 1000, null)).toEqual([]);
  expect((await engine.readPageSizeRows('default', 1, null)).map(r => r.slug)).toEqual(['notes/size']);
  await engine.holdPageEmbedding(Number(page.id), 'fixture_hold');
  await engine.holdPageEmbedding(Number(page.id), 'fixture_replaced');
  const rows = await engine.readPageSizeRows('default', 1000, ['notes/size']);
  expect(rows.map(r => ({ slug: r.slug, state: r.state, reason: r.reason }))).toEqual([{ slug: 'notes/size', state: 'held', reason: 'fixture_replaced' }]);
  expect(await engine.readPageSizeRows('missing', 1, null)).toEqual([]);
  expect(await engine.readPageSizeRows('default', 1, [])).toEqual([]);
  return rows.map(r => ({ ...r, bytes: Number(r.bytes) }));
});
