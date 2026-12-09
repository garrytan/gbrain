/** Contract: watch transitions require exact leases and ending removes only open watches. Expiration and lease-expiry timing are not covered. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
const filter={principalKind:'local_stdio' as const,principalId:'fixture',memberId:null,scope:'open' as const};
async function seed(engine:BrainEngine,backend:string){const spec={event:'gbrain.fixture',target:'fixture',principalKind:filter.principalKind,principalId:filter.principalId,memberId:null,wakeUser:'a'.repeat(32),wsSubscriptionId:'fixture-sub',expiresAt:'2099-01-01T00:00:00Z'};if(backend==='rust')await(engine as RustEngine).openStore('claimWakeWatch').brain.openWakeWatch(spec);else await engine.executeRaw('INSERT INTO wake_subscriptions(event,target,principal_kind,principal_id,wake_user,ws_subscription_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[spec.event,spec.target,spec.principalKind,spec.principalId,spec.wakeUser,spec.wsSubscriptionId,spec.expiresAt]);return (await engine.listWakeWatches(filter))[0]!.id;}
parityTest('wake watch claim and settlement enforce exact lease ownership',{methods:['claimWakeWatch','settleWakeWatch']},async(engine,backend)=>{
 const id=await seed(engine,backend);const lease=await engine.claimWakeWatch(id,60);expect(lease).not.toBeNull();expect(await engine.claimWakeWatch(id,60)).toBeNull();expect(await engine.settleWakeWatch({id,lease:'0',state:'delivered'})).toBe(false);expect(await engine.settleWakeWatch({id,lease:lease!.lease,state:'delivered',marker:'fixture'})).toBe(true);expect(await engine.listWakeWatches(filter)).toEqual([]);return true;
});
parityTest('ending a watch changes only an open exact ID and repeats safely',{methods:['endWakeWatches']},async(engine,backend)=>{
 const id=await seed(engine,backend);const rows=await engine.endWakeWatches({reason:'unwatched',id});expect(rows.map(r=>r.ws_subscription_id)).toEqual(['fixture-sub']);expect(await engine.endWakeWatches({reason:'unwatched',id})).toEqual([]);expect(await engine.endWakeWatches({reason:'disabled'})).toEqual([]);expect(await engine.listWakeWatches(filter)).toEqual([]);return rows.map(r=>r.ws_subscription_id);
});
