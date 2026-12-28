/** Contract: chain anchor reads enforce exact slug, live status and explicit source policy, with deterministic source ordering. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('chain anchor reads enforce single and multiple source scopes and soft deletion', {
  methods: ['resolveChainAnchorRows','putPage','softDeletePage'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  for (const sourceId of ['default','other']) await engine.putPage('notes/anchor', { type:'note', title:'Fixture', compiled_truth:'body', frontmatter:{} }, { sourceId });
  expect((await engine.resolveChainAnchorRows('notes/anchor', {})).map(r => r.source_id)).toEqual(['default','other']);
  expect((await engine.resolveChainAnchorRows('notes/anchor', { sourceId:'other' })).map(r => r.source_id)).toEqual(['other']);
  expect((await engine.resolveChainAnchorRows('notes/anchor', { sourceIds:[] })).map(r => r.source_id)).toEqual(['default','other']);
  await engine.softDeletePage('notes/anchor', { sourceId:'default' });
  const rows = await engine.resolveChainAnchorRows('notes/anchor', { sourceIds:['other','default'] });
  expect(rows.map(r => r.source_id)).toEqual(['other']);
  return rows.map(r => r.source_id);
});
parityTest('chain anchor reads apply exact slug matching under the private-page policy', {
  methods: ['resolveChainAnchorRows','putPage'],
}, async engine => {
  await engine.putPage('notes/open', { type:'note', title:'Fixture', compiled_truth:'body', frontmatter:{} });
  expect(await engine.resolveChainAnchorRows('notes/%', { excludePrivate:true })).toEqual([]);
  expect(await engine.resolveChainAnchorRows('notes/missing', { excludePrivate:true })).toEqual([]);
  const rows = await engine.resolveChainAnchorRows('notes/open', { excludePrivate:true });
  expect(rows.map(r => r.source_id)).toEqual(['default']);
  return rows.map(r => r.source_id);
});
