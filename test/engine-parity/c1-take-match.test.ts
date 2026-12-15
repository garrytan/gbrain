import {test,expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import {parityArms,createSource} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import {legacyTakeCollisions,TAKE_COLLISIONS_SQL} from '../helpers/c1-legacy-take-collisions.ts';
import {viewedEngine} from '../../src/core/persistence/switches.ts';
const{arms,resetArm}=parityArms(testBackends());
async function seed(tx:BrainEngine){
 for(const slug of ['notes/takes','notes/other'])await tx.putPage(slug,{type:'note',title:'Takes',compiled_truth:'Takes.',timeline:''});
 const id=(await tx.readPageSnapshot('notes/takes',{sourceId:'default'}))!.page.id,other=(await tx.readPageSnapshot('notes/other',{sourceId:'default'}))!.page.id;
 await tx.addTakesBatch([{page_id:id,row_num:3,claim:'three',kind:'take',holder:'brain'},{page_id:id,row_num:1,claim:'one',kind:'take',holder:'brain'},{page_id:other,row_num:2,claim:'other',kind:'take',holder:'brain'}]);return{id,other};
}
for(const backend of [...testBackends(),...(process.env.GBRAIN_TEST_RUST_ARM==='1'?['rust']:[])]){
 test(`take match ${backend}: rows order limit null fields and page/source isolation in caller transaction`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);await createSource(arm.engine,arm.backend,'foreign');
  await arm.engine.transaction(async tx=>{
   expect(viewedEngine(tx)).toBe(tx);const{id}=await seed(tx);await tx.putPage('notes/takes',{type:'note',title:'Foreign',compiled_truth:'Foreign.',timeline:''},{sourceId:'foreign'});
   const foreign=(await tx.readPageSnapshot('notes/takes',{sourceId:'foreign'}))!.page.id;await tx.addTakesBatch([{page_id:foreign,row_num:2,claim:'foreign',kind:'take',holder:'brain'}]);
   for(const [rows,limit,want]of [[[],5,[]],[[{row_num:1,claim:'one',kind:'take',holder:'brain'}],5,[]],[[{row_num:3,claim:'changed',kind:'take',holder:'brain'},{row_num:1,claim:'changed',kind:'take',holder:'brain'},{row_num:2,claim:'other',kind:'take',holder:'brain'}],5,[1,3]],[[{row_num:3,claim:null,kind:null,holder:null},{row_num:1,claim:null,kind:null,holder:null}],1,[1]],[[{row_num:1,claim:'changed',kind:'take',holder:'brain'}],0,[]]]as const){
    const actual=await tx.matchTakeRows(id,rows as never,limit);expect(actual).toEqual([...want]);if(backend!=='rust')expect(actual).toEqual(await legacyTakeCollisions(tx,id,rows as unknown as unknown[],limit));
   }
  });
 },60000);
 test(`canonical transaction ${backend}: typed collision read is first synchronous pipeline statement`,async()=>{
  const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
  const{parseMarkdown}=await import('../../src/core/markdown.ts');const{prepareCanonicalProjections}=await import('../../src/core/persistence/canonical-projections.ts');
  const page=parseMarkdown('---\ntype: note\ntitle: New\n---\nNew page.','notes/new');const project=await prepareCanonicalProjections(engine,page,'notes/new','default',null,'editing');
  await engine.transaction(async tx=>{
   await tx.putPage('notes/new',page);const id=(await tx.readPageSnapshot('notes/new',{sourceId:'default'}))!.page.id;let called=false;
   const real=tx.matchTakeRows;tx.matchTakeRows=(function(this:BrainEngine,pageId,rows,limit){expect(viewedEngine(this)).toBe(this);expect(this).toBe(tx);expect(pageId).toBe(id);expect(rows).toEqual([]);expect(limit).toBe(20);called=true;return Promise.reject(new Error('typed collision first'));})as typeof real;
   try{await expect(project(tx,id)).rejects.toThrow('typed collision first');expect(called).toBe(true);}finally{tx.matchTakeRows=real;}
  });
 },60000);
}
test('refresh adapter rejects a non-null native unit answer through existing store_corrupt mapping',async()=>{
 const{refreshCanonicalTimelineDetails}=await import('../../src/core/rust-engine/store-members/c1-carry-purge.ts');
 await expect(refreshCanonicalTimelineDetails({updateTimelineDetails:()=>Promise.resolve({})}as never,1,'[]')).rejects.toMatchObject({code:'rust_store_unreadable',reason:'store_corrupt'});
});

if(process.env.DATABASE_URL)test('Postgres transaction lock_timeout raw and typed errors stay byte-identical',async()=>{
 const postgres=(await import('#postgres')).default;const{isolatedPersistencePostgres}=await import('../helpers/persistence-postgres.ts');const fixture=await isolatedPersistencePostgres(process.env.DATABASE_URL!);const holder=postgres(fixture.databaseUrl,{max:1,prepare:false});const acquired=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();const locked=holder.begin(async sql=>{await sql.unsafe('LOCK TABLE takes IN ACCESS EXCLUSIVE MODE');acquired.resolve();await release.promise;});
 try{await acquired.promise;const answers=[];for(const typed of [false,true]){
  const error=await fixture.engine.transaction(async tx=>{expect(viewedEngine(tx)).toBe(tx);await tx.executeRaw("SET LOCAL lock_timeout='40ms'");return typed?tx.matchTakeRows(1,[],20):legacyTakeCollisions(tx,1,[],20);}).then(()=>null,e=>e);
  answers.push({name:error?.constructor.name,code:error?.code,message:error?.message,sqlstate:error?.sqlstate??null});
 }expect(answers[1]).toEqual(answers[0]);expect(answers[0]).toMatchObject({name:'PostgresError',code:'55P03'});console.log(JSON.stringify(answers));}
 finally{release.resolve();await locked;await holder.end();await fixture.close();}
},60000);
for(const backend of testBackends())test(`SQL capture ${backend}: transaction-bound match sends first exact statement without checkout`,async()=>{
 const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);await arm.engine.transaction(async tx=>{
  const{id}=await seed(tx);const slot=backend==='postgres'?'autocommitSql':'engineSql',descriptor=Object.getOwnPropertyDescriptor(tx,slot),base=(tx as any)[slot];const seen:any[]=[];
  Object.defineProperty(tx,slot,{configurable:true,get:()=>new Proxy(base,{get(obj,key){if(key==='executeRaw')return(text:string,params:unknown[])=>{seen.push({text,params});return obj.executeRaw(text,params);};const v=Reflect.get(obj,key);return typeof v==='function'?v.bind(obj):v;}})});
  try{const rows=[{row_num:1,claim:'changed',kind:'take',holder:'brain'}];const pending=tx.matchTakeRows(id,rows,20);expect(seen).toEqual([{text:TAKE_COLLISIONS_SQL,params:[id,JSON.stringify(rows),20]}]);expect(await pending).toEqual([1]);expect(seen).toHaveLength(1);}finally{if(descriptor)Object.defineProperty(tx,slot,descriptor);else delete(tx as any)[slot];}
 });
},60000);
test('take match shadow read has the same empty follower effect as the inline SELECT',async()=>{
 const{wrapShadowEngine}=await import('../../src/shadow/wrapper.ts');const{newMirrorCounters}=await import('../../src/shadow/mirror.ts');const{followerEffect}=await import('./shadow-follower-effect.ts');const batches:any[]=[];const wrapped=wrapShadowEngine({matchTakeRows:async()=>[],executeRaw:async()=>[]}as unknown as BrainEngine,{counters:newMirrorCounters(),offer(){},active:()=>true}as never,{sampleRate:0,follow:{sink:{publish:b=>batches.push(b)}}});await wrapped.matchTakeRows(1,[],20);const typed=batches.splice(0);await legacyTakeCollisions(wrapped,1,[],20);expect(typed).toEqual([]);expect(batches).toEqual([]);expect(await followerEffect(typed,{takes:['takes']})).toEqual(await followerEffect(batches,{takes:['takes']}));
});
for(const backend of testBackends())test(`clean collision ${backend}: raw and typed canonical refusal envelopes are identical`,async()=>{
 const arm=arms().find(a=>a.backend===backend)!;await resetArm(arm);const engine=arm.engine;
 const{parseMarkdown}=await import('../../src/core/markdown.ts');const{prepareCanonicalProjections}=await import('../../src/core/persistence/canonical-projections.ts');
 // Existing parser syntax from canonical take fences; same row number, changed claim.
 const page=parseMarkdown('---\ntype: note\ntitle: Collision\n---\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | changed | take | brain | 0.5 | 2025-01 | notes |\n<!--- gbrain:takes:end -->','notes/takes');
 const project=await prepareCanonicalProjections(engine,page,'notes/takes','default',null,'editing');const envelopes=[];
 for(const raw of [true,false]){
  const error=await engine.transaction(async tx=>{const{id}=await seed(tx);const original=tx.matchTakeRows;if(raw)tx.matchTakeRows=(id,rows,limit)=>legacyTakeCollisions(tx,id,[...rows],limit);
   try{return await project(tx,id);}finally{tx.matchTakeRows=original;}
  }).then(()=>null,e=>e);
  expect(error).not.toBeNull();envelopes.push({name:error?.constructor.name,code:error?.code,message:error?.message,sqlstate:error?.sqlstate??null,wire:error?.toJSON?.()});
 }
 expect(envelopes[1]).toEqual(envelopes[0]);
},60000);
test('canonical take SQL re-export stays identical and pre-transaction read uses matchTakeRows',async()=>{
 const before=await import('../../src/core/persistence/canonical-projections.ts');const shared=await import('../../src/core/engine-sql/takes.ts');expect(before.TAKE_COLLISIONS_SQL).toBe(TAKE_COLLISIONS_SQL);expect(shared.TAKE_COLLISIONS_SQL).toBe(TAKE_COLLISIONS_SQL);
 const source=await Bun.file(new URL('../../src/core/persistence/canonical-projections.ts',import.meta.url)).text();expect(source).toContain('if (prior && projectFences) await refuseCollisions(engine, prior.page.id)');expect(source).toContain('db.matchTakeRows(pageId, JSON.parse(newTakes), FENCE_ROWS_MAX)');expect(source).not.toContain('(TAKE_COLLISIONS_SQL, [');expect(source.indexOf('() => pipelined(tx, [factFields, checkTakes,')).toBeGreaterThan(0);
});
