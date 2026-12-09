/** Contract: untiled scans refuse because malformed segmented generations cannot be published through the engine boundary. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
parityTest('untiled scan refuses without a malformed-generation fixture boundary',{methods:['listUntiledSegmentedPages']},async(engine,backend)=>{
 if(backend==='rust')return refusal(()=>engine.listUntiledSegmentedPages({limit:10}));
 expect(await engine.listUntiledSegmentedPages({limit:10})).toEqual([]);return [];
});
