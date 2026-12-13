import { test, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
const { parityTest } = parityArms(testBackends());
type LinkRead = BrainEngine & { readLinkEffectStates(ids: readonly string[]): Promise<Array<{state:string;outcome:Record<string,unknown>|null}>> };
const HOST='c0480000-0000-4000-8000-000000000045',TOKEN='c0480000-0000-4000-8000-000000000044';
async function seed(e:BrainEngine, client:string) {
 const source=(await e.readSourceMembership('default'))!;const keys=['brain','principal:local_cli:link-fixture'];await e.lockPersistenceCounters(keys);
 const row=await e.insertWriteRequest({principalKind:'local_cli',principalId:'link-fixture',requestId:client,operation:'put_page',sourceId:'default',sourceIncarnation:source.incarnation,slug:'notes/effect',pageId:null,worktreeId:null,topologyGeneration:null,digest:'d'.repeat(64),intent:{kind:'put_page'},authority:{scopes:['write']},intentBytes:100,terminalReservation:4096,targetKind:'page',protocolVersion:1,admitterVersion:'parity',admitterHostId:null,counterKeys:keys,clientRequestId:null,state:'queued',deferredRefreshId:null});
 await e.transaction(tx=>tx.insertPublicationEffects({requestId:row.id,sourceId:'default',sourceIncarnation:source.incarnation,worktreeId:null,revision:null,effects:[{kind:'links',data:{}},{kind:'embedding',data:{}}]}));return row.id;
}
const summarize=(rows:Array<{state:string;outcome:Record<string,unknown>|null}>)=>({pages:rows.length,done:rows.filter(r=>r.state==='committed').length,added:rows.filter(r=>r.state==='committed').reduce((n,r)=>n+(Number(r.outcome?.added)||0),0)});
parityTest('link effect states use UUID sets, links kind only and order-independent receipt sums', {methods:['readLinkEffectStates','insertPublicationEffects','completeEffectRow']},async engine=>{
 const e=engine as LinkRead;expect(await e.readLinkEffectStates([])).toEqual([]);
 const ids=[];for(let i=1;i<=4;i++)ids.push(await seed(e,`c0480000-0000-4000-8000-${String(i).padStart(12,'0')}`));
 // Settle three links with present, absent and non-numeric added values, plus unrelated embedding effects.
 const outcomes=[{added:3},{},{added:'not-a-number'}];let links=0;
 for(let i=0;i<8;i++){
  const next=await e.selectClaimableEffect<{id:string;kind:string}>(HOST,[]);expect(next).not.toBeNull();
  if(next!.kind==='links' && links===3) break;
  await e.stampEffectClaim({id:next!.id,token:TOKEN,ownerJson:'{}'});
  await e.completeEffectRow({id:next!.id,token:TOKEN,outcomeJson:JSON.stringify(next!.kind==='links'?outcomes[links++]??{added:100}:{added:999})});
 }
 const rows=await e.readLinkEffectStates(ids);expect(rows).toHaveLength(4);
 const one=await e.readLinkEffectStates([ids[0]]);expect(one).toHaveLength(1);
 expect(await e.readLinkEffectStates(['f0000000-0000-4000-8000-0000000000ff'])).toEqual([]);
 expect(await e.readLinkEffectStates([...ids,...ids])).toHaveLength(4);
 const summary=summarize(rows);expect(summary).toEqual({pages:4,done:3,added:3});expect(summarize([...rows].reverse())).toEqual(summary);
 return {rows:rows.map(r=>JSON.stringify(r)).sort(),summary,one};
});
test('empty link-status read makes no SQL call and exact query has only links kind',async()=>{
 const impl=await import('../../src/core/engine-sql/persistence-effect-scans.ts') as any;const sent:unknown[]=[];
 const exec={executeRaw:async(...a:unknown[])=>{sent.push(a);return[];}};
 expect(await impl.readLinkEffectStates(exec,[])).toEqual([]);expect(sent).toEqual([]);
 await impl.readLinkEffectStates(exec,['a']);expect(sent).toEqual([["SELECT state,outcome FROM persistence_effects WHERE kind='links' AND request_id=ANY($1::uuid[])",[['a']]]]);
});
