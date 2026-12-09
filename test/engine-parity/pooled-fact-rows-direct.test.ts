/** Contract: pooled fact ID reads enforce source scope and explicit expiry filters. Whole-row engine defaults and vectors are not covered. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const expired of [false,true])parityTest(`pooled fact rows ${expired?'exclude expired':'return live'} selected IDs`,{methods:['listPooledFactRows']},async(engine,backend)=>{
 await createSource(engine,backend,'work');const {id}=await engine.insertFact({fact:'Fixture',source:'fixture',entity_slug:'notes/a'},{source_id:'work'});if(expired)await engine.expireFactAtDate(id,'2025-01-01');const scope={sourceId:'work',worldOnly:false,excludePrivate:false};const rows=await engine.listPooledFactRows(scope,undefined,[Number(id)]);expect(rows.map(r=>r.fact)).toEqual(expired?[]:['Fixture']);expect(await engine.listPooledFactRows({...scope,sourceId:'default'},undefined,[Number(id)])).toEqual([]);expect(await engine.listPooledFactRows(scope,undefined,[])).toEqual([]);return rows.map(r=>({fact:r.fact,source:r.source_id}));
});
