/** Contract: handover reader scans match live page principals and apply the requested limit. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
parityTest('handover reads find pages for an exact reader principal and obey limits',{methods:['listHandoverReaderPages']},async engine => {
  await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'fixture',frontmatter:{readable_by:['member:fixture']}});
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture',frontmatter:{readable_by:['member:fixture']}});
  const rows = await engine.listHandoverReaderPages(['member:fixture'],1);
  expect(rows.map(r => r.slug)).toEqual(['notes/a']);
  expect(await engine.listHandoverReaderPages(['member:other'],10)).toEqual([]);
  return rows.map(({id,...r}) => r);
});
parityTest('handover reads exclude deleted pages',{methods:['listHandoverReaderPages']},async engine => {
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture',frontmatter:{readable_by:['member:fixture']}});
  await engine.softDeletePage('notes/a');
  expect(await engine.listHandoverReaderPages(['member:fixture'],10)).toEqual([]);
  return [];
});
parityTest('member-source reads refuse when Rust has no binding store',{methods:['listMemberSourceRows']},async (engine,backend) => {
  if(backend==='rust')return refusal(()=>engine.listMemberSourceRows(null));
  expect(await engine.listMemberSourceRows(null)).toEqual([]);
  expect(await engine.listMemberSourceRows('fixture')).toEqual([]);
  return [];
});
