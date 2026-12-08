/** Contract: source archives retain page counts and recovery windows without archiving a source twice. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
parityTest('source archive retains live and deleted page counts and its recovery window',{methods:['archiveSource','listArchivedSourceRows']},async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'fixture'},{sourceId:'work'});
  await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'fixture'},{sourceId:'work'});
  await engine.softDeletePage('notes/b',{sourceId:'work'});
  const row = await engine.archiveSource('work',24);
  expect(row?.id).toBe('work');
  expect(row?.archived_at).toBeInstanceOf(Date);expect(row?.archive_expires_at).toBeInstanceOf(Date);
  expect(Date.parse(String(row?.archive_expires_at))-Date.parse(String(row?.archived_at))).toBe(86400000);
  const rows = await engine.listArchivedSourceRows();
  expect(rows[0]?.archived_at).toBeInstanceOf(Date);expect(rows[0]?.archive_expires_at).toBeInstanceOf(Date);
  expect(rows.map(r => [r.id,r.page_count])).toEqual([['work',2]]);
  return rows.map(r => ({id:r.id,name:r.name,page_count:r.page_count}));
});
parityTest('source archive rejects missing and already archived sources without duplication',{methods:['archiveSource','listArchivedSourceRows']},async (engine,backend) => {
  await createSource(engine,backend,'work');
  expect(await engine.archiveSource('missing',24)).toBeNull();
  expect(await engine.archiveSource('work',24)).not.toBeNull();
  expect(await engine.archiveSource('work',48)).toBeNull();
  expect((await engine.listArchivedSourceRows()).length).toBe(1);
  return true;
});
