/** Contract: nearest-fact reads refuse because the engine boundary cannot seed fact embeddings. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
parityTest('nearest fact reads refuse without a fact-embedding write boundary',{methods:['listNearestFacts','readFactsEmbeddingColumn']},async(engine,backend)=>{
 const meta=(await engine.readFactsEmbeddingColumn())!;const vector={type:meta.type as 'halfvec',literal:'['+Array.from({length:Number(meta.dims)},(_,i)=>i===0?1:0).join(',')+']',dims:Number(meta.dims),model:'fixture'};
 if(backend==='rust')return refusal(()=>engine.listNearestFacts({scope:{sourceId:'default',worldOnly:false,excludePrivate:false},vector,declared:true,limit:10}));
 expect(await engine.listNearestFacts({scope:{sourceId:'default',worldOnly:false,excludePrivate:false},vector,declared:true,limit:10})).toEqual([]);return [];
});
