/** Contract: held and guarded take reads use exact page IDs and writer tiers. Pending proposal and timeline populated arms are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('held take rows compare a named writer and exclude other pages',{methods:['listHeldRows']},async engine=>{
 const p=await engine.putPage('notes/takes',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.transaction(async tx=>{await tx.applyTransactionSettings(['gbrain.write_trust_tier','gbrain.write_origin'],['operator_curated','"fixture"']);await tx.addTakesBatch([{page_id:p.id,row_num:1,claim:'Fixture',kind:'belief',holder:'world'}]);});const id=Number((await engine.listTakes())[0]!.id);const rows=await engine.listHeldRows({table:'takes',pageId:p.id,ids:[id],writer:'unknown'});expect(rows.map(r=>r.trust_tier)).toEqual(['operator_curated']);expect(await engine.listHeldRows({table:'takes',pageId:p.id,ids:[id],writer:'operator_curated'})).toEqual([]);return rows.map(r=>r.trust_tier);
});
parityTest('guarded takes identify removed above-writer rows and empty inputs',{methods:['listGuardedTakeRows']},async engine=>{
 const p=await engine.putPage('notes/takes',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.transaction(async tx=>{await tx.applyTransactionSettings(['gbrain.write_trust_tier','gbrain.write_origin'],['operator_curated','"fixture"']);await tx.addTakesBatch([{page_id:p.id,row_num:1,claim:'Fixture',kind:'belief',holder:'world'}]);});const rows=await engine.listGuardedTakeRows({incoming:[],gone:[{page_id:p.id,row_num:1}]});expect(rows.map(r=>({row:r.row_num,tier:r.trust_tier,change:r.change}))).toEqual([{row:1,tier:'operator_curated',change:'removed'}]);expect(await engine.listGuardedTakeRows({incoming:[],gone:[]})).toEqual([]);return rows.map(r=>({row:r.row_num,tier:r.trust_tier,change:r.change}));
});
