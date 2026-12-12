/** Contract: slug-store scrubbing remains source-scoped and empty hold/secret reads do not invent rows. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import {RustEngine} from '../../src/core/rust-engine.ts';
const {parityTest}=parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
parityTest('slug store scrub removes rename aliases only in the selected source',{methods:['deletePurgedSlugStoreRows']},async(engine,backend)=>{
 await createSource(engine,backend,'work');
 await engine.recordRenameAlias('default','notes/old','notes/new');await engine.recordRenameAlias('work','notes/old','notes/new');
 const result=await engine.deletePurgedSlugStoreRows('work',['notes/new']);expect(result.removed.slug_aliases).toBe(1);expect(result.removed.slug_rename_history).toBe(1);
 expect(await engine.resolveSlugWithAlias('notes/old','work')).toBe('notes/old');expect(await engine.resolveSlugWithAlias('notes/old','default')).toBe('notes/new');
 const again=await engine.deletePurgedSlugStoreRows('work',['notes/new']);expect(Object.values(again.removed).every(n=>n===0)).toBe(true);return result.removed;
});
parityTest('page secret occurrence reads refuse until the Rust adapter exposes them',{methods:['listPageSecretOccurrences']},async(engine,backend)=>{
 if(backend==='rust')return refusal(()=>engine.listPageSecretOccurrences([999999]));
 expect(await engine.listPageSecretOccurrences([])).toEqual([]);expect(await engine.listPageSecretOccurrences([999999])).toEqual([]);return [];
});
parityTest('slug purge holds remove a page-bound hold in SQL engines and Rust refuses its unmodelled page-ID semantics',{methods:['deletePurgedSlugHolds'], declines: [{ member: 'deletePurgedSlugHolds', option: 'page-ID-bound purge semantics: native holds are keyed by source and slug, not page ID or candidate pages' }] },async(engine,backend)=>{
 await createSource(engine,backend,'work');
 const page=await engine.putPage('notes/held',{type:'note',title:'Held',compiled_truth:'body',timeline:''});
 await engine.putPage('notes/held',{type:'note',title:'Other',compiled_truth:'body',timeline:''},{sourceId:'work'});
 const gated=backend==='rust'
  ?(engine as RustEngine).openStore('deletePurgedSlugHolds').brain
  :engine as unknown as {upsertWriteGateHold:(input:Record<string,unknown>)=>Promise<number>};
 const hold={kind:'fact',slug:'notes/held',fingerprint:'slug-purge-default',detector_version:1,tier:'unknown',reason_families:[],reasons:[],detector_error:false,payload:{},write_origin:null,request_id:null};
 await gated.upsertWriteGateHold({...hold,source_id:'default'});
 await gated.upsertWriteGateHold({...hold,source_id:'work',fingerprint:'slug-purge-work'});
 if(backend==='rust')return refusal(()=>engine.deletePurgedSlugHolds('default',[{slug:'notes/held',id:Number(page.id)}]));
 const result=await engine.deletePurgedSlugHolds('default',[{slug:'notes/held',id:Number(page.id)}]);
 expect(result).toEqual({write_gate_holds:1,write_gate_receipts:0});
 return result;
});
