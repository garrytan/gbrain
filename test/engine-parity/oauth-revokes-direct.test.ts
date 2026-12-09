/** Contract: OAuth revocation uses exact clients and token hashes and preserves other grants. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function client(engine:BrainEngine,backend:string){
 if(backend==='rust')await (engine as RustEngine).openStore('insertOauthCode').brain.insertOauthClient({client_id:'fixture-client',client_name:'Fixture'});
 else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',['fixture-client','Fixture']);
}
const code={code_hash:'fixture-code',client_id:'fixture-client',scopes:['read','write'],code_challenge:'fixture-challenge',code_challenge_method:'S256' as const,redirect_uri:'https://example.com/callback',state:'fixture-state',resource:null,expires_at:2000000000};
const token={token_hash:'fixture-refresh',token_type:'refresh' as const,client_id:'fixture-client',scopes:['read'],expires_at:2000000000,resource:null,created_at:1700000000};
parityTest('client OAuth revokes remove only the requested client codes and tokens',{methods:['deleteOauthClientCodes','deleteOauthClientTokens']},async(engine,backend)=>{
 await client(engine,backend);await engine.insertOauthCode(code);await engine.issueOauthTokens([token]);
 await engine.deleteOauthClientCodes('other');await engine.deleteOauthClientTokens('other');expect(await engine.oauthClientHoldsAuthorization(code.client_id)).toBe(true);
 await engine.deleteOauthClientCodes(code.client_id);expect(await engine.readOauthCodeForUpdate(code.code_hash,code.client_id)).toBeNull();expect(await engine.readOauthRefreshTokenForUpdate(token.token_hash,token.client_id)).not.toBeNull();
 await engine.deleteOauthClientTokens(code.client_id);expect(await engine.oauthClientHoldsAuthorization(code.client_id)).toBe(false);return {cleared:true};
});
parityTest('OAuth hash revocation requires both hash and client and is idempotent',{methods:['deleteOauthTokenByHash']},async(engine,backend)=>{
 await client(engine,backend);await engine.issueOauthTokens([token]);await engine.deleteOauthTokenByHash(token.token_hash,'other');expect(await engine.readOauthRefreshTokenForUpdate(token.token_hash,token.client_id)).not.toBeNull();
 await engine.deleteOauthTokenByHash(token.token_hash,token.client_id);expect(await engine.readOauthRefreshTokenForUpdate(token.token_hash,token.client_id)).toBeNull();await engine.deleteOauthTokenByHash(token.token_hash,token.client_id);return {deleted:true};
});
