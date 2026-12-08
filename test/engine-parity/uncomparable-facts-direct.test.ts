/** Contract: uncomparable counts group by selected source and respect fact filters and expiry. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('uncomparable counts group unembedded facts by exact source',{methods:['countUncomparableFacts']},async(engine,backend)=>{
 await createSource(engine,backend,'work');for(const fact of ['Fixture alpha','Fixture beta'])await engine.insertFact({fact,source:'fixture',entity_slug:'notes/entity'},{source_id:'work'});
 await engine.insertFact({fact:'Fixture other',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
 const q={scope:{sourceIds:['work','default'],worldOnly:false,excludePrivate:false},dims:3,model:'fixture-model',declared:true};
 const rows=await engine.countUncomparableFacts(q);expect(rows).toEqual([{source_id:'work',n:2},{source_id:'default',n:1}]);expect(await engine.countUncomparableFacts({...q,filters:{grep:'alpha'}})).toEqual([{source_id:'work',n:1}]);expect(await engine.countUncomparableFacts({...q,scope:{...q.scope,sourceIds:[]}})).toEqual([]);return rows;
});
parityTest('uncomparable counts exclude expired facts unless requested',{methods:['countUncomparableFacts']},async engine=>{
 const {id}=await engine.insertFact({fact:'Fixture old',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});await engine.expireFactAtDate(id,'2025-01-01');
 const q={scope:{sourceId:'default',worldOnly:false,excludePrivate:false},dims:3,model:'fixture-model',declared:false};expect(await engine.countUncomparableFacts(q)).toEqual([]);const rows=await engine.countUncomparableFacts({...q,filters:{includeExpired:true}});expect(rows).toEqual([{source_id:'default',n:1}]);return rows;
});
