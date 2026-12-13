import { test, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
const { parityTest } = parityArms(testBackends());
parityTest('links rearm adapter serves empty request set and is idempotent for missing requests', { methods: ['rearmLinksEffects'] }, async engine => {
  const empty = await engine.rearmLinksEffects({ sourceId:'default',requestIds:[] });
  const missing = await engine.rearmLinksEffects({ sourceId:'default',requestIds:['f0000000-0000-4000-8000-000000000001'],slugs:['notes/missing'] });
  expect({empty,missing}).toEqual({empty:0,missing:0});
  return {empty,missing};
});
test('links rearm native adapter accepts only a safe integer count', async()=>{
 const module = await import('../../src/core/rust-engine/store-members/effect-worker.ts') as any;
 for(const answer of [undefined,null,'1',{},[],1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) await expect(module.rearmLinksEffects({rearmLinksEffects:async()=>answer},{sourceId:'default',requestIds:[]})).rejects.toMatchObject({code:'store_corrupt'});
 expect(await module.rearmLinksEffects({rearmLinksEffects:async()=>2},{sourceId:'default',requestIds:[]})).toBe(2);
});

async function seed(e:BrainEngine, client:string, data:Record<string,unknown>, sourceId='default') {
 const source=(await e.readSourceMembership(sourceId))!;const keys=['brain','principal:local_cli:link-fixture'];await e.lockPersistenceCounters(keys);
 const row=await e.insertWriteRequest({principalKind:'local_cli',principalId:'link-fixture',requestId:client,operation:'put_page',sourceId,sourceIncarnation:source.incarnation,slug:'notes/effect',pageId:null,worktreeId:null,topologyGeneration:null,digest:'d'.repeat(64),intent:{kind:'put_page'},authority:{scopes:['write']},intentBytes:100,terminalReservation:4096,targetKind:'page',protocolVersion:1,admitterVersion:'parity',admitterHostId:null,counterKeys:keys,clientRequestId:null,state:'queued',deferredRefreshId:null});
 await e.transaction(tx=>tx.insertPublicationEffects({requestId:row.id,sourceId,sourceIncarnation:source.incarnation,worktreeId:null,revision:null,effects:[{kind:'links',data},{kind:'embedding',data:{}}]}));return row.id;
}
const HOST='c0480000-0000-4000-8000-000000000045', TOKEN='c0480000-0000-4000-8000-000000000044';
parityTest('links rearm filters source, UUID set, slugs, prior reconciliation and recovery; clears claims exactly once', {methods:['rearmLinksEffects','readRequestEffects','insertPublicationEffects']}, async(e,backend)=>{
 await e.insertSource({id:'other-source',name:'Other source',local_path:null,config:{}});
 const ids:string[]=[];
 for(let i=0;i<6;i++) ids.push(await seed(e,`c0480000-0000-4000-8000-${String(i+100).padStart(12,'0')}`,{slug:i===1?'notes/other':'notes/rearm',...(i===2?{batch_reconciled:false}:{})},i===4?'other-source':'default'));
 const effectIds=new Map<string,string>();
 for(let i=0;i<12;i++){
  const next=await e.selectClaimableEffect<{id:string;kind:string;request_id:string}>(HOST,[]);expect(next).not.toBeNull();
  const row=await e.stampEffectClaim<any>({id:next!.id,token:TOKEN,ownerJson:'{"fixture":true}'});
  if(row.kind==='links') effectIds.set(row.request_id,String(row.id));
  await e.completeEffectRow({id:row.id,token:TOKEN,outcomeJson:'{"added":7}'});
 }
 const held=effectIds.get(ids[3])!;
 await (await e.publicationJournalStore()).growRecoveryStaging('persistence_effects',held,{version:3,fixture:true},0);
 const read=async(id:string)=>backend==='rust'?(e as any).openStore('readRequestEffects').brain.lockEffectRow(id):(await e.executeRaw('SELECT * FROM persistence_effects WHERE id=$1',[id]))[0];
 const target=effectIds.get(ids[0])!;
 await e.stampEffectClaim({id:target,token:TOKEN,ownerJson:'{"fixture":true}'});
 const spec={sourceId:'default',requestIds:[...ids.slice(0,5),ids[0].toUpperCase()],slugs:['notes/rearm']};
 expect(await e.rearmLinksEffects(spec)).toBe(1);
 const row=await read(target);
 expect({state:row.state,token:row.execution_token,expires:row.claim_expires_at,owner:row.claim_owner,error:row.error_code,outcome:row.outcome,flag:row.data.batch_reconciled}).toEqual({state:'queued',token:null,expires:null,owner:null,error:null,outcome:null,flag:true});
 expect(Number.isFinite(Date.parse(row.next_attempt_at))).toBe(true);
 expect(await e.rearmLinksEffects(spec)).toBe(0);
 expect((await read(held)).recovery).toEqual({version:3,fixture:true});
 expect((await read(effectIds.get(ids[2])!)).data.batch_reconciled).toBe(false);
 expect(await e.rearmLinksEffects({sourceId:'default',requestIds:ids.slice(0,5)})).toBe(1);
 expect(await e.rearmLinksEffects({sourceId:'other-source',requestIds:ids})).toBe(1);
 expect(await e.rearmLinksEffects({sourceId:'default',requestIds:[ids[5]],slugs:[]})).toBe(0);
 expect(await e.rearmLinksEffects({sourceId:'default',requestIds:[ids[5]]})).toBe(1);
 for(const id of ids) expect((await e.readRequestEffects(id)).find(r=>r.kind==='embedding')!.state).toBe('committed');
 return {target:{state:row.state,flag:row.data.batch_reconciled},recovery:(await read(held)).recovery};
});
