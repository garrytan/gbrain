/** Contract: client liveness excludes soft-deleted rows; lifetime writes still target retained client rows. Migration audit population is not covered. */
import {expect} from 'bun:test';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function refusal(run:()=>Promise<unknown>):Promise<never>{try{await run();}catch(error){expect(error).toMatchObject({code:'engine_capability_missing'});throw error;}throw new Error('expected engine_capability_missing');}
parityTest('client lifetime writes preserve exact client identity and deleted-row storage',{methods:['oauthClientLive','setOauthClientTokenTtl']},async(engine,backend)=>{
 if(backend==='rust')await (engine as RustEngine).openStore('oauthClientLive').brain.insertOauthClient({client_id:'fixture',client_name:'Fixture'});else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',['fixture','Fixture']);
 expect(await engine.oauthClientLive('fixture')).toBe(true);expect(await engine.setOauthClientTokenTtl('fixture',600)).toBe(true);expect(Number((await engine.readOauthClientForUpdate('fixture'))!.token_ttl)).toBe(600);await engine.softDeleteOauthClient('fixture');expect(await engine.oauthClientLive('fixture')).toBe(false);expect(await engine.setOauthClientTokenTtl('fixture',900)).toBe(true);expect(Number((await engine.readOauthClientForUpdate('fixture'))!.token_ttl)).toBe(900);return true;
});
parityTest('migration-clamp reads refuse until the Rust adapter exposes audit rows',{methods:['readTokenLifetimeClampedClients']},async(engine,backend)=>{
 if(backend==='rust')return refusal(()=>engine.readTokenLifetimeClampedClients());
 expect(await engine.readTokenLifetimeClampedClients()).toEqual([]);return [];
});
parityTest('missing client writes return false',{methods:['oauthClientLive','setOauthClientTokenTtl']},async engine=>{
 expect(await engine.oauthClientLive('missing')).toBe(false);expect(await engine.setOauthClientTokenTtl('missing',600)).toBe(false);return false;
});
