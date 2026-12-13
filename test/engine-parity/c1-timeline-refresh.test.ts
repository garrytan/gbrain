import {test,expect} from 'bun:test';
import {wrapShadowEngine} from '../../src/shadow/wrapper.ts';
import {newMirrorCounters} from '../../src/shadow/mirror.ts';
import {followerEffect} from './shadow-follower-effect.ts';
import {createWriteSampler} from '../../src/shadow/write-capture.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tallyOn} from '../helpers/shadow-write-compare-scenarios.ts';
import {writeFamily} from '../../src/shadow/write-compare.ts';
import {memberKind,UNMAPPED_WRITE_MEMBERS} from '../../src/shadow/write-map.ts';
import {SQL,legacyRefresh} from '../helpers/c1-legacy-timeline-refresh.ts';
test('lane-only timeline refresh preserves raw follower effects and sampled-write family',async()=>{
 const plans={timeline:['timeline_entries'],marks:['owner_only_marks'],both:['timeline_entries','owner_only_marks']};const results=[];
 for(const json of ['[]','[{"id":1,"detail":"old","next":"new"}]'])for(const name of ['executeRaw','refreshCanonicalTimelineDetails']){
  const batches:any[]=[],lines:any[]=[];const writes=createWriteSampler({rate:1,active:()=>true,send(line){lines.push(JSON.parse(line));return true;}});
  const engine={executeRaw:async()=>[],refreshCanonicalTimelineDetails:async()=>[]};
  const wrapped=wrapShadowEngine(engine as never,{counters:newMirrorCounters(),offer(){},active:()=>true}as never,{sampleRate:0,writes,follow:{sink:{publish:b=>batches.push(b)}}});
  const args=name==='executeRaw'?[SQL,[1,json]]:[1,json];await(wrapped as any)[name](...args);await new Promise(r=>setImmediate(r));
  expect(writeFamily(name,name==='executeRaw'?[SQL]:undefined,args)).toBe('timeline_entries');
  expect(lines.map(({op,...rest})=>rest)).toEqual([{t:'write',outcome:'capability_missing',family:'timeline_entries'}]);
  const dir=mkdtempSync('/var/tmp/c1-timeline-tally-');try{const{tally,counts}=tallyOn(dir);for(const line of lines)tally.note(line.outcome,line.family,1);expect(tally.save()).toBe(true);const c=counts();expect({comparable:c.comparable,uncomparable:c.uncomparable,unexplained_difference:c.unexplained_difference,capability_missing:c.capability_missing,byFamily:c.capability_missing_by_family}).toEqual({comparable:0,uncomparable:0,unexplained_difference:0,capability_missing:1,byFamily:{timeline_entries:1}});}finally{rmSync(dir,{recursive:true,force:true});}
  results.push(await followerEffect(batches,plans));
 }
 expect(results[1]).toEqual(results[0]);expect(results[3]).toEqual(results[2]);expect(memberKind('refreshCanonicalTimelineDetails')).toBe('mapped');expect(UNMAPPED_WRITE_MEMBERS.has('refreshCanonicalTimelineDetails')).toBe(false);
});
import type {BrainEngine} from '../../src/core/engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const{arms,resetArm}=parityArms(testBackends());const slug='notes/refresh';
type Lane=BrainEngine&{refreshCanonicalTimelineDetails(id:number,json:string):Promise<unknown[]>};
async function seed(tx:BrainEngine){
 for(const key of [slug,'notes/other','events/example'])await tx.putPage(key,{type:'note',title:'Refresh',compiled_truth:'Refresh.',timeline:''});
 for(const summary of ['match','changed'])await tx.addTimelineEntry(slug,{date:'2025-01-01',summary,source:'fixture',detail:'old'});
 await tx.addTimelineEntry('notes/other',{date:'2025-01-01',summary:'other',source:'fixture',detail:'old'});
 await tx.upsertEventProjection({depthSlug:slug,eventSlug:'events/example',date:'2025-02-01',summary:'event',detail:'old'});
 const pageId=(await tx.readPageSnapshot(slug,{sourceId:'default'}))!.page.id,otherId=(await tx.readPageSnapshot('notes/other',{sourceId:'default'}))!.page.id;
 const own=await tx.listStoredTimelineRowsOrdered(pageId),other=(await tx.listStoredTimelineRowsOrdered(otherId))[0]!,event=(await tx.getTimeline(slug)).find(r=>r.summary==='event')!;
 const json=JSON.stringify([{id:own[0]!.id,detail:'old',next:'new'},{id:own[1]!.id,detail:'stale',next:'bad'},{id:other.id,detail:'old',next:'bad'},{id:Number(event.id),detail:'old',next:'bad'}]);return{pageId,otherId,json};
}
for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`refresh differential ${backend}: exact preimage protects changed other-page and event rows`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);
  const run=async(read:(tx:BrainEngine,id:number,json:string)=>Promise<unknown[]>)=>arm.engine.transaction(async tx=>{
   const{pageId,otherId,json}=await seed(tx);expect(await read(tx,pageId,'[]')).toEqual([]);expect(await read(tx,pageId,json)).toEqual([]);
   const rows=(await tx.listStoredTimelineRowsOrdered(pageId)).map(r=>({summary:r.summary,detail:r.detail}));expect(rows).toEqual([{summary:'match',detail:'new'},{summary:'changed',detail:'old'}]);
   expect((await tx.listStoredTimelineRowsOrdered(otherId))[0]!.detail).toBe('old');expect((await tx.getTimeline(slug)).find(r=>r.summary==='event')!.detail).toBe('old');return rows;
  });
  if(backend!=='rust'){const raw=await run(legacyRefresh);await resetArm(arm);expect(await run((tx,id,json)=>(tx as Lane).refreshCanonicalTimelineDetails(id,json))).toEqual(raw);}else await run((tx,id,json)=>(tx as Lane).refreshCanonicalTimelineDetails(id,json));
 },60000);
 test(`refresh pipeline ${backend}: synchronous send after inserts and loud native failure`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);
  await arm.engine.transaction(async tx=>{
   const{pageId,json}=await seed(tx);const{pipelined}=await import('../../src/core/page-state/transactions.ts');const sent:string[]=[];
   if(backend==='rust'){
    const{brain}=(tx as any).openStore('refreshCanonicalTimelineDetails');const native=brain.updateTimelineDetails;
    brain.updateTimelineDetails=(...args:unknown[])=>{sent.push('refresh');return native.apply(brain,args);};
    try{await pipelined(tx,[()=>{sent.push('insert');return Promise.resolve([]);},()=>(tx as Lane).refreshCanonicalTimelineDetails(pageId,json)]);expect(sent).toEqual(['insert','refresh']);}finally{brain.updateTimelineDetails=native;}
    brain.updateTimelineDetails=()=>{throw Object.assign(new Error('refresh store failed'),{code:'store_io'});};try{await expect((tx as Lane).refreshCanonicalTimelineDetails(pageId,json)).rejects.toMatchObject({code:'rust_store_unreadable'});}finally{brain.updateTimelineDetails=native;}return;
   }
   const descriptor=Object.getOwnPropertyDescriptor(tx,'engineSql'),auto=Object.getOwnPropertyDescriptor(tx,'autocommitSql'),base=(tx as any).engineSql;const seen:any[]=[];
   Object.defineProperty(tx,'engineSql',{configurable:true,get:()=>new Proxy(base,{get(obj,key){if(key==='executeRaw')return(text:string,params:unknown[])=>{sent.push('refresh');seen.push({text,params});return obj.executeRaw(text,params);};const v=Reflect.get(obj,key);return typeof v==='function'?v.bind(obj):v;}})});
   Object.defineProperty(tx,'autocommitSql',{configurable:true,get(){throw new Error('no new checkout');}});
   try{await pipelined(tx,[()=>{sent.push('insert');return Promise.resolve([]);},()=>(tx as Lane).refreshCanonicalTimelineDetails(pageId,json)]);expect(sent).toEqual(['insert','refresh']);expect(seen).toEqual([{text:SQL,params:[pageId,json]}]);expect(seen[0].text).not.toMatch(/BEGIN|statement_timeout|SET LOCAL/);}
   finally{if(descriptor)Object.defineProperty(tx,'engineSql',descriptor);else delete(tx as any).engineSql;if(auto)Object.defineProperty(tx,'autocommitSql',auto);else delete(tx as any).autocommitSql;}
  });
 },60000);
}
