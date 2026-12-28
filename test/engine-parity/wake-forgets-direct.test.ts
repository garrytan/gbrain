/** Contract: wake forget enqueue deduplicates pending users; lease identity guards settlement and reclaims. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('wake forget queue deduplicates pending users and settles exact leases',{methods:['queueWakeForget','claimWakeForgets','settleWakeForget']},async engine=>{
 await engine.queueWakeForget('a'.repeat(32),null);await engine.queueWakeForget('a'.repeat(32),null);expect(await engine.countPendingWakeForgets()).toBe(1);const claims=await engine.claimWakeForgets({leaseSeconds:60,limit:10});expect(claims.length).toBe(1);expect(claims[0]!.wake_user).toBe('a'.repeat(32));expect(await engine.claimWakeForgets({leaseSeconds:60,limit:10})).toEqual([]);const c=claims[0]!;expect(await engine.settleWakeForget({id:c.id,lease:'0',state:'done',attempts:1,error:null})).toBe(false);expect(await engine.settleWakeForget({id:c.id,lease:c.lease,state:'done',attempts:1,error:null})).toBe(true);expect(await engine.countPendingWakeForgets()).toBe(0);return true;
});
parityTest('wake forget pending settlement with delay prevents immediate reclaim',{methods:['queueWakeForget','claimWakeForgets','settleWakeForget']},async engine=>{
 await engine.queueWakeForget('a'.repeat(32),null);const c=(await engine.claimWakeForgets({leaseSeconds:60,limit:1}))[0]!;expect(await engine.settleWakeForget({id:c.id,lease:c.lease,state:'pending',attempts:1,error:'fixture retry',delayS:60})).toBe(true);expect(await engine.claimWakeForgets({leaseSeconds:60,limit:1})).toEqual([]);expect(await engine.countPendingWakeForgets()).toBe(1);return true;
});
