/** Contract: local pool keys follow source and live-page backing; world-only policy is held in this slice. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('fact pool key reads distinguish backed and unbacked entity slugs',{methods:['listPoolEntityPairs','listPoolUnbackedKeys']},async engine=>{
 await engine.putPage('notes/backed',{type:'note',title:'Fixture',compiled_truth:'body'});for(const entity_slug of ['notes/backed','notes/unbacked'])await engine.insertFact({fact:'Fixture',source:'fixture',entity_slug},{source_id:'default'});const scope={sourceId:'default',worldOnly:false,excludePrivate:false};expect(await engine.listPoolEntityPairs(scope,{})).toEqual([{source_id:'default',entity_slug:'notes/backed'},{source_id:'default',entity_slug:'notes/unbacked'}]);const rows=await engine.listPoolUnbackedKeys(scope,['notes/backed','notes/unbacked'],10);expect(rows).toEqual([{source_id:'default',entity_slug:'notes/unbacked'}]);const empty={...scope,sourceIds:[]};expect(await engine.listPoolEntityPairs(empty,{})).toEqual([]);expect(await engine.listPoolUnbackedKeys(empty,['notes/backed','notes/unbacked'],10)).toEqual([]);return rows;
});
parityTest('fact embedding metadata reports the current configured column type',{methods:['readFactsEmbeddingColumn']},async engine=>{
 const row=await engine.readFactsEmbeddingColumn();expect(row).not.toBeNull();expect(['halfvec','vector']).toContain(row!.type);expect(Number(row!.dims)).toBeGreaterThan(0);return {type:row!.type,dims:Number(row!.dims)};
});
