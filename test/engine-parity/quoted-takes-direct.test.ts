/** Contract: quoted take reads select exact page and row numbers, including inactive stored claims. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('quoted take reads return only requested rows from one page',{methods:['listQuotedTakeRows']},async engine=>{
 const a=await engine.putPage('notes/a',{type:'note',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/b',{type:'note',title:'Fixture',compiled_truth:'body'});
 await engine.addTakesBatch([{page_id:a.id,row_num:1,claim:'first',kind:'belief',holder:'world'},{page_id:a.id,row_num:2,claim:'second',kind:'belief',holder:'world',active:false},{page_id:b.id,row_num:1,claim:'other',kind:'belief',holder:'world'}]);
 const rows=await engine.listQuotedTakeRows(a.id,[1,2,2]);expect(rows.sort((a,b)=>a.row_num-b.row_num)).toEqual([{row_num:1,claim:'first'},{row_num:2,claim:'second'}]);
 expect(await engine.listQuotedTakeRows(a.id,[2])).toEqual([{row_num:2,claim:'second'}]);return rows;
});
parityTest('quoted take reads return no rows for absent page or empty row selection',{methods:['listQuotedTakeRows']},async engine=>{
 expect(await engine.listQuotedTakeRows(999999,[1])).toEqual([]);expect(await engine.listQuotedTakeRows(999999,[])).toEqual([]);return [];
});
