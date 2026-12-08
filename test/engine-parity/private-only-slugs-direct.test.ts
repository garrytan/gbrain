/** Contract: a private-only slug has no visible row within its source scope. Missing slugs are not invented. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('private-only slugs require every scoped live row to be hidden', {methods:['readPrivateOnlySlugs']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.putPage('notes/shared',{type:'note',title:'Private',compiled_truth:'fixture',frontmatter:{visibility:'private'}});
  await engine.putPage('notes/only',{type:'note',title:'Private',compiled_truth:'fixture',frontmatter:{visibility:'private'}});
  await engine.putPage('notes/shared',{type:'note',title:'Public',compiled_truth:'fixture'},{sourceId:'work'});
  const names = ['notes/shared','notes/only','notes/missing'];
  const all = (await engine.readPrivateOnlySlugs(names)).sort();
  expect(all).toEqual(['notes/only']);
  const scoped = (await engine.readPrivateOnlySlugs(names,{sourceId:'default'})).sort();
  expect(scoped).toEqual(['notes/only','notes/shared']);
  expect(await engine.readPrivateOnlySlugs(names,{sourceId:'default',sourceIds:['work']})).toEqual([]);
  const empty = await engine.readPrivateOnlySlugs(names,{sourceId:'default',sourceIds:[]});
  expect(empty).toEqual([]);
  return {all,scoped,empty};
});
parityTest('private-only slugs obey deletion visibility and empty input', {methods:['readPrivateOnlySlugs']}, async engine => {
  await engine.putPage('notes/private',{type:'note',title:'Private',compiled_truth:'fixture',frontmatter:{visibility:'private'}});
  await engine.softDeletePage('notes/private');
  expect(await engine.readPrivateOnlySlugs(['notes/private'])).toEqual([]);
  const deleted = await engine.readPrivateOnlySlugs(['notes/private'],{}, {includeDeleted:true});
  expect(deleted).toEqual(['notes/private']);
  expect(await engine.readPrivateOnlySlugs([])).toEqual([]);
  return deleted;
});
