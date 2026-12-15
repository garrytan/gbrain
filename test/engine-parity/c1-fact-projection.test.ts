import {test,expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import {projectFactFenceGeneration} from '../../src/core/generations/adapters/fact-rows.ts';
import {legacyFenceCandidates} from '../helpers/c1-legacy-fence-candidates.ts';
import {parityArms,createSource} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import {withOpenFacts} from '../../src/core/persistence/context.ts';
const {arms,resetArm}=parityArms(testBackends());
const slug='notes/fence';
let projectionBytes:string|undefined;
async function seed(engine:BrainEngine){
 await engine.putPage(slug,{type:'note',title:'Fence',compiled_truth:'Fence fixture.',timeline:''});
 const ids=await engine.insertFacts([
  {row_num:1,fact:'Held claim',source:'fence',visibility:'private',source_markdown_slug:slug,entity_slug:slug},
  {row_num:2,fact:'Kept claim',source:'ordinary',visibility:'private',source_markdown_slug:slug,entity_slug:slug},
  {row_num:3,fact:'Extractor claim',source:'cli:extract-conversation-facts:fixture',visibility:'private',source_markdown_slug:slug,entity_slug:slug},
  {row_num:4,fact:'Open claim',source:'fence',visibility:'private',source_markdown_slug:slug,entity_slug:slug},
 ],{source_id:'default'});
 return ids.ids;
}
for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`fact projection ${backend}: same-transaction candidate visibility and retiring/kept outcome`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await engine.transaction(async tx=>{
   const ids=await seed(tx);
   const target={sourceId:'default',slug,incoming:JSON.stringify([{row_num:3,fact:'New extractor claim',visibility:'private'}])};
   const rows=await tx.listFenceRetireCandidates(target);expect(rows.map(r=>r.fact)).toEqual(['Held claim','Kept claim','Extractor claim','Open claim']);
   const result=await projectFactFenceGeneration(tx,{...target,read:{state:'absent'},rows:[{row_num:3,fact:'New extractor claim',visibility:'private'}],writer:'test',prior:new Set(['1\0Held claim\0private'])});
   expect({retiring:result.retiring,retireIds:result.retireIds,kept:result.kept}).toEqual({retiring:2,retireIds:[ids[0],ids[2]],kept:[ids[1],ids[3]]});
   const bytes=JSON.stringify({retiring:result.retiring,retireIds:result.retireIds,kept:result.kept});if(backend==='pglite')projectionBytes=bytes;else expect(bytes).toBe(projectionBytes!);
  });
 },60_000);
 test(`fact candidates ${backend}: SQL inline/member differential matrix and transaction read handle`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await createSource(engine,arm.backend,'foreign');
  await engine.transaction(async tx=>{
   const ids=await seed(tx);
   await tx.insertFacts([{row_num:1,fact:'Foreign claim',source:'fence',source_markdown_slug:slug,entity_slug:slug,visibility:'private'}],{source_id:'foreign'});
   for(const incoming of [[],[{row_num:1,fact:'Held claim',visibility:'private'}],[{row_num:1,fact:'Changed',visibility:'private'}],[{row_num:1,fact:'Held claim',visibility:'world'}],[{row_num:3,fact:'New claim',visibility:'private'}],[{row_num:3,fact:'Extractor claim',visibility:'private'}]]){
    const target={sourceId:'default',slug,incoming:JSON.stringify(incoming)};
    const typed=await tx.listFenceRetireCandidates(target);
    if(backend!=='rust')expect(JSON.stringify(typed)).toBe(JSON.stringify(await legacyFenceCandidates(tx,target)));
    else expect(typed.map(r=>r.row_num)).toEqual([1,2,3,4].filter(n=> !(n===3&&!incoming.some(r=>r.row_num===3))&&!incoming.some(r=>r.row_num===n&&r.fact===['Held claim','Kept claim','Extractor claim','Open claim'][n-1]&&r.visibility==='private')));
   }
   const openTarget={sourceId:'default',slug,incoming:JSON.stringify([{row_num:4,fact:'Open claim',visibility:'world'}])};
   await withOpenFacts(tx,[ids[3]!],async()=>{
    const rows=await tx.listFenceRetireCandidates(openTarget);expect(rows.some(r=>r.row_num===4)).toBe(false);
    if(backend!=='rust')expect(JSON.stringify(rows)).toBe(JSON.stringify(await legacyFenceCandidates(tx,openTarget)));
   });
   expect((await tx.listFenceRetireCandidates({sourceId:'foreign',slug,incoming:'[]'})).map(r=>r.fact)).toEqual(['Foreign claim']);
  });
 },60_000);
}

for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`fact transaction capture ${backend}: candidate read stays on the writing transaction and adds no timeout`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await engine.transaction(async tx=>{
   await seed(tx);const target={sourceId:'default',slug,incoming:'[]'};
   if(backend==='rust'){
    const {brain}=(tx as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('listFenceRetireCandidates');const native=brain.listFenceRetireCandidates;let calls=0;
    brain.listFenceRetireCandidates=async(...args:unknown[])=>{calls++;return native.apply(brain,args);};
    try{expect((await tx.listFenceRetireCandidates(target)).length).toBe(3);expect(calls).toBe(1);}finally{brain.listFenceRetireCandidates=native;}
    return;
   }
   const own=Object.getOwnPropertyDescriptor(tx,'engineSql');const base=(tx as unknown as {engineSql:Record<string,(...args:never[])=>unknown>}).engineSql;
   const seen:Array<{text:string;params:readonly unknown[]}>=[];
   const {renderFragment}=await import('../../src/core/engine-sql/fragment.ts');
   const wrapped=new Proxy(base,{get(obj,key){
    if(key==='run')return(fragment:import('../../src/core/engine-sql/fragment.ts').SqlFragment,...rest:never[])=>{seen.push(renderFragment(fragment));return obj.run(fragment as never,...rest);};
    if(key==='executeRaw')return(text:string,params:unknown[],...rest:never[])=>{seen.push({text,params});return obj.executeRaw(text as never,params as never,...rest);};
    const v=Reflect.get(obj,key);return typeof v==='function'?v.bind(obj):v;
   }});
   // A pool checkout here would use preparationRead/autocommit; the real method must use this transaction executor.
   const auto=Object.getOwnPropertyDescriptor(tx,'autocommitSql');Object.defineProperty(tx,'autocommitSql',{configurable:true,get(){throw new Error('new connection forbidden');}});
   Object.defineProperty(tx,'engineSql',{configurable:true,get:()=>wrapped});
   try{
    const rows=await tx.listFenceRetireCandidates(target);expect(rows.length).toBe(3);expect(seen).toHaveLength(1);
    expect(seen[0]!.text).toContain('CROSS JOIN (SELECT $1::text AS incoming) v');expect(seen[0]!.params).toEqual(['[]','default',slug]);
    expect(seen[0]!.text).not.toMatch(/statement_timeout|BEGIN|SET LOCAL/);
   }finally{if(own)Object.defineProperty(tx,'engineSql',own);else delete(tx as unknown as Record<string,unknown>).engineSql;if(auto)Object.defineProperty(tx,'autocommitSql',auto);else delete(tx as unknown as Record<string,unknown>).autocommitSql;}
  });
 },60_000);
 test(`fact read shadow ${backend}: same follower effects and loud native store failures`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const {wrapShadowEngine}=await import('../../src/shadow/wrapper.ts');const {newMirrorCounters}=await import('../../src/shadow/mirror.ts');const {followerEffect}=await import('./shadow-follower-effect.ts');
  type Batch={items:import('../../src/shadow/invalidations.ts').Invalidation[]};
  const wrap=(target:BrainEngine,batches:Batch[])=>wrapShadowEngine(target,{counters:newMirrorCounters(),offer(){},active:()=>true}as never,{sampleRate:0,follow:{sink:{publish:(batch:Batch)=>batches.push(batch)}}}as never);
  const typed:Batch[]=[],raw:Batch[]=[];const target={sourceId:'default',slug,incoming:'[]'};
  expect(await wrap(engine,typed).listFenceRetireCandidates(target)).toEqual([]);
  const twin=backend==='rust'?new Proxy(engine,{get(obj,key,receiver){if(key==='executeRaw')return async()=>[];const v=Reflect.get(obj,key,receiver);return typeof v==='function'?v.bind(obj):v;}}):engine;
  expect(await legacyFenceCandidates(wrap(twin,raw),target)).toEqual([]);await new Promise(resolve=>setImmediate(resolve));expect(typed).toEqual([]);expect(raw).toEqual([]);
  expect(await followerEffect(typed,{pages:['pages']})).toEqual(await followerEffect(raw,{pages:['pages']}));
  if(backend==='rust'){
   const {brain}=(engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('listFenceRetireCandidates');const native=brain.listFenceRetireCandidates;
   brain.listFenceRetireCandidates=async()=>{throw Object.assign(new Error('candidate store failed'),{code:'store_io'});};
   try{const e=await engine.listFenceRetireCandidates(target).then(()=>null,e=>e);expect(e?.code).toBe('rust_store_unreadable');expect(e?.message).toContain('candidate store failed');}finally{brain.listFenceRetireCandidates=native;}
  }
 },60_000);
}

for(const backend of testBackends()){
 test(`fact SQL ties ${backend}: frozen inline and member preserve full lifecycle preimages in row/id order`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const rollback=new Error('fixture rollback');
  await expect(engine.transaction(async tx=>{
   await seed(tx);
   // A healthy schema forbids row_num ties. Drop only in this rolled-back fixture to prove the ORDER BY tie breaker.
   await tx.executeRaw('DROP INDEX idx_facts_fence_key');
   await tx.executeRaw(`INSERT INTO facts(fact,source,source_id,source_markdown_slug,row_num,visibility,kind,entity_slug,valid_from,valid_until,expired_at,consolidated_at)
     VALUES ('Tied older lifecycle','fence','default',$1,2,'private','fact',$1,'2025-01-01','2025-02-01','2025-03-01','2025-04-01')`,[slug]);
   const target={sourceId:'default',slug,incoming:'[]'};const typed=await tx.listFenceRetireCandidates(target);
   expect(JSON.stringify(typed)).toBe(JSON.stringify(await legacyFenceCandidates(tx,target)));
   const tie=typed.filter(r=>r.row_num===2);expect(tie.map(r=>r.fact)).toEqual(['Kept claim','Tied older lifecycle']);
   expect(tie[1]!.id).toBeGreaterThan(tie[0]!.id);expect(tie[1]).toMatchObject({kind:'fact',entity_slug:slug,source:'fence',superseded_by:null,consolidated_into:null,attributed_to:null});
   expect(tie[1]!.expired_at).not.toBeNull();expect(tie[1]!.valid_until).not.toBeNull();expect(tie[1]!.consolidated_at).not.toBeNull();
   throw rollback;
  })).rejects.toBe(rollback);
 },60_000);
}
