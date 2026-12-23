/** Contract: a nearest-fact read returns the facts whose vector and model match, closest first; the Rust arm refuses because its boundary cannot seed fact embeddings. */
import {expect} from 'bun:test';
import {basisEmbedding,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
parityTest('nearest fact reads return the matching facts closest first, and refuse without a fact-embedding write boundary',{methods:['listNearestFacts','readFactsEmbeddingColumn']},async(engine,backend)=>{
 const meta=(await engine.readFactsEmbeddingColumn())!;const dims=Number(meta.dims);
 const vector={type:meta.type as 'halfvec',literal:'['+Array.from({length:dims},(_,i)=>i===0?1:0).join(',')+']',dims,model:'fixture'};
 const read=(limit:number)=>engine.listNearestFacts({scope:{sourceId:'default',worldOnly:false,excludePrivate:false},vector,declared:true,limit});
 if(backend==='rust')return refusal(()=>read(10));
 const between=new Float32Array(dims);between[0]=1;between[1]=1;
 for(const fact of [
  {fact:'far',embedding:basisEmbedding(1,dims),embedding_model:'fixture'},
  {fact:'between',embedding:between,embedding_model:'fixture'},
  {fact:'nearest',embedding:basisEmbedding(0,dims),embedding_model:'fixture'},
  {fact:'another model',embedding:basisEmbedding(0,dims),embedding_model:'other'},
  {fact:'no vector'},
 ])await engine.insertFact({...fact,kind:'fact',source:'test',visibility:'world'},{source_id:'default'});
 const all=(await read(10)).map(row=>[row.fact,Number(Number(row.similarity).toFixed(3))]);
 expect(all).toEqual([['nearest',1],['between',0.707],['far',0]]);
 expect((await read(1)).map(row=>row.fact)).toEqual(['nearest']);
 return all;
});
