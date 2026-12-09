/** Contract: missing reference lists count live origins, filter by origin source, and omit resolved targets. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
const { parityTest } = parityArms(testBackends());
async function origin(engine: BrainEngine, backend: string, slug: string, sourceId: string, target: string) {
  const page = await engine.putPage(slug, { type:'note', title:slug, compiled_truth:'fixture' }, { sourceId });
  const replacement = { rows:[{ producer:'body' as const, ref_kind:'slug' as const, target_source_id:sourceId, target_ref:target, link_type:'mentions', context:'fixture' }], producers:['body' as const], readAt:'2026-01-02T03:04:05.678Z' };
  if (backend === 'rust') await (engine as RustEngine).openStore('listWantedPages').brain.replaceWantedLinkRows({ pageId:Number(page.id), sourceId },replacement);
  else await engine.replaceWantedLinkRows({ pageId:Number(page.id), sourceId }, replacement);
}
parityTest('missing references count live origins and obey source scope and paging', { methods:['listWantedPages'] }, async (engine, backend) => {
  await createSource(engine,backend,'work');
  await origin(engine,backend,'notes/a','default','missing/z');
  await origin(engine,backend,'notes/b','default','missing/z');
  await origin(engine,backend,'notes/c','default','missing/a');
  await origin(engine,backend,'notes/d','work','missing/b');
  const query = { limit:10,offset:0 };
  const all = await engine.listWantedPages(query);
  expect(all.total).toBe(3);
  expect(all.rows.map(r => [r.target,r.referenced_by])).toEqual([['missing/z',2],['missing/a',1],['missing/b',1]]);
  const scoped = await engine.listWantedPages({ ...query,sourceIds:['default'],limit:1,offset:1 });
  expect(scoped.total).toBe(2);
  expect(scoped.rows.map(r => r.target)).toEqual(['missing/a']);
  await engine.softDeletePage('notes/b');
  const live = await engine.listWantedPages({ ...query,sourceId:'default' });
  expect(live.rows.find(r => r.target === 'missing/z')?.sample_origins).toEqual([{slug:'notes/a',source_id:'default'}]);
  for (const row of all.rows) expect(Number.isFinite(Date.parse(row.first_seen))).toBe(true);
  return { targets:all.rows.map(r => r.target),scoped:scoped.rows.map(r => r.target),live:live.rows.map(r => [r.target,r.referenced_by]) };
});
parityTest('missing references omit resolved targets and return an empty page beyond the offset', { methods:['listWantedPages'] }, async (engine, backend) => {
  await origin(engine,backend,'notes/a','default','missing/z');
  expect((await engine.listWantedPages({limit:1,offset:9}))).toEqual({total:1,rows:[]});
  await engine.putPage('missing/z',{type:'note',title:'Resolved',compiled_truth:'fixture'});
  const result = await engine.listWantedPages({limit:10,offset:0});
  expect(result).toEqual({total:0,rows:[]});
  return result;
});
