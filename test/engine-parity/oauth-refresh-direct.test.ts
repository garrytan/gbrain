/** Contract: refresh reads and deletion require exact hash, client and refresh token type. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string){
 if(backend==='rust'){
 const brain=(engine as RustEngine).openStore('readOauthRefreshTokenForUpdate').brain;
 await brain.insertOauthClient({client_id:'fixture-client',client_name:'Fixture'});
 for(const type of ['refresh','access'])await brain.insertOauthToken({token_hash:'fixture-'+type,token_type:type,client_id:'fixture-client',scopes:['read'],expires_at:2000000000,resource:null,created_at:1700000000});
 }else{
 await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',['fixture-client','Fixture']);
 for(const type of ['refresh','access'])await engine.executeRaw('INSERT INTO oauth_tokens(token_hash,token_type,client_id,scopes,expires_at,created_at) VALUES($1,$2,$3,$4,$5,to_timestamp($6))',['fixture-'+type,type,'fixture-client','{"read"}',2000000000,1700000000]);
 }
}
parityTest('refresh tokens round trip with timestamps and exact client scope',{methods:['readOauthRefreshTokenForUpdate']},async(engine,backend)=>{
 await seed(engine,backend);const row=await engine.readOauthRefreshTokenForUpdate('fixture-refresh','fixture-client');
 expect(row).toMatchObject({token_type:'refresh',scopes:['read'],expires_at:2000000000});expect(row!.created_at.toISOString()).toBe('2023-11-14T22:13:20.000Z');
 expect(await engine.readOauthRefreshTokenForUpdate('fixture-refresh','other')).toBeNull();
 expect(await engine.readOauthRefreshTokenForUpdate('fixture-access','fixture-client')).toBeNull();
 return {type:row!.token_type,scopes:row!.scopes,expires:row!.expires_at};
});
parityTest('refresh deletion ignores wrong clients and access tokens',{methods:['readOauthRefreshTokenForUpdate','deleteOauthRefreshToken']},async(engine,backend)=>{
 await seed(engine,backend);await engine.deleteOauthRefreshToken('fixture-refresh','other');
 expect(await engine.readOauthRefreshTokenForUpdate('fixture-refresh','fixture-client')).not.toBeNull();
 await engine.deleteOauthRefreshToken('fixture-access','fixture-client');expect(await engine.countOauthAccessTokens(0,null)).toBe(1);
 await engine.deleteOauthRefreshToken('fixture-refresh','fixture-client');expect(await engine.readOauthRefreshTokenForUpdate('fixture-refresh','fixture-client')).toBeNull();
 await engine.deleteOauthRefreshToken('fixture-refresh','fixture-client');return {deleted:true};
});
