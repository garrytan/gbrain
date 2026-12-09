/** Contract: source page counts keep source and soft-deletion boundaries. */
import { expect } from 'bun:test';
import { createSource,parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('source page counts include only the named source live rows', {methods:['countSourcePages']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture'},{sourceId:'work'});
  expect(await engine.countSourcePages('default')).toBe(2);
  expect(await engine.countSourcePages('work')).toBe(1);
  expect(await engine.countSourcePages('missing')).toBe(0);
  return true;
});
parityTest('source page counts include soft-deleted rows only when requested', {methods:['countSourcePages']}, async engine => {
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.softDeletePage('notes/a');
  expect(await engine.countSourcePages('default')).toBe(0);
  expect(await engine.countSourcePages('default',{includeDeleted:true})).toBe(1);
  return true;
});
