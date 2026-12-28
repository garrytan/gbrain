/** Contract: stale origin release removes only hold fields for an exact operation on live pages. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const matching of [false,true])parityTest(`stale origin release ${matching?'updates exact':'preserves other'} operation`,{methods:['releaseStaleOriginParkHolds']},async engine=>{
 const p=await engine.putPage('notes/origin',{type:'note',title:'Fixture',compiled_truth:'body'});const record={held_request_id:'fixture',held_deleted_us:'1',keep:'fixture'};await engine.writeOpCheckpointRecords('fixture-origin',[{fingerprint:String(p.id),record}]);await engine.releaseStaleOriginParkHolds(matching?'fixture-origin':'other');const doc=await engine.readOpCheckpointDoc('fixture-origin',String(p.id));expect(doc).toEqual(matching?{keep:'fixture'}:record);return doc;
});
