/** Contract: page fence reads use exact source/slug and distinguish conversation-extracted from positioned fence facts. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('positioned facts and cells remain source-scoped',{methods:['listPageFenceFactCells','hasPositionedPageFacts']},async engine=>{
 await engine.insertFacts([{fact:'Fixture',row_num:2,source:'fence',source_markdown_slug:'notes/a',entity_slug:'notes/a',visibility:'private'}],{source_id:'default'});expect(await engine.hasPositionedPageFacts('default','notes/a')).toBe(true);expect(await engine.hasPositionedPageFacts('default','notes/b')).toBe(false);const rows=await engine.listPageFenceFactCells('default','notes/a');expect(rows).toEqual([{row_num:2,fact:'Fixture',visibility:'private'}]);expect(await engine.listPageFenceFactCells('missing','notes/a')).toEqual([]);return rows;
});
parityTest('take row reads retain all populated rows and absent-hold reads stay false without a hold',{methods:['listPageTakeRowNums','hasFenceAbsentHold']},async engine=>{
 const p=await engine.putPage('notes/takes',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.addTakesBatch([{page_id:p.id,row_num:2,claim:'second',kind:'belief',holder:'world'},{page_id:p.id,row_num:1,claim:'first',kind:'belief',holder:'world'}]);const rows=(await engine.listPageTakeRowNums(p.id)).sort();expect(rows).toEqual([1,2]);expect(await engine.listPageTakeRowNums(999999)).toEqual([]);expect(await engine.hasFenceAbsentHold('default','facts','notes/takes')).toBe(false);return rows;
});
