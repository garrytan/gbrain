/** Contract: purge origin scans preserve selected atom page identity and exclude ordinary public pages. Parked-origin filtering is not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const recheck of [false,true])parityTest(`purge origin scan selects atoms with parked recheck ${recheck}`,{methods:['listPurgeOrigins']},async engine=>{
 const a=await engine.putPage('notes/atom',{type:'atom',title:'Fixture',compiled_truth:'body'});const b=await engine.putPage('notes/public',{type:'note',title:'Fixture',compiled_truth:'body'});const rows=await engine.listPurgeOrigins([a.id,b.id],recheck);expect(rows.map(({id,...r})=>r)).toEqual([{source_id:'default',slug:'notes/atom'}]);expect(await engine.listPurgeOrigins([],recheck)).toEqual([]);return rows.map(({id,...r})=>r);
});
