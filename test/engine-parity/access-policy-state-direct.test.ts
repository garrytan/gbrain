/** Contract: policy state creation is idempotent and source configuration writes preserve other sources. Lock contention is not covered here. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('access store configuration writes affect only the requested source',{methods:['writeAccessStoreConfig']},async(engine,backend)=>{
 await createSource(engine,backend,'work');await engine.writeAccessStoreConfig('work','fixture-policy');expect(await engine.readAccessStoreConfig('work')).toEqual({store:'fixture-policy'});expect(await engine.readAccessStoreConfig('default')).toEqual({store:null});await engine.writeAccessStoreConfig('missing','fixture-policy');expect(await engine.readAccessStoreConfig('missing')).toBeNull();return await engine.readAccessStoreConfig('work');
});
parityTest('policy state creation repeats safely and policy lock runs in a caller transaction',{methods:['ensureAccessPolicyState','lockAccessPolicy']},async engine=>{
 expect(await engine.hasAccessPolicyState('default')).toBe(false);await engine.ensureAccessPolicyState('default');await engine.ensureAccessPolicyState('default');expect(await engine.hasAccessPolicyState('default')).toBe(true);await engine.transaction(async tx=>{await tx.lockAccessPolicy('default');expect(await tx.hasAccessPolicyState('default')).toBe(true);});return true;
});
