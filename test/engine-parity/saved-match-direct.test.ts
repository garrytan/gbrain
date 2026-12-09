/** Contract: saved-fact matching uses selected sources and English term coverage, excluding expired facts. */
import {expect} from 'bun:test';
import {RETRACTION} from '../../src/core/search/retraction-cues.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
const query={sources:['default'],terms:['fixture','alpha'],pats:[null,null],cue:String.raw`\m(correction|${RETRACTION})\M`,supersede:false,excludePrivate:false,worldOnly:false};
parityTest('saved-fact matching selects full term coverage and exact source',{methods:['matchSavedFacts']},async engine=>{
 await engine.insertFact({fact:'Fixture alpha claim',source:'fixture',entity_slug:'notes/entity',valid_from:new Date('2020-01-01')},{source_id:'default'});
 await engine.insertFact({fact:'Fixture unrelated',source:'fixture',entity_slug:'notes/other',valid_from:new Date('2020-01-01')},{source_id:'default'});
 const rows=await engine.matchSavedFacts(query);expect(rows.map(r=>r.fact)).toEqual(['Fixture alpha claim']);expect(rows[0]!.matched.map(Number)).toEqual([1,2]);
 expect(await engine.matchSavedFacts({...query,sources:['missing']})).toEqual([]);return rows.map(r=>({fact:r.fact,matched:r.matched.map(Number),need:Number(r.need)}));
});
parityTest('saved-fact matching omits expired or unmatched facts',{methods:['matchSavedFacts']},async engine=>{
 const {id}=await engine.insertFact({fact:'Fixture alpha claim',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});await engine.expireFactAtDate(id,'2025-01-01');
 expect(await engine.matchSavedFacts(query)).toEqual([]);expect(await engine.matchSavedFacts({...query,terms:['unrelated'],pats:[null]})).toEqual([]);return [];
});
parityTest('saved-fact matching preserves a nullable valid_from as its nullable at field',{methods:['matchSavedFacts']},async engine=>{
 await engine.insertFact({fact:'Fixture alpha undated',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
 const [row]=await engine.matchSavedFacts(query);
 expect(row!.at).toBeNull();
 return {fact:row!.fact,at:row!.at};
});
