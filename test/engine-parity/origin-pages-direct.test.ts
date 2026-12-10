/** Contract: origin scans return live file-backed pages for exactly one source. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('origin scans retain source paths, byte order and bounded body previews',{methods:['listPagesByOriginPath']},async (engine,backend)=>{
  await createSource(engine,backend,'work');
  await engine.putPage('notes/b',{type:'note',title:'B',compiled_truth:'x'.repeat(450),source_path:'b.md'},{sourceId:'work'});
  await engine.putPage('notes/a',{type:'note',title:'A',compiled_truth:'body',source_path:'a.md'},{sourceId:'work'});
  await engine.putPage('notes/plain',{type:'note',title:'Plain',compiled_truth:'body'},{sourceId:'work'});
  const rows=await engine.listPagesByOriginPath('work');
  expect(rows.map(r=>r.slug)).toEqual(['notes/a','notes/b']);
  expect(rows.map(r=>r.source_path)).toEqual(['a.md','b.md']);
  expect(rows[1]!.head).toHaveLength(400);
  expect(rows.every(r=>typeof r.revision==='string')).toBe(true);
  for(const row of rows) expect(row.revision).toBe((await engine.getPage(row.slug,{sourceId:'work'}))!.knowledge_revision!);
  return rows.map(({id,revision,...row})=>row);
});
parityTest('origin scans exclude soft-deleted rows and other sources',{methods:['listPagesByOriginPath']},async engine=>{
  await engine.putPage('notes/a',{type:'note',title:'A',compiled_truth:'body',source_path:'a.md'});
  await engine.softDeletePage('notes/a');
  expect(await engine.listPagesByOriginPath('default')).toEqual([]);
  expect(await engine.listPagesByOriginPath('missing')).toEqual([]);
  return [];
});
