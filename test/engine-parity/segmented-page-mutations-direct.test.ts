/** Contract: page timestamp restoration selects exact IDs; missing generation mutations do not create rows. Populated manifests, vector install races and materializing revision effects are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const present of [false,true])parityTest(`segmented mutations restore ${present?'exact':'missing'} page`,{methods:['restorePageUpdatedAt','restorePageDeletedAt','splitManifestGeneration','setSegmentedVersionHash','setMaterializingRevision','installSegmentedVectors']},async engine=>{
 const p=await engine.putPage('notes/restore',{type:'note',title:'Fixture',compiled_truth:'body'});const id=present?Number(p.id):999999;
 await engine.transaction(async tx=>{await tx.setMaterializingRevision('1');await tx.restorePageUpdatedAt(id,'1577836800000000');await tx.restorePageDeletedAt(id,'2020-01-01T00:00:00.000Z');await tx.splitManifestGeneration(999999,1,'11111111-1111-4111-8111-111111111111');await tx.setSegmentedVersionHash(999999,1,'fixture',0);expect(await tx.installSegmentedVectors(999999,{name:'embedding',type:'halfvec',dimensions:3,embeddingModel:'fixture'},null,[])).toBe(0);});
 const page=await engine.getPage('notes/restore',{includeDeleted:true});expect(!!page?.deleted_at).toBe(present);if(present)expect(new Date(page!.updated_at).toISOString()).toBe('2020-01-01T00:00:00.000Z');return {deleted:!!page?.deleted_at};
});
