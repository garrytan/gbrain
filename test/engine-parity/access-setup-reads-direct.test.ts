/** Contract: setup filters exclude archived source IDs; people-folder counts include live pages even in archived sources. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('live source filtering excludes archived, missing and duplicate source IDs',{methods:['filterUnarchivedSourceIds']},async(engine,backend)=>{
 await createSource(engine,backend,'work');await createSource(engine,backend,'archived');await engine.archiveSource('archived',24);
 const ids=await engine.filterUnarchivedSourceIds(['work','default','work','archived','missing']);expect([...ids].sort()).toEqual(['default','work']);expect(await engine.filterUnarchivedSourceIds([])).toEqual([]);return [...ids].sort();
});
parityTest('people folder counts group source and folder but exclude deleted or shallow pages',{methods:['countPeopleFolderPages']},async(engine,backend)=>{
 await createSource(engine,backend,'work');for(const slug of ['people/team/a','people/team/b','people/shallow','notes/a'])await engine.putPage(slug,{type:'note',title:'Fixture',compiled_truth:'body'},{sourceId:'work'});
 await engine.softDeletePage('people/team/b',{sourceId:'work'});await engine.archiveSource('work',24);
 const rows=await engine.countPeopleFolderPages();expect(rows).toEqual([{source_id:'work',folder:'team',pages:1}]);return rows;
});
