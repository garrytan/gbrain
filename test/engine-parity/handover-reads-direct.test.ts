/** Contract: handover reader scans match live page principals and apply the requested limit. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
parityTest('handover reads find pages for an exact reader principal and obey limits',{methods:['listHandoverReaderPages']},async engine => {
  await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'fixture',frontmatter:{readable_by:['member:fixture']}});
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture',frontmatter:{readable_by:['member:fixture']}});
  const rows = await engine.listHandoverReaderPages(['member:fixture'],1);
  expect(rows.map(r => r.slug)).toEqual(['notes/a']);
  expect(await engine.listHandoverReaderPages(['member:other'],10)).toEqual([]);
  return rows.map(({id,...r}) => r);
});
parityTest('handover reads exclude deleted pages and do not invent member-source bindings',{methods:['listHandoverReaderPages','listMemberSourceRows']},async engine => {
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture',frontmatter:{readable_by:['member:fixture']}});
  await engine.softDeletePage('notes/a');
  expect(await engine.listHandoverReaderPages(['member:fixture'],10)).toEqual([]);
  expect(await engine.listMemberSourceRows(null)).toEqual([]);
  expect(await engine.listMemberSourceRows('fixture')).toEqual([]);
  return [];
});
