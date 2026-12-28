/** Contract: take fence comparisons use exact row and claim pairs; ID deletion preserves all other takes. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('take fence selects removed rows or changed claims from only one page',{methods:['listTakeIdsLeavingFence']},async engine=>{
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.addTakesBatch([{page_id:a.id,row_num:1,claim:'first',kind:'belief',holder:'world'},{page_id:a.id,row_num:2,claim:'second',kind:'belief',holder:'world'},{page_id:b.id,row_num:1,claim:'other',kind:'belief',holder:'world'}]);
 const removed=await engine.listTakeIdsLeavingFence(a.id,{change:'removed',rowNums:[1]});expect(removed.length).toBe(1);const replaced=await engine.listTakeIdsLeavingFence(a.id,{change:'replaced',rows:[{row_num:1,claim:'first'},{row_num:2,claim:'changed'}]});expect(replaced).toEqual(removed);expect(await engine.listTakeIdsLeavingFence(a.id,{change:'removed',rowNums:[1,2]})).toEqual([]);return {removed:removed.length,replaced:replaced.length};
});
parityTest('exact take deletion preserves unselected IDs and handles repeated or empty requests',{methods:['deleteTakesByIds']},async engine=>{
 const p=await engine.putPage('notes/delete',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.addTakesBatch([{page_id:p.id,row_num:1,claim:'first',kind:'belief',holder:'world'},{page_id:p.id,row_num:2,claim:'second',kind:'belief',holder:'world'}]);const ids=await engine.listTakeIdsLeavingFence(p.id,{change:'removed',rowNums:[2]});expect(ids.length).toBe(1);await engine.deleteTakesByIds(ids);await engine.deleteTakesByIds(ids);await engine.deleteTakesByIds([]);const rows=await engine.listQuotedTakeRows(p.id,[1,2]);expect(rows).toEqual([{row_num:2,claim:'second'}]);return rows;
});
