/** Contract: nearest fact reads exclude unembedded rows and respect source scope. Populated vector ordering and iterative scan behavior are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const seeded of [false,true])parityTest(`nearest fact reads exclude ${seeded?'unembedded rows':'empty pools'}`,{methods:['listNearestFacts']},async engine=>{
 if(seeded)await engine.insertFact({fact:'Fixture',source:'fixture',entity_slug:'notes/a'},{source_id:'default'});const meta=(await engine.readFactsEmbeddingColumn())!;const vector={type:meta.type as 'halfvec',literal:'['+Array.from({length:Number(meta.dims)},(_,i)=>i===0?1:0).join(',')+']',dims:Number(meta.dims),model:'fixture'};const rows=await engine.listNearestFacts({scope:{sourceId:'default',worldOnly:false,excludePrivate:false},vector,declared:true,limit:10});expect(rows).toEqual([]);return rows;
});
