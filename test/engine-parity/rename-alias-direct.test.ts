/** Contract: rename aliases resolve within their source and repeated or identity writes do not change the result. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('rename aliases resolve the old slug only in the named source', {methods:['recordRenameAlias']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.putPage('notes/new',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.recordRenameAlias('default','notes/old','notes/new');
  expect(await engine.resolveSlugWithAlias('notes/old','default')).toBe('notes/new');
  expect(await engine.resolveSlugWithAlias('notes/old','work')).toBe('notes/old');
  return true;
});
parityTest('rename aliases support repeated writes and flatten a later rename', {methods:['recordRenameAlias']}, async engine => {
  await engine.putPage('notes/final',{type:'note',title:'Fixture',compiled_truth:'fixture'});
  await engine.recordRenameAlias('default','notes/old','notes/middle');
  await engine.recordRenameAlias('default','notes/middle','notes/final');
  await engine.recordRenameAlias('default','notes/middle','notes/final');
  await engine.recordRenameAlias('default','notes/final','notes/final');
  expect(await engine.resolveSlugWithAlias('notes/old','default')).toBe('notes/final');
  expect(await engine.resolveSlugWithAlias('notes/middle','default')).toBe('notes/final');
  return true;
});
