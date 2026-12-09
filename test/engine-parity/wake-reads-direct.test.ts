/** Contract: wake reads enforce exact principals and pending counts include only queued forget requests. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
const {parityTest}=parityArms(testBackends());
parityTest('wake watches enforce principal, member and event selectors',{methods:['listWakeWatches']},async(engine,backend)=>{
 const spec={event:'gbrain.fixture',target:'fixture-target',principalKind:'local_stdio' as const,principalId:'fixture-principal',memberId:null,wakeUser:'a'.repeat(32),wsSubscriptionId:'fixture-sub',expiresAt:'2099-01-01T00:00:00Z'};
 if(backend==='rust')await(engine as RustEngine).openStore('listWakeWatches').brain.openWakeWatch(spec);
 else await engine.executeRaw('INSERT INTO wake_subscriptions(event,target,principal_kind,principal_id,member_id,wake_user,ws_subscription_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[spec.event,spec.target,spec.principalKind,spec.principalId,null,spec.wakeUser,spec.wsSubscriptionId,spec.expiresAt]);
 const filter={principalKind:spec.principalKind,principalId:spec.principalId,memberId:null,scope:'open' as const};
 const rows=await engine.listWakeWatches(filter);expect(rows.map(r=>r.target)).toEqual(['fixture-target']);expect(rows[0]!.created_at).toBeInstanceOf(Date);
 expect(await engine.listWakeWatches({...filter,principalId:'other'})).toEqual([]);
 expect(await engine.listWakeWatches({...filter,memberId:'other'})).toEqual([]);
 expect(await engine.listWakeWatches({...filter,event:'gbrain.other',target:spec.target})).toEqual([]);
 expect((await engine.listWakeWatches({...filter,id:rows[0]!.id}))).toHaveLength(1);
 return rows.map(r=>({event:r.event,target:r.target,state:r.state,attempts:r.attempts}));
});
parityTest('pending wake forget count reflects distinct queued users',{methods:['countPendingWakeForgets']},async(engine,backend)=>{
 expect(await engine.countPendingWakeForgets()).toBe(0);
 for(const user of ['b'.repeat(32),'c'.repeat(32)]){
 if(backend==='rust')await(engine as RustEngine).openStore('countPendingWakeForgets').brain.queueWakeForget(user,null);
 else await engine.executeRaw('INSERT INTO wake_forgets(wake_user) VALUES($1)',[user]);
 }
 const count=await engine.countPendingWakeForgets();expect(count).toBe(2);return count;
});
