/** Contract: client deletion preserves the row, and read-shared stamps accept an exact revision or null. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string){
 if(backend==='rust')await (engine as RustEngine).openStore('softDeleteOauthClient').brain.insertOauthClient({client_id:'fixture-client',client_name:'Fixture'});
 else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',['fixture-client','Fixture']);
}
parityTest('client soft deletion preserves the client row and ignores missing IDs',{methods:['softDeleteOauthClient']},async(engine,backend)=>{
 await seed(engine,backend);await engine.softDeleteOauthClient('fixture-client');await engine.softDeleteOauthClient('missing');
 const row=await engine.readOauthClientForUpdate('fixture-client');expect(row!.deleted_at).toBeInstanceOf(Date);
 expect(row!.client_name).toBe('Fixture');expect(await engine.readOauthClientForUpdate('missing')).toBeNull();return {deleted:true};
});
parityTest('client read-shared stamps can be set and cleared without changing the grant revision',{methods:['setOauthClientReadSharedRevision']},async(engine,backend)=>{
 await seed(engine,backend);const before=(await engine.readOauthClientForUpdate('fixture-client'))!;
 await engine.setOauthClientReadSharedRevision('fixture-client',3);
 const stamped=(await engine.readOauthClientForUpdate('fixture-client'))! as unknown as Record<string,unknown>;
 expect(stamped.read_shared_revision).toBe(3);expect(stamped.grant_revision).toBe(before.grant_revision);
 await engine.setOauthClientReadSharedRevision('fixture-client',null);await engine.setOauthClientReadSharedRevision('missing',1);
 const cleared=(await engine.readOauthClientForUpdate('fixture-client'))! as unknown as Record<string,unknown>;
 expect(cleared.read_shared_revision).toBeNull();return {stamp:cleared.read_shared_revision};
});
