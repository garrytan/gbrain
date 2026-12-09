/** Contract: trusted fence reads preserve page/source identity, writer rank and exact private restatement matches. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('trusted fence scans identify occupied rows and exact live fact tiers',{methods:['listOccupiedFenceRowNums','readLiveFenceFactAt','listFactsAboveWriter']},async engine=>{
 await engine.transaction(async tx=>{await tx.applyTransactionSettings(['gbrain.write_trust_tier','gbrain.write_origin'],['operator_curated','"fixture"']);await tx.insertFacts([{fact:'Fixture claim',row_num:1,source:'fence',source_markdown_slug:'notes/fence',entity_slug:'notes/fence',visibility:'private'}],{source_id:'default'});});
 expect(await engine.listOccupiedFenceRowNums('default','notes/fence')).toEqual([1]);const at=await engine.readLiveFenceFactAt('default','notes/fence',1);expect(at!.trust_tier).toBe('operator_curated');expect(await engine.listFactsAboveWriter('default','notes/fence')).toEqual([at!]);expect(await engine.readLiveFenceFactAt('default','notes/fence',2)).toBeNull();return {tier:at!.trust_tier};
});
parityTest('trusted private copies require an exact restatement in the selected source',{methods:['listTrustedPrivateCopies']},async engine=>{
 await engine.transaction(async tx=>{await tx.applyTransactionSettings(['gbrain.write_trust_tier','gbrain.write_origin'],['operator_curated','"fixture"']);await tx.insertFacts([{fact:'Fixture claim',row_num:1,source:'fence',source_markdown_slug:'notes/fence',entity_slug:'notes/fence',visibility:'private'}],{source_id:'default'});});
 const input=[{row_num:2,fact:'Fixture claim',entity:null}];const rows=await engine.listTrustedPrivateCopies('default','notes/fence',input);expect(rows.map(({id,...r})=>r)).toEqual([{row_num:2,visibility:'private',trust_tier:'operator_curated'}]);expect(await engine.listTrustedPrivateCopies('missing','notes/fence',input)).toEqual([]);expect(await engine.listTrustedPrivateCopies('default','notes/fence',[])).toEqual([]);return rows.map(({id,...r})=>r);
});
