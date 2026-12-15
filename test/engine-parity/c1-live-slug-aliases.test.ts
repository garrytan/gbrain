/** Alias preparation must retain source/live filtering and must not hide store refusals. */
import { expect, test, afterAll } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { followerEffect } from './shadow-follower-effect.ts';
import { resetGateway } from '../../src/core/ai/gateway.ts';
afterAll(() => resetGateway());
const { arms, resetArm } = parityArms(testBackends());
const read = (engine: BrainEngine, targets: string[]) => engine.readLiveSlugAliases('default', targets);
for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`live aliases ${backend}: live canonical, deleted canonical, shadowed alias and foreign isolation`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine=arm.engine;
    await createSource(engine, arm.backend, 'other');
    for (const sourceId of ['default','other']) {
      for (const name of ['live','deleted','shadowed']) {
        await engine.putPage(`notes/${name}-old`, {type:'note',title:name,compiled_truth:'Alias fixture.',timeline:''},{sourceId});
        await engine.updateSlug(`notes/${name}-old`,`notes/${name}`,{sourceId});
      }
    }
    await engine.softDeletePage('notes/deleted',{sourceId:'default'});
    await engine.putPage('notes/shadowed-old',{type:'note',title:'Shadows alias',compiled_truth:'Live alias page.',timeline:''});
    const rows=await read(engine,['notes/live-old','notes/deleted-old','notes/shadowed-old','notes/live-old']);
    expect(rows).toEqual([{alias_slug:'notes/live-old',canonical_slug:'notes/live'}]);
    expect(await engine.readLiveSlugAliases('other',['notes/deleted-old'])).toEqual([{alias_slug:'notes/deleted-old',canonical_slug:'notes/deleted'}]);
    expect(await read(engine,[])).toEqual([]);
  },60_000);
  test(`alias shadow ${backend}: master raw SELECT has the same follower effect`,async()=>{
    const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);
    const batches:Array<{items:Invalidation[]}>=[];
    const source=arm.engine;
    const shadow=wrapShadowEngine(source,{counters:newMirrorCounters(),offer(){},active:()=>true} as never,{sampleRate:0,follow:{sink:{publish:(batch:{items:Invalidation[]})=>batches.push(batch)}}} as never);
    await read(shadow,[]);await new Promise(resolve=>setImmediate(resolve));expect(batches).toEqual([]);
    expect(await followerEffect(batches,{pages:['pages']})).toEqual(await followerEffect([],{pages:['pages']}));
    const {LIVE_SLUG_ALIASES_SQL}=await import('../../src/core/engine-sql/link-endpoints.ts');
    const rawBatches:Array<{items:Invalidation[]}>=[];
    const twin=backend==='rust'?new Proxy(arm.engine,{get(target,key,receiver){if(key==='executeRaw')return async()=>[];const value=Reflect.get(target,key,receiver);return typeof value==='function'?value.bind(target):value;}}):arm.engine;
    const raw=wrapShadowEngine(twin,{counters:newMirrorCounters(),offer(){},active:()=>true} as never,{sampleRate:0,follow:{sink:{publish:(batch:{items:Invalidation[]})=>rawBatches.push(batch)}}} as never);
    await raw.executeRaw(LIVE_SLUG_ALIASES_SQL,['default',[]]);await new Promise(resolve=>setImmediate(resolve));
    expect(rawBatches).toEqual([]);expect(await followerEffect(batches,{pages:['pages']})).toEqual(await followerEffect(rawBatches,{pages:['pages']}));

  },60_000);
}

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`alias caller ${backend}: dedup, empty shortcut, missing-table-only fallback and loud errors`,async()=>{
    const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
    const { prepareAutomaticLinks }=await import('../../src/core/persistence/links-preparation.ts');
    await engine.setConfig('schema_pack','company-brain');await engine.setConfig('link_resolution.global_basename','false');
    await engine.putPage('notes/target',{type:'note',title:'Target',compiled_truth:'Target.',timeline:''});
    const page={type:'note',title:'Origin',compiled_truth:'See [[notes/target]] twice [[notes/target]].',timeline:'',frontmatter:{}};
    const original=engine.readLiveSlugAliases;const calls:unknown[]=[];
    engine.readLiveSlugAliases=async(source,targets)=>{calls.push([source,targets]);return [];};
    try {
      await prepareAutomaticLinks(engine,'notes/origin',page,'default');
      expect(calls).toEqual([['default',['notes/target']]]);
      calls.length=0;await prepareAutomaticLinks(engine,'notes/plain',{...page,compiled_truth:'No references.'},'default');expect(calls).toEqual([]);
      engine.readLiveSlugAliases=async()=>{throw Object.assign(new Error('relation "slug_aliases" does not exist'),{code:'42P01'});};
      expect((await prepareAutomaticLinks(engine,'notes/origin',page,'default')).pageKeys).toContainEqual({sourceId:'default',slug:'notes/target'});
      const capability=Object.assign(new Error('raw_sql unavailable'),{code:'engine_capability_missing'});
      engine.readLiveSlugAliases=async()=>{throw capability;};
      await expect(prepareAutomaticLinks(engine,'notes/origin',page,'default')).rejects.toBe(capability);
      await expect(prepareAutomaticLinks(engine,'notes/origin',page,'default')).rejects.toMatchObject({code:'engine_capability_missing'});
      const missingOther=Object.assign(new Error('relation "other_table" does not exist'),{code:'42P01'});
      engine.readLiveSlugAliases=async()=>{throw missingOther;};
      await expect(prepareAutomaticLinks(engine,'notes/origin',page,'default')).rejects.toBe(missingOther);
    } finally {engine.readLiveSlugAliases=original;}
    if(backend==='rust'){
      const {brain}=(engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('readLiveSlugAliases');
      const native=brain.readLiveSlugAliases;
      brain.readLiveSlugAliases=async()=>{throw Object.assign(new Error('fixture store failure'),{code:'store_io'});};
      try {
        const error=await prepareAutomaticLinks(engine,'notes/origin',page,'default').then(()=>null,error=>error);
        expect(error?.code).toBe('rust_store_unreadable');expect(error?.message).toContain('fixture store failure');
      }finally{brain.readLiveSlugAliases=native;}
    }
  },60_000);
  test(`qualified alias preparation ${backend}: foreign target resolves through the real preparer`,async()=>{
    const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
    const {withEnv}=await import('../helpers/with-env.ts');const {prepareAutomaticLinks}=await import('../../src/core/persistence/links-preparation.ts');
    await withEnv({GBRAIN_LINK_RESOLUTION_CROSS_SOURCE:'1'},async()=>{
      await createSource(engine,arm.backend,'other');await engine.setConfig('schema_pack','company-brain');await engine.setConfig('link_resolution.global_basename','false');
      await engine.putPage('notes/target',{type:'note',title:'Target',compiled_truth:'Target.',timeline:''},{sourceId:'other'});
      await engine.putPage('notes/origin',{type:'note',title:'Origin',compiled_truth:'See [[other:notes/target]].',timeline:'',frontmatter:{}});
      const snapshot=(await engine.readPageSnapshot('notes/origin',{sourceId:'default'}))!;
      const prepared=await prepareAutomaticLinks(engine,'notes/origin',snapshot.page,'default');
      expect(prepared.pageKeys).toContainEqual({sourceId:'other',slug:'notes/target'});
      const result=await engine.transaction(async tx=>{await tx.lockPageKeys(prepared.pageKeys);return prepared.apply(tx);});
      expect(result).toMatchObject({created:1,errors:0});
      expect((await engine.getLinks('notes/origin',{sourceId:'default'})).map(row=>row.to_slug)).toEqual(['notes/target']);
    });
  },60_000);
}

test('lane-only alias read has an explicit SELECT-only follower declaration',async()=>{
  const {READ_ONLY_MEMBERS}=await import('../../src/shadow/write-map.ts');
  expect(READ_ONLY_MEMBERS.has('readLiveSlugAliases')).toBe(true);
});
for(const backend of testBackends()){
  test(`alias SQL ${backend}: actual facade preserves exact text and caller dedup parameters`,async()=>{
    const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
    const {LIVE_SLUG_ALIASES_SQL}=await import('../../src/core/engine-sql/link-endpoints.ts');
    const slot=backend==='pglite'?'engineSql':'autocommitSql';const own=Object.getOwnPropertyDescriptor(engine,slot);
    const base=(engine as unknown as Record<string,unknown>)[slot] as Record<string,(...args:never[])=>unknown>;const seen:unknown[]=[];
    const wrapped=new Proxy(base,{get(target,key){if(key==='executeRaw')return(sql:string,params:unknown[],...rest:never[])=>{seen.push({sql,params});return target.executeRaw(sql as never,params as never,...rest);};const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;}});
    Object.defineProperty(engine,slot,{configurable:true,get:()=>wrapped});
    try{await read(engine,['notes/old']);}finally{if(own)Object.defineProperty(engine,slot,own);else delete(engine as unknown as Record<string,unknown>)[slot];}
    expect(seen).toEqual([{sql:LIVE_SLUG_ALIASES_SQL,params:['default',['notes/old']]}]);
  },60_000);
}
test('MCP put_page preserves full committed receipts and queued mention links across arms',async()=>{
  const {configureGateway}=await import('../../src/core/ai/gateway.ts');const {LEGACY_EMBEDDING_CONFIG}=await import('../helpers/legacy-embedding-config.ts');
  const {dispatchToolCall}=await import('../../src/mcp/dispatch.ts');const {registerLocalWriter}=await import('../../src/core/persistence/identity.ts');
  const {disposePersistenceConsumer,startPersistenceConsumer}=await import('../../src/core/persistence/service.ts');
  const results:any[]=[];
  for(const arm of arms()){
    await resetArm(arm);const engine=arm.engine;
    configureGateway({...LEGACY_EMBEDDING_CONFIG,env:{}});await registerLocalWriter(engine,'stdio');
    await engine.setConfig('schema_pack','company-brain');await engine.setConfig('link_resolution.global_basename','false');
    await engine.putPage('notes/target',{type:'note',title:'Target',compiled_truth:'Target.',timeline:''});
    const id='c0480000-0000-4000-8000-000000000299';
    const opts={remote:true,transport:'stdio' as const,sourceId:'default',config:{engine:arm.backend,embedding_disabled:true},writeWaitMs:3000};
    const raw=engine.executeRaw;const sites:string[]=[];engine.executeRaw=(async function(this:BrainEngine,...args:unknown[]){sites.push(new Error().stack??'');return raw.apply(this,args as never);}) as typeof raw;
    const consumer=startPersistenceConsumer(engine,opts.config as never) as any;
    try{await consumer.withBackgroundEffectsPaused(async()=>{
      const write=await dispatchToolCall(engine,'put_page',{request_id:id,slug:'notes/alias-body',content:'---\ntype: note\ntitle: Alias body\n---\nSee [[notes/target]].'},opts);
      const poll=await dispatchToolCall(engine,'get_write_request',{request_id:id},opts);
      const terminal=await dispatchToolCall(engine,'get_write_request',{request_id:id},opts);
      expect(write.isError).toBeUndefined();expect(poll.isError).not.toBe(true);expect(terminal.isError).not.toBe(true);
      const saved=JSON.parse((write.content[0] as {text:string}).text), receipt=JSON.parse((poll.content[0] as {text:string}).text), end=JSON.parse((terminal.content[0] as {text:string}).text);
      expect(saved.state).toBe('committed');expect(saved.request_id).toBe(id);expect(saved.chunks).toBe(1);expect(saved.auto_links.mention_links).toBe('queued');
      if(arm.backend==='rust')expect(sites.some(stack=>stack.includes('valid-time-advisory.ts'))).toBe(false);
      expect(sites.some(stack=>stack.includes('assertLargePageAdmission'))).toBe(false);
      expect(receipt.state).toBe('committed');expect(end.state).toBe('committed');expect(receipt.diagnosis).toBeUndefined();
      expect(receipt.effects.find((effect:any)=>effect.kind==='links')).toEqual({kind:'links',state:'queued'});
      expect(end.effects.find((effect:any)=>effect.kind==='links')).toEqual({kind:'links',state:'queued'});
      const page=await engine.getPage('notes/alias-body',{sourceId:'default'});expect(page).not.toBeNull();
      expect(saved.revision).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect(receipt.revision).toBe(saved.revision);expect(end.revision).toBe(saved.revision);
      if(page && 'revision' in page)expect(page.revision).toBe(saved.revision);
      for(const key of ['created_at','updated_at']){
        expect(Number.isFinite(Date.parse(saved[key]))).toBe(true);expect(receipt[key]).toBe(saved[key]);expect(end[key]).toBe(saved[key]);
      }
      expect(await engine.getChunks('notes/alias-body')).toHaveLength(1);
      expect(await engine.getLinks('notes/alias-body',{sourceId:'default'})).toEqual([]);
      expect(await engine.getLinks('notes/target',{sourceId:'default'})).toEqual([]);
      expect(await engine.getBacklinks('notes/target',{sourceId:'default'})).toEqual([]);
      results.push({backend:arm.backend,saved,receipt,end});
    });
    }finally{engine.executeRaw=raw;await disposePersistenceConsumer(engine);}
  }
  const varying=new Set(['revision','created_at','updated_at'].filter(key=>new Set(results.map(r=>r.saved[key])).size>1));
  const normalize=(value:any,backend:string,phase:string):any=>{
    if(Array.isArray(value))return value.map(v=>normalize(v,backend,phase));
    if(!value||typeof value!=='object')return value;
    return Object.fromEntries(Object.entries(value).map(([key,v])=>{
      if(varying.has(key)){
        if(key==='revision')expect(v).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
        else expect(Number.isFinite(Date.parse(v as string))).toBe(true);
        return [key,`<${key}>`];
      }
      if(backend==='postgres'&&phase==='receipt'&&key==='state'&&value.kind==='embedding'&&v==='running')return [key,'queued'];
      return [key,normalize(v,backend,phase)];
    }));
  };
  for(const phase of ['saved','receipt','end'])for(const result of results)expect(JSON.stringify(normalize(result[phase],result.backend,phase))).toBe(JSON.stringify(normalize(results[0][phase],results[0].backend,phase)));
  console.log('REVISION CASE single: '+['revision','created_at','updated_at'].map(k=>`${k}: ${varying.has(k)?'varied; validated, stable first/terminal, masked':'byte-equal; exact comparison'}`).join('; '));
},120_000);
