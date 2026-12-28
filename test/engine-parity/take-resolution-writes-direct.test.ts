/** Contract: fence resolution writes use page/row identity; changed claims clear only their prior resolution. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const changed of [false,true])parityTest(`take resolution projection ${changed?'clears changed':'preserves unchanged'} claims`,{methods:['writeFenceTakeResolutions','clearChangedTakeResolutions']},async engine=>{
 const p=await engine.putPage('notes/takes',{type:'note',title:'Fixture',compiled_truth:'body'});await engine.addTakesBatch([{page_id:p.id,row_num:1,claim:'Fixture',kind:'belief',holder:'world'}]);await engine.writeFenceTakeResolutions(p.id,JSON.stringify([{row_num:1,resolved_at:'2020-01-01T00:00:00Z',resolved_quality:'correct',resolved_outcome:true,resolved_source:'fixture',resolved_value:null,resolved_unit:null,resolved_by:'fixture'}]));expect((await engine.listTakes())[0]!.resolved_quality).toBe('correct');await engine.clearChangedTakeResolutions(p.id,JSON.stringify([{row_num:1,claim:changed?'Changed':'Fixture'}]));const row=(await engine.listTakes())[0]!;expect(row.resolved_quality).toBe(changed?null:'correct');expect(row.resolved_outcome).toBe(changed?null:true);return {quality:row.resolved_quality,outcome:row.resolved_outcome};
});
