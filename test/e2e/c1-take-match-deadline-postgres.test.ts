import {test,expect} from 'bun:test';
import postgres from '#postgres';
import {isolatedPersistencePostgres} from '../helpers/persistence-postgres.ts';
import {legacyTakeCollisions} from '../helpers/c1-legacy-take-collisions.ts';
import {boundedReads} from '../../src/core/persistence/bounded-reads.ts';
import {startClaimPhase} from '../../src/core/persistence/claim-phase.ts';
import {preparationAbortReason} from '../../src/core/persistence/coordinator.ts';
import {withReadDeadline} from '../../src/core/read-deadline.ts';
import type {BrainEngine} from '../../src/core/engine.ts';
if(process.env.DATABASE_URL)test.todo('NAMED LIMIT #11727: pre-transaction typed early 55P03 differs from raw; keep preparation raw: expired and real 55P03 lock timeout have the same diagnosis',async()=>{
 const fixture=await isolatedPersistencePostgres(process.env.DATABASE_URL!);const{engine}=fixture;
 const admin=postgres(fixture.databaseUrl,{max:1,prepare:false});let release:()=>void=()=>{};let holder:ReturnType<typeof postgres>|undefined;let locked:Promise<unknown>|undefined;
 try{
  // All future engine pool sessions inherit a short lock timeout, well before the preparation budget.
  const name=new URL(fixture.databaseUrl).pathname.slice(1);await admin.unsafe(`ALTER DATABASE ${name} SET lock_timeout='40ms'`);await engine.disconnect();await engine.connect({database_url:fixture.databaseUrl,poolSize:4});
  const run=(db:BrainEngine,typed:boolean)=>typed?db.matchTakeRows(1,[{row_num:1,claim:'new',kind:'belief',holder:'brain'}],50):legacyTakeCollisions(db,1,[{row_num:1,claim:'new',kind:'belief',holder:'brain'}],50);
  const describe=(e:any)=>({name:e?.constructor.name,code:e?.code,sqlstate:e?.sqlstate??null,diagnosis:preparationAbortReason(e)});
  const expired=[];for(const typed of [false,true]){const deadline=Date.now()-100;const db=boundedReads(engine,startClaimPhase(deadline-100,undefined,100));expired.push(describe(await withReadDeadline(deadline,()=>run(db,typed)).then(()=>null,e=>e)));}
  console.log('expired '+JSON.stringify(expired));expect(expired[1]).toEqual(expired[0]);expect(expired[0]!.code).toBe('preparation_deadline');
  holder=postgres(fixture.databaseUrl,{max:1,prepare:false});const acquired=Promise.withResolvers<void>(),released=Promise.withResolvers<void>();release=()=>released.resolve();locked=holder.begin(async sql=>{await sql.unsafe('LOCK TABLE takes IN ACCESS EXCLUSIVE MODE');acquired.resolve();await released.promise;});await acquired.promise;
  const errors=[];for(const typed of [false,true]){const deadline=Date.now()+5000;const db=boundedReads(engine,startClaimPhase(Date.now(),undefined,5000));errors.push(describe(await withReadDeadline(deadline,()=>run(db,typed)).then(()=>null,e=>e)));}
  console.log('lock_timeout '+JSON.stringify(errors));expect(errors[1]).toEqual(errors[0]);expect(errors[0]).toMatchObject({code:'preparation_deadline',sqlstate:'55P03',diagnosis:'preparation_deadline'});
 }finally{release();await locked;await holder?.end();await admin.end();await fixture.close();}
},60000);
