/** Contract: access-prefix scans use literal prefixes, byte order and one live source. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('access prefix scans accept scalar and array prefixes without duplicates',{methods:['listAccessPrefixSlugs']},async (engine,backend)=>{
 await createSource(engine,backend,'work');
 for(const slug of ['notes/b','notes/a','notes-extra','other/a']) await engine.putPage(slug,{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'work'});
 expect(await engine.listAccessPrefixSlugs('work','notes/')).toEqual(['notes/a','notes/b']);
 expect(await engine.listAccessPrefixSlugs('work',['notes/','notes/a','other/'])).toEqual(['notes/a','notes/b','other/a']);
 expect(await engine.listAccessPrefixSlugs('work','notes')).toEqual(['notes-extra','notes/a','notes/b']);
 return await engine.listAccessPrefixSlugs('work','');
});
parityTest('access prefix scans exclude deleted and other-source pages',{methods:['listAccessPrefixSlugs']},async (engine,backend)=>{
 await createSource(engine,backend,'work');
 await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'work'});
 await engine.softDeletePage('notes/a',{sourceId:'work'});
 expect(await engine.listAccessPrefixSlugs('work','notes/')).toEqual([]);
 expect(await engine.listAccessPrefixSlugs('default',[])).toEqual([]);
 expect(await engine.listAccessPrefixSlugs('default','notes%')).toEqual([]);
 return await engine.listAccessPrefixSlugs('default','notes/');
});
