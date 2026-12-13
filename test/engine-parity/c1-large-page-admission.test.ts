import { assertLargePageAdmission as legacyAdmission } from '../helpers/c1-legacy-large-page-admission.ts';
import { expect, test, spyOn } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { assertLargePageAdmission } from '../../src/core/persistence/large-page-guard.ts';
import { DEFAULT_INLINE_BODY_BYTES } from '../../src/core/ops/get-page-body.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { pageMeta, publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
const {arms,resetArm}=parityArms(testBackends());
const SQL=`SELECT CASE WHEN body_storage = 'segmented' THEN body_bytes ELSE octet_length(compiled_truth) + COALESCE(octet_length(timeline), 0) END AS bytes
      FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`;
const shape=async(fn:()=>Promise<unknown>)=>{try{await fn();return null;}catch(e){const x=e as OperationError;return JSON.stringify({code:x.code,message:x.message,suggestion:x.suggestion,fix:x.fix,contractVersion:x.contractVersion,wire:x.toJSON()});}};
for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`large page admission ${backend}: stored sizes, null mapping and exact refusal envelopes`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const large='é'.repeat(DEFAULT_INLINE_BODY_BYTES/2+1);
  await engine.putPage('notes/large',{type:'note',title:'Large',compiled_truth:large,timeline:'€'});
  await engine.putPage('notes/deleted',{type:'note',title:'Deleted',compiled_truth:large,timeline:''});await engine.softDeletePage('notes/deleted');
  await publishSegmentedPage(engine,'notes/segmented',[segmentText(large)]);
  await engine.createSegmentedPageShell('notes/null',pageMeta('Null'),{sourceId:'default'});
  const sizes:Record<string,number|null>={'notes/large':Buffer.byteLength(large)+3,'notes/segmented':Buffer.byteLength(large),'notes/null':0,'notes/deleted':null,'notes/missing':null};
  for(const [slug,bytes] of Object.entries(sizes)){
   expect(await engine.readStoredBodyBytes(slug,'default')).toBe(bytes);
   for(const intent of [{content:'short',force:true},{content:'short'},{body_ref:{bytes:5},expected_revision:'r'},{content:'short',allow_shrink:true},{content:large,expected_revision:'r'}]){
    // Run the actual prior raw guard against the old projection, not a second copy of its decisions.
    const oldView=new Proxy(engine,{get(target,key,receiver){if(key==='executeRaw')return async()=>bytes===null?[]:[{bytes}];const v=Reflect.get(target,key,receiver);return typeof v==='function'?v.bind(target):v;}});
    const expected=await shape(()=>legacyAdmission(oldView,slug,'default',intent));
    const actual=await shape(()=>assertLargePageAdmission(engine,slug,'default',intent));expect(actual).toBe(expected);
    if(bytes&&intent.force===true){const e=JSON.parse(actual!);expect(e.code).toBe('revision_required');expect(e.contractVersion).toBe(1);expect(e.fix.mcp.tool).toBe('get_page');}
   }
  }
  expect(await engine.readStoredBodyBytes('notes/large','foreign')).toBeNull();
  await assertLargePageAdmission(engine,'notes/large','foreign',{content:'short',force:true});
 },60_000);
 test(`large page SQL ${backend}: unchanged single read, no timeout transaction or output outside read deadline`,async()=>{
  if(backend==='rust')return;
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const slot=backend==='pglite'?'engineSql':'autocommitSql';const own=Object.getOwnPropertyDescriptor(engine,slot);
  const base=(engine as unknown as Record<string,unknown>)[slot] as Record<string,(...args:never[])=>unknown>;const seen:unknown[]=[];
  const wrapped=new Proxy(base,{get(target,key){if(key==='executeRaw')return(sql:string,params:unknown[],...rest:never[])=>{seen.push({sql,params});return target.executeRaw(sql as never,params as never,...rest);};const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;}});
  const warn=spyOn(console,'warn').mockImplementation(()=>{}),log=spyOn(console,'log').mockImplementation(()=>{}),err=spyOn(console,'error').mockImplementation(()=>{});
  Object.defineProperty(engine,slot,{configurable:true,get:()=>wrapped});
  try{await assertLargePageAdmission(engine,'notes/missing','default',{content:'small'});expect(seen).toEqual([{sql:SQL,params:['notes/missing','default']}]);expect(warn).not.toHaveBeenCalled();expect(log).not.toHaveBeenCalled();expect(err).not.toHaveBeenCalled();}
  finally{if(own)Object.defineProperty(engine,slot,own);else delete(engine as unknown as Record<string,unknown>)[slot];warn.mockRestore();log.mockRestore();err.mockRestore();}
 },60_000);
}

for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`large page shadow ${backend}: original SELECT and typed guard publish no follower effects`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const {wrapShadowEngine}=await import('../../src/shadow/wrapper.ts');const {newMirrorCounters}=await import('../../src/shadow/mirror.ts');
  const {followerEffect}=await import('./shadow-follower-effect.ts');
  type Batch={items:import('../../src/shadow/invalidations.ts').Invalidation[]};
  const wrap=(target:BrainEngine,batches:Batch[])=>wrapShadowEngine(target,{counters:newMirrorCounters(),offer(){},active:()=>true} as never,{sampleRate:0,follow:{sink:{publish:(b:Batch)=>batches.push(b)}}} as never);
  const typed:Batch[]=[],raw:Batch[]=[];await assertLargePageAdmission(wrap(engine,typed),'notes/missing','default',{content:'small'});
  const twin=backend==='rust'?new Proxy(engine,{get(target,key,receiver){if(key==='executeRaw')return async()=>[];const v=Reflect.get(target,key,receiver);return typeof v==='function'?v.bind(target):v;}}):engine;
  await legacyAdmission(wrap(twin,raw),'notes/missing','default',{content:'small'});await new Promise(resolve=>setImmediate(resolve));
  expect(typed).toEqual([]);expect(raw).toEqual([]);expect(await followerEffect(typed,{pages:['pages']})).toEqual(await followerEffect(raw,{pages:['pages']}));
  if(backend==='rust'){
   const {brain}=(engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('readStoredBodyBytes');const original=brain.readStoredBodyBytes;
   brain.readStoredBodyBytes=async()=>{throw Object.assign(new Error('size store failed'),{code:'store_io'});};
   try{const e=await assertLargePageAdmission(engine,'notes/missing','default',{content:'small'}).then(()=>null,e=>e);expect(e?.code).toBe('rust_store_unreadable');expect(e?.message).toContain('size store failed');}
   finally{brain.readStoredBodyBytes=original;}
  }
 },60_000);
}
