/** Contract: a missing terminal job watch becomes due; explicit empty ID selection returns no watches. Other joined target states are not covered. */
import {expect} from 'bun:test';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const seeded of [false,true])parityTest(`due wake reads ${seeded?'include missing-job watch':'return empty without watches'}`,{methods:['listDueWakeWatches']},async(engine,backend)=>{
 if(seeded){const spec={event:'gbrain.job.finished',target:'999999',principalKind:'local_stdio',principalId:'fixture',memberId:null,wakeUser:'a'.repeat(32),wsSubscriptionId:'fixture-sub',expiresAt:'2099-01-01T00:00:00Z'};if(backend==='rust')await(engine as RustEngine).openStore('listDueWakeWatches').brain.openWakeWatch(spec);else await engine.executeRaw('INSERT INTO wake_subscriptions(event,target,principal_kind,principal_id,wake_user,ws_subscription_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[spec.event,spec.target,spec.principalKind,spec.principalId,spec.wakeUser,spec.wsSubscriptionId,spec.expiresAt]);}
 const rows=await engine.listDueWakeWatches();expect(rows.map(r=>r.ws_subscription_id)).toEqual(seeded?['fixture-sub']:[]);expect(await engine.listDueWakeWatches({ids:[]})).toEqual([]);return rows.map(r=>({event:r.event,target:r.target,job:r.job_id}));
});
