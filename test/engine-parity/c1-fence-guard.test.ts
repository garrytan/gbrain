import {test,expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import {guardFenceRows} from '../../src/core/trust/fence-guard.ts';
import {legacyGuardRows} from '../helpers/c1-legacy-fence-guard.ts';
import {parityArms,createSource} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import {withWriteTrust,withOpenFacts} from '../../src/core/persistence/context.ts';
const fullJSON=(value:unknown)=>JSON.stringify(value,(_key,value)=>typeof value==='bigint'?{__bigint:String(value)}:value);
const {arms,resetArm}=parityArms(testBackends());const slug='notes/guard';
async function seed(tx:BrainEngine){
 await tx.putPage(slug,{type:'note',title:'Guard',compiled_truth:'Guard fixture.',timeline:''});
 return (await withWriteTrust(tx,{tier:'tool_observed',origin:null},()=>tx.insertFacts([
  {fact:'Ordinary',row_num:1,source:'fence',visibility:'private',source_markdown_slug:slug,entity_slug:slug},
  {fact:'Extractor',row_num:2,source:'cli:extract-conversation-facts:fixture',visibility:'private',source_markdown_slug:slug,entity_slug:slug},
  {fact:'Expired',row_num:3,source:'fence',visibility:'private',source_markdown_slug:slug,entity_slug:slug,expired_at:new Date('2025-01-01')},
 ],{source_id:'default'}))).ids;
}
for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`fence guard ${backend}: transaction read-own-writes and kept filter preserve guard outcome`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await engine.transaction(async tx=>{
   const ids=await seed(tx);let expired=0;
   const result=await guardFenceRows(tx,{sourceId:'default',slug,incoming:'[]',rows:[],kept:[ids[0]!],cfg:async()=>{throw new Error('empty guard must not read gate');}},async()=>{expired++;});
   expect(JSON.stringify({rows:result.rows,expired,refs:await result.finish(tx)})).toBe('{"rows":[],"expired":1,"refs":[]}');
   expect((await tx.listFenceFactRows({sourceId:'default',slug,incoming:'[]'})).map(r=>Number(r.id))).toEqual([ids[0]!]);
  });
 },60_000);
 test(`guard rows ${backend}: full ordered inline/member JSON over rank, extractor, open and source cases`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;await createSource(engine,arm.backend,'foreign');
  await engine.transaction(async tx=>{
   const ids=await seed(tx);
   for(const tier of ['agent_written','tool_observed','user_confirmed']as const){
    await withWriteTrust(tx,{tier,origin:null},async()=>{
     for(const cells of [[],[{row_num:1,fact:'Ordinary',visibility:'private'}],[{row_num:2,fact:'New extractor',visibility:'private'}],[{row_num:1,fact:'Ordinary',visibility:'world'}]]){
      const target={sourceId:'default',slug,incoming:JSON.stringify(cells)};const rows=await tx.listFenceFactRows(target);
      if(backend!=='rust')expect(fullJSON(rows)).toBe(fullJSON(await legacyGuardRows(tx,target)));
      else expect(rows.every(r=>typeof r.id==='number'&&typeof r.above==='boolean'&&typeof r.opened==='boolean')).toBe(true);
     }
    });
   }
   await withWriteTrust(tx,{tier:'user_confirmed',origin:null},()=>withOpenFacts(tx,[ids[0]!],async()=>{
    const target={sourceId:'default',slug,incoming:JSON.stringify([{row_num:1,fact:'Ordinary',visibility:'world'}])};
    const rows=await tx.listFenceFactRows(target);expect(rows.map(r=>({id:Number(r.id),opened:r.opened,above:r.above}))).toEqual([{id:ids[0],opened:true,above:false}]);
    if(backend!=='rust')expect(fullJSON(rows)).toBe(fullJSON(await legacyGuardRows(tx,target)));
   }));
   expect(await tx.listFenceFactRows({sourceId:'foreign',slug,incoming:'[]'})).toEqual([]);
  });
 },60_000);
}

for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`held proposals ${backend}: pending rejected undone guard widening but accepted does not`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await engine.transaction(async tx=>{
   const ids=await seed(tx);
   const native=backend==='rust'?(tx as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('listFenceFactRows').brain:null;
   const spec={action:'confirm' as const,sourceId:'default',target:{table:'facts' as const,id:ids[0]!},related:{table:'facts' as const,id:ids[0]!},before:{visibility:{from:'private',to:'world'}},proposer:'fixture'};
   const p=native?await native.insertTrustProposal(spec):await tx.insertTrustProposal(spec);
   await withWriteTrust(tx,{tier:'user_confirmed',origin:null},async()=>{
    for(const status of ['pending','rejected','undone','accepted']){
     if(native){if(status!=='pending')expect(await native.transitionTrustProposal(p.id,status==='rejected'?'pending':status==='undone'?'rejected':'undone',status,null,null)).toBe(true);}
     else await tx.executeRaw('UPDATE trust_proposals SET status=$2 WHERE id=$1',[p.id,status]);
     const target={sourceId:'default',slug,incoming:JSON.stringify([{row_num:1,fact:'Ordinary',visibility:'world'}])};const rows=await tx.listFenceFactRows(target);
     expect(rows.map(r=>({id:Number(r.id),above:r.above,opened:r.opened}))).toEqual(status==='accepted'?[]:[{id:ids[0],above:false,opened:false}]);
     if(!native)expect(fullJSON(rows)).toBe(fullJSON(await legacyGuardRows(tx,target)));
    }
   });
  });
 },60_000);
 test(`guard transaction capture ${backend}: real transaction handle, no checkout and no timeout`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await engine.transaction(async tx=>{
   await seed(tx);const target={sourceId:'default',slug,incoming:'[]'};
   if(backend==='rust'){
    const{brain}=(tx as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('listFenceFactRows');const native=brain.listFenceFactRows;let calls=0;
    brain.listFenceFactRows=async(...args:unknown[])=>{calls++;return native.apply(brain,args);};try{expect((await tx.listFenceFactRows(target)).length).toBe(1);expect(calls).toBe(1);}finally{brain.listFenceFactRows=native;}return;
   }
   const own=Object.getOwnPropertyDescriptor(tx,'engineSql');const base=(tx as unknown as {engineSql:Record<string,(...args:never[])=>unknown>}).engineSql;const seen:Array<{text:string;params:unknown[]}>=[];
   const{renderFragment}=await import('../../src/core/engine-sql/fragment.ts');
   Object.defineProperty(tx,'engineSql',{configurable:true,get:()=>new Proxy(base,{get(obj,key){if(key==='run')return(fragment:import('../../src/core/engine-sql/fragment.ts').SqlFragment,...rest:never[])=>{seen.push(renderFragment(fragment));return obj.run(fragment as never,...rest);};const v=Reflect.get(obj,key);return typeof v==='function'?v.bind(obj):v;}})});
   const auto=Object.getOwnPropertyDescriptor(tx,'autocommitSql');Object.defineProperty(tx,'autocommitSql',{configurable:true,get(){throw new Error('new checkout forbidden');}});
   try{expect((await tx.listFenceFactRows(target)).length).toBe(1);expect(seen).toHaveLength(1);expect(seen[0]!.params).toEqual(['[]','default',slug]);expect(seen[0]!.text).toContain('FOR UPDATE OF f');expect(seen[0]!.text).not.toMatch(/statement_timeout|BEGIN|SET LOCAL/);}
   finally{if(own)Object.defineProperty(tx,'engineSql',own);else delete(tx as unknown as Record<string,unknown>).engineSql;if(auto)Object.defineProperty(tx,'autocommitSql',auto);else delete(tx as unknown as Record<string,unknown>).autocommitSql;}
  });
 },60_000);
 test(`guard shadow ${backend}: raw and typed SELECT have equal follower effects and loud store failure`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const{wrapShadowEngine}=await import('../../src/shadow/wrapper.ts');const{newMirrorCounters}=await import('../../src/shadow/mirror.ts');const{followerEffect}=await import('./shadow-follower-effect.ts');type Batch={items:import('../../src/shadow/invalidations.ts').Invalidation[]};
  const wrap=(target:BrainEngine,batches:Batch[])=>wrapShadowEngine(target,{counters:newMirrorCounters(),offer(){},active:()=>true}as never,{sampleRate:0,follow:{sink:{publish:(b:Batch)=>batches.push(b)}}}as never);
  const typed:Batch[]=[],raw:Batch[]=[];const target={sourceId:'default',slug,incoming:'[]'};expect(await wrap(engine,typed).listFenceFactRows(target)).toEqual([]);
  const twin=backend==='rust'?new Proxy(engine,{get(obj,key,receiver){if(key==='executeRaw')return async()=>[];const v=Reflect.get(obj,key,receiver);return typeof v==='function'?v.bind(obj):v;}}):engine;
  expect(await legacyGuardRows(wrap(twin,raw),target)).toEqual([]);await new Promise(resolve=>setImmediate(resolve));expect(typed).toEqual([]);expect(raw).toEqual([]);expect(await followerEffect(typed,{pages:['pages']})).toEqual(await followerEffect(raw,{pages:['pages']}));
  if(backend==='rust'){
   const{brain}=(engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('listFenceFactRows');const native=brain.listFenceFactRows;brain.listFenceFactRows=async()=>{throw Object.assign(new Error('guard store failed'),{code:'store_io'});};
   try{const error=await engine.listFenceFactRows(target).then(()=>null,e=>e);expect(error?.code).toBe('rust_store_unreadable');expect(error?.message).toContain('guard store failed');}finally{brain.listFenceFactRows=native;}
  }
 },60_000);
}

if(process.env.DATABASE_URL)test('Postgres inline and typed fence SELECT lock exactly the selected facts, not proposal or unselected rows',async()=>{
 const{isolatedPersistencePostgres}=await import('../helpers/persistence-postgres.ts');const postgres=(await import('#postgres')).default;
 const fixture=await isolatedPersistencePostgres(process.env.DATABASE_URL!);const{engine}=fixture;const second=postgres(fixture.databaseUrl,{max:1,prepare:false});
 try{
  const ids=await engine.transaction(seed);const proposal=await engine.insertTrustProposal({action:'confirm',sourceId:'default',target:{table:'facts',id:ids[0]!},related:{table:'facts',id:ids[0]!},before:{visibility:{from:'private',to:'world'}},proposer:'fixture'});
  const incoming=JSON.stringify([{row_num:1,fact:'Ordinary',visibility:'world'}]);const target={sourceId:'default',slug,incoming};const selections:unknown[]=[];
  for(const read of [legacyGuardRows,(tx:BrainEngine,t:typeof target)=>tx.listFenceFactRows(t)]){
   await engine.transaction(tx=>withWriteTrust(tx,{tier:'user_confirmed',origin:null},async()=>{
    const rows=await read(tx,target);selections.push(fullJSON(rows));expect(rows.map(r=>Number(r.id))).toEqual([ids[0]!]);
    // NOWAIT independently proves each row's lock state. Each failure rolls back its own second-connection transaction.
    for(const id of ids){
     const attempt=second.begin(async sql=>sql.unsafe('SELECT id FROM facts WHERE id=$1 FOR UPDATE NOWAIT',[id]));
     if(id===ids[0])await expect(attempt).rejects.toMatchObject({code:'55P03'});else expect((await attempt).map(r=>Number(r.id))).toEqual([id]);
    }
    const skipped=await second.begin(sql=>sql.unsafe('SELECT id FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE SKIP LOCKED',[ids]));
    expect(skipped.map(r=>Number(r.id))).toEqual(ids.slice(1));
    const proposals=await second.begin(sql=>sql.unsafe('SELECT id FROM trust_proposals WHERE id=$1 FOR UPDATE NOWAIT',[proposal.id]));expect(proposals.map(r=>Number(r.id))).toEqual([proposal.id]);
   }));
   expect((await second.begin(sql=>sql.unsafe('SELECT id FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE NOWAIT',[ids]))).map(r=>Number(r.id))).toEqual(ids);
  }
  expect(selections[0]).toBe(selections[1]);
 }finally{await second.end();await fixture.close();}
},60_000);
