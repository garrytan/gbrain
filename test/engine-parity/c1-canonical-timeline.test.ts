import {test,expect} from 'bun:test';
import {wrapShadowEngine} from '../../src/shadow/wrapper.ts';
import {newMirrorCounters} from '../../src/shadow/mirror.ts';
import {followerEffect} from './shadow-follower-effect.ts';
import {createWriteSampler} from '../../src/shadow/write-capture.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tallyOn} from '../helpers/shadow-write-compare-scenarios.ts';
import {writeFamily} from '../../src/shadow/write-compare.ts';
import {memberKind,UNMAPPED_WRITE_MEMBERS} from '../../src/shadow/write-map.ts';
import {SQL,legacyCanonicalDelete} from '../helpers/c1-legacy-canonical-timeline.ts';
test('lane-only timeline delete preserves raw follower effects and sampled-write family',async()=>{
 const plans={timeline:['timeline_entries'],marks:['owner_only_marks'],both:['timeline_entries','owner_only_marks']};const results=[];
 for(const name of ['executeRaw','deleteCanonicalTimelineRows']){
  const batches:any[]=[],lines:any[]=[];const writes=createWriteSampler({rate:1,active:()=>true,send(line){lines.push(JSON.parse(line));return true;}});
  const engine={executeRaw:async()=>[],deleteCanonicalTimelineRows:async()=>[]};
  const wrapped=wrapShadowEngine(engine as never,{counters:newMirrorCounters(),offer(){},active:()=>true}as never,{sampleRate:0,writes,follow:{sink:{publish:b=>batches.push(b)}}});
  const args=name==='executeRaw'?[SQL,[1,'[]']]:[1,'[]'];await(wrapped as any)[name](...args);await new Promise(r=>setImmediate(r));
  expect(writeFamily(name,name==='executeRaw'?[SQL]:undefined,args)).toBe('timeline_entries');
  expect(lines.map(({op,...rest})=>rest)).toEqual([{t:'write',outcome:'capability_missing',family:'timeline_entries'}]);
  const dir=mkdtempSync('/var/tmp/c1-timeline-tally-');try{const{tally,counts}=tallyOn(dir);for(const line of lines)tally.note(line.outcome,line.family,1);expect(tally.save()).toBe(true);const c=counts();expect({comparable:c.comparable,uncomparable:c.uncomparable,unexplained_difference:c.unexplained_difference,capability_missing:c.capability_missing,byFamily:c.capability_missing_by_family}).toEqual({comparable:0,uncomparable:0,unexplained_difference:0,capability_missing:1,byFamily:{timeline_entries:1}});}finally{rmSync(dir,{recursive:true,force:true});}
  results.push(await followerEffect(batches,plans));
 }
 expect(results[1]).toEqual(results[0]);expect(memberKind('deleteCanonicalTimelineRows')).toBe('mapped');expect(UNMAPPED_WRITE_MEMBERS.has('deleteCanonicalTimelineRows')).toBe(false);
});
import type {BrainEngine} from '../../src/core/engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import type {TimelineRowDeletion} from '../../src/core/engine-sql/timeline-reads.ts';
const{arms,resetArm}=parityArms(testBackends());const slug='notes/timeline';
type Lane=BrainEngine&{deleteCanonicalTimelineRows(pageId:number,json:string):Promise<Array<{date:string;removed:boolean}>>};
async function seed(tx:BrainEngine){
 for(const key of [slug,'notes/other','events/example'])await tx.putPage(key,{type:'note',title:'Timeline',compiled_truth:'Timeline fixture.',timeline:''});
 for(const [i,summary]of ['remove','held','changed','keep'].entries())await tx.addTimelineEntry(slug,{date:`2025-01-0${i+1}`,source:'fixture',summary,detail:'old'});
 await tx.addTimelineEntry('notes/other',{date:'2025-02-01',source:'fixture',summary:'other',detail:'old'});
 await tx.upsertEventProjection({depthSlug:slug,eventSlug:'events/example',date:'2025-03-01',summary:'event',detail:'old'});
 const pageId=(await tx.readPageSnapshot(slug,{sourceId:'default'}))!.page.id;
 const own=await tx.listStoredTimelineRowsOrdered(pageId);const otherId=(await tx.readPageSnapshot('notes/other',{sourceId:'default'}))!.page.id;
 const other=(await tx.listStoredTimelineRowsOrdered(otherId))[0]!;const all=await tx.getTimeline(slug);const event=all.find(r=>r.summary==='event')!;
 const requested:TimelineRowDeletion[]=[...own.map((row,i)=>({...row,removed:i!==3,summary:i===2?'stale-summary':row.summary})),{...other,removed:true},{id:Number(event.id),date:'2025-03-01',source:String(event.source),summary:'event',detail:'old',removed:true}];
 const held=new Set([own[1]!.id]);return{pageId,own,otherId,json:JSON.stringify(requested.filter(row=>!held.has(Number(row.id))))};
}
for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`canonical timeline ${backend}: full preimage, event and held protections in existing write transaction`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const run=async(read:(tx:BrainEngine,id:number,json:string)=>Promise<Array<{date:string;removed:boolean}>>)=>engine.transaction(async tx=>{
   const{pageId,otherId,json}=await seed(tx);const deleted=await read(tx,pageId,json);
   expect(deleted).toEqual([{date:'2025-01-01',removed:true},{date:'2025-01-04',removed:false}]);
   expect((await tx.listStoredTimelineRowsOrdered(pageId)).map(r=>r.summary)).toEqual(['held','changed']);
   expect((await tx.listStoredTimelineRowsOrdered(otherId)).map(r=>r.summary)).toEqual(['other']);
   expect((await tx.getTimeline(slug)).some(r=>r.summary==='event')).toBe(true);return deleted;
  });
  if(backend!=='rust'){const raw=await run(legacyCanonicalDelete);await resetArm(arm);expect(await run((tx,id,json)=>(tx as Lane).deleteCanonicalTimelineRows(id,json))).toEqual(raw);}
  else await run((tx,id,json)=>(tx as Lane).deleteCanonicalTimelineRows(id,json));
 },60_000);
}

for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`timeline pipeline ${backend}: synchronous submission preserves delete insert refresh order`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  await engine.transaction(async tx=>{
   const{pageId,json}=await seed(tx);const{pipelined}=await import('../../src/core/page-state/transactions.ts');const seen:Array<{text:string;params:unknown[]}>=[];
   if(backend==='rust'){
    const{brain}=(tx as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('deleteCanonicalTimelineRows');const native=brain.deleteTimelineRows;const sent:string[]=[];brain.deleteTimelineRows=(...args:unknown[])=>{sent.push('delete');return native.apply(brain,args);};
    try{await pipelined(tx,[()=>(tx as Lane).deleteCanonicalTimelineRows(pageId,json),()=>{sent.push('insert');return Promise.resolve([]);},()=>{sent.push('refresh');return Promise.resolve([]);}]);expect(sent).toEqual(['delete','insert','refresh']);}
    finally{brain.deleteTimelineRows=native;}
    brain.deleteTimelineRows=()=>{throw Object.assign(new Error('timeline store failed'),{code:'store_io'});};try{await expect((tx as Lane).deleteCanonicalTimelineRows(pageId,json)).rejects.toMatchObject({code:'rust_store_unreadable'});}finally{brain.deleteTimelineRows=native;}return;
   }
   const descriptor=Object.getOwnPropertyDescriptor(tx,'engineSql');const base=(tx as any).engineSql;const auto=Object.getOwnPropertyDescriptor(tx,'autocommitSql');
   Object.defineProperty(tx,'engineSql',{configurable:true,get:()=>new Proxy(base,{get(obj,key){if(key==='executeRaw')return(text:string,params:unknown[])=>{seen.push({text,params});return obj.executeRaw(text,params);};const v=Reflect.get(obj,key);return typeof v==='function'?v.bind(obj):v;}})});
   Object.defineProperty(tx,'autocommitSql',{configurable:true,get(){throw new Error('new checkout forbidden');}});
   try{await pipelined(tx,[()=>(tx as Lane).deleteCanonicalTimelineRows(pageId,json),()=>{seen.push({text:'insert sentinel',params:[]});return Promise.resolve([]);},()=>{seen.push({text:'refresh sentinel',params:[]});return Promise.resolve([]);}]);expect(seen.map(s=>s.text)).toEqual([SQL,'insert sentinel','refresh sentinel']);expect(seen[0]!.params).toEqual([pageId,json]);expect(seen[0]!.text).not.toMatch(/BEGIN|statement_timeout|SET LOCAL/);}
   finally{if(descriptor)Object.defineProperty(tx,'engineSql',descriptor);else delete(tx as any).engineSql;if(auto)Object.defineProperty(tx,'autocommitSql',auto);else delete(tx as any).autocommitSql;}
  });
 },60_000);
}

test('shared timeline DELETE constant stays byte-identical to frozen inline and repair writer text',async()=>{const{DELETE_CANONICAL_TIMELINE_SQL}=await import('../../src/core/engine-sql/timeline-reads.ts');expect(DELETE_CANONICAL_TIMELINE_SQL).toBe(SQL);const text=await Bun.file(new URL('../../src/core/engine-sql/timeline.ts',import.meta.url)).text();expect(text).toContain('DELETE_CANONICAL_TIMELINE_SQL as REMOVE_TIMELINE_ROWS_SQL');});
