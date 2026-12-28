/** Contract: newest local entity reads match exact source/entity and omit expired facts. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('newest entity facts filter source and slug and sort effective dates',{methods:['readEntityNewestFacts']},async engine=>{
 await engine.insertFact({fact:'Fixture old',source:'fixture',entity_slug:'notes/entity',valid_from:new Date('2020-01-01')},{source_id:'default'});
 await engine.insertFact({fact:'Fixture new',source:'fixture',entity_slug:'notes/entity',valid_from:new Date('2021-01-01')},{source_id:'default'});
 await engine.insertFact({fact:'Fixture other',source:'fixture',entity_slug:'notes/other'},{source_id:'default'});
 const rows=await engine.readEntityNewestFacts({sourceId:'default',slugs:['notes/entity'],remote:false,worldOnly:false});expect(rows.map(r=>r.fact)).toEqual(['Fixture new','Fixture old']);
 return rows.map(r=>({fact:r.fact,entity:r.entity_slug,kind:r.kind,source:r.source}));
});
parityTest('newest entity facts exclude expired rows and absent sources or entity lists',{methods:['readEntityNewestFacts']},async(engine,backend)=>{
 await createSource(engine,backend,'work');const {id}=await engine.insertFact({fact:'Fixture expired',source:'fixture',entity_slug:'notes/entity'},{source_id:'work'});await engine.expireFactAtDate(id,'2025-01-01');
 const q={sourceId:'work',slugs:['notes/entity'],remote:false,worldOnly:false};expect(await engine.readEntityNewestFacts(q)).toEqual([]);expect(await engine.readEntityNewestFacts({...q,sourceId:'missing'})).toEqual([]);expect(await engine.readEntityNewestFacts({...q,slugs:[]})).toEqual([]);return [];
});
