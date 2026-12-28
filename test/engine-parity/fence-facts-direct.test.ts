/** Contract: protected fence rows are scoped by source/page and unchanged incoming facts are not contested. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('fence reads identify above-writer facts while exact incoming rows stay untouched',{methods:['listFenceFactRows']},async engine=>{
 await engine.transaction(async tx=>{await tx.applyTransactionSettings(['gbrain.write_trust_tier','gbrain.write_origin'],['operator_curated','"fixture"']);await tx.insertFacts([{fact:'Fixture claim',row_num:1,source:'fence',source_markdown_slug:'notes/fence',entity_slug:'notes/fence',visibility:'private'}],{source_id:'default'});});
 const target={sourceId:'default',slug:'notes/fence',incoming:'[]'};const rows=await engine.listFenceFactRows(target);
 expect(rows.map(r=>({row:r.row_num,fact:r.fact,above:r.above}))).toEqual([{row:1,fact:'Fixture claim',above:true}]);
 expect(await engine.listFenceFactRows({...target,incoming:JSON.stringify([{row_num:1,fact:'Fixture claim',visibility:'private'}])})).toEqual([]);
 return rows.map(({id,...row})=>row);
});
parityTest('fence reads exclude other source and slug rows',{methods:['listFenceFactRows']},async(engine,backend)=>{
 await createSource(engine,backend,'work');await engine.insertFacts([{fact:'Fixture claim',row_num:1,source:'fence',source_markdown_slug:'notes/fence',entity_slug:'notes/fence'}],{source_id:'work'});
 expect(await engine.listFenceFactRows({sourceId:'default',slug:'notes/fence',incoming:'[]'})).toEqual([]);
 expect(await engine.listFenceFactRows({sourceId:'work',slug:'notes/other',incoming:'[]'})).toEqual([]);
 return {isolated:true};
});
