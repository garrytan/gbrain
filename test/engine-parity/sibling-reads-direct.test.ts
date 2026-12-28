/** Contract: entity candidate reads use exact source scope, live rows, input slug order and title matching. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('sibling candidates match normalized subjects and exact slug reads preserve input priority', {methods:['findExactSlug','readIdentitySiblingCandidates','readSiblingGroupRows']}, async engine => {
  await engine.putPage('people/b',{type:'person',title:'Role: Fixture',compiled_truth:'fixture',frontmatter:{identity:'fixture-b'}});
  await engine.putPage('people/a',{type:'person',title:'Fixture',compiled_truth:'fixture',frontmatter:{identity:'fixture-a'}});
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  const rows = await engine.readIdentitySiblingCandidates('default',{types:['person'],subject:'fixture',limit:5});
  expect(rows.map(r => r.slug)).toEqual(['people/a','people/b']);
  expect(await engine.findExactSlug('default',['missing','people/b','people/a'])).toBe('people/b');
  const group = (await engine.readSiblingGroupRows('default',['people/b','people/a'])).sort((a,b) => a.slug.localeCompare(b.slug));
  expect(group).toEqual(rows);
  expect(await engine.findExactSlug('default',[])).toBeNull();
  return rows;
});
parityTest('sibling candidate reads keep source privacy and soft-deletion fences', {methods:['findExactSlug','readIdentitySiblingCandidates','readSiblingGroupRows']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.putPage('people/private',{type:'person',title:'Fixture',compiled_truth:'fixture',frontmatter:{visibility:'private'}});
  await engine.putPage('people/work',{type:'person',title:'Fixture',compiled_truth:'fixture'},{sourceId:'work'});
  expect(await engine.readIdentitySiblingCandidates('default',{types:['person'],subject:'fixture',limit:5,excludePrivate:true})).toEqual([]);
  expect(await engine.readSiblingGroupRows('default',['people/private'],{excludePrivate:true})).toEqual([]);
  expect(await engine.findExactSlug('default',['people/work'])).toBeNull();
  await engine.softDeletePage('people/private');
  expect(await engine.findExactSlug('default',['people/private'])).toBeNull();
  expect(await engine.readSiblingGroupRows('default',['people/private'])).toEqual([]);
  return null;
});
