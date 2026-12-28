/** Contract: client liveness excludes soft-deleted rows; lifetime writes still target retained client rows. Migration audit population is not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('client lifetime writes preserve exact client identity and deleted-row storage',{methods:['oauthClientLive','setOauthClientTokenTtl']},async(engine)=>{
 await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',['fixture','Fixture']);
 expect(await engine.oauthClientLive('fixture')).toBe(true);expect(await engine.setOauthClientTokenTtl('fixture',600)).toBe(true);expect(Number((await engine.readOauthClientForUpdate('fixture'))!.token_ttl)).toBe(600);await engine.softDeleteOauthClient('fixture');expect(await engine.oauthClientLive('fixture')).toBe(false);expect(await engine.setOauthClientTokenTtl('fixture',900)).toBe(true);expect(Number((await engine.readOauthClientForUpdate('fixture'))!.token_ttl)).toBe(900);return true;
});
parityTest('migration-clamp reads refuse until the Rust adapter exposes audit rows',{methods:['readTokenLifetimeClampedClients']},async(engine)=>{
 expect(await engine.readTokenLifetimeClampedClients()).toEqual([]);return [];
});
parityTest('missing client writes return false',{methods:['oauthClientLive','setOauthClientTokenTtl']},async engine=>{
 expect(await engine.oauthClientLive('missing')).toBe(false);expect(await engine.setOauthClientTokenTtl('missing',600)).toBe(false);return false;
});
