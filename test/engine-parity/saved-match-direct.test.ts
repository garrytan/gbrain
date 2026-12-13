/** Contract: saved-fact matching uses selected sources and English term coverage, excluding expired facts. */
import {expect} from 'bun:test';
import {RETRACTION} from '../../src/core/search/retraction-cues.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
import { seedSavedFacts } from './saved-facts-fixture.ts';
const orders: Array<{backend: string; mixed: boolean; facts: string[]}> = [];
const undatedEvidence: Array<{ backend: string; valid: unknown; at: unknown; created: unknown }> = [];
import { afterAll } from 'bun:test';
const stamp = (value: unknown) => ({ type: value instanceof Date ? 'Date' : typeof value, text: value instanceof Date ? value.toISOString() : value });
afterAll(() => { for (const row of orders) expect({backend:row.backend, facts:row.facts}).toEqual({backend:row.backend, facts:row.mixed ? ['Fixture alpha dated tied','Fixture alpha newer','Fixture alpha dated middle','Fixture alpha older'] : ['Fixture alpha newer','Fixture alpha older']}); for (const row of undatedEvidence) { expect({backend: row.backend, value: row.valid}).toEqual({backend: row.backend, value: null}); expect({backend: row.backend, stamp: stamp(row.at)}).toEqual({backend: row.backend, stamp: stamp(row.created)}); } });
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
parityTest('an undated fact keeps valid_from null and takes at from created_at',{methods:['matchSavedFacts']},async (engine, backend)=>{
 await seedSavedFacts(engine, backend);
 const row=(await engine.matchSavedFacts(query)).find(r => r.fact === 'Fixture alpha newer');
 expect(row).toBeDefined();
 undatedEvidence.push({backend, valid: row!.valid_from, at: row!.at, created: row!.created_at});
 return { valid_from: row!.valid_from, at: stamp(row!.at) };
});
for (const mixed of [false, true]) parityTest(`saved facts preserve microsecond order for ${mixed ? 'mixed dated and undated' : 'undated'} rows`, {methods:['matchSavedFacts']}, async (engine, backend) => {
 await seedSavedFacts(engine, backend, mixed);
 const rows = await engine.matchSavedFacts(query);
 expect(rows).toHaveLength(mixed ? 4 : 2);
 orders.push({backend, mixed, facts: rows.map(r => r.fact)});
 return rows.map(r => ({fact:r.fact, valid_from:r.valid_from === null ? null : new Date(r.valid_from).toISOString(), at:stamp(r.at)}));
});
