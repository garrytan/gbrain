/** Contract: client-name lock calls execute in a caller transaction without changing client rows. Contention and cross-process native lock exclusion are not verified. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const same of [false,true])parityTest(`client name lock permits ${same?'repeated':'distinct'} names in one transaction`,{methods:['lockOauthClientName']},async engine=>{
 await engine.transaction(async tx=>{await tx.lockOauthClientName('fixture-a');await tx.lockOauthClientName(same?'fixture-a':'fixture-b');});expect(await engine.listOauthClients()).toEqual([]);return true;
});
