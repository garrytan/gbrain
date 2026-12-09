/** Contract: stored page metadata reads use exact IDs and do not hide soft-deleted rows. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('chunker version reads preserve stamped metadata after soft deletion',{methods:['readPageChunkerVersion']},async engine=>{
 const p=await engine.putPage('notes/metadata',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.setChunkerVersion('notes/metadata',7,{sourceId:'default'});expect(await engine.readPageChunkerVersion(p.id)).toEqual({chunker_version:7});await engine.softDeletePage('notes/metadata');expect(await engine.readPageChunkerVersion(p.id)).toEqual({chunker_version:7});expect(await engine.readPageChunkerVersion(999999)).toBeNull();return {chunker_version:7};
});
parityTest('inline page reads preserve exact body regions and missing-page null',{methods:['readInlinePageRegions']},async engine=>{
 const p=await engine.putPage('notes/regions',{type:'note',title:'Fixture',compiled_truth:'body\nα',timeline:'timeline\nβ'});const expected={compiled_truth:'body\nα',timeline:'timeline\nβ'};expect(await engine.readInlinePageRegions(p.id)).toEqual(expected);await engine.softDeletePage('notes/regions');expect(await engine.readInlinePageRegions(p.id)).toEqual(expected);expect(await engine.readInlinePageRegions(999999)).toBeNull();return expected;
});
