/** Contract: OAuth grant token issue preserves exact token type, scope and duplicate refusal. */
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
const token={token_hash:'fixture-access',token_type:'access' as const,client_id:'fixture-client',scopes:['read'],expires_at:2000000000,resource:null,created_at:1700000000};
parityTest('OAuth token issue stores access and refresh tokens with distinct types',{methods:['issueOauthTokens']},async(engine,backend)=>{
 await seed(engine,backend);await engine.issueOauthTokens([token,{...token,token_hash:'fixture-refresh',token_type:'refresh'}]);
 expect(await engine.countOauthAccessTokens(0,null)).toBe(1);expect(await engine.readOauthRefreshTokenForUpdate('fixture-refresh','fixture-client')).toMatchObject({scopes:['read'],token_type:'refresh'});return {access:1,refresh:true};
});
parityTest('OAuth token issue rejects a duplicate hash without changing the existing token',{methods:['issueOauthTokens']},async(engine,backend)=>{
 await seed(engine,backend);await engine.issueOauthTokens([{...token,token_hash:'fixture-refresh',token_type:'refresh'}]);
 await expect(engine.issueOauthTokens([{...token,token_hash:'fixture-refresh',token_type:'refresh',scopes:['write']}])).rejects.toMatchObject({code:'23505'});
 expect((await engine.readOauthRefreshTokenForUpdate('fixture-refresh','fixture-client'))!.scopes).toEqual(['read']);await engine.issueOauthTokens([]);return {unchanged:true};
});
