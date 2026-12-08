/** Contract: authorization presence reflects exact client code ownership. */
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
parityTest('OAuth authorization presence follows exact client code ownership',{methods:['oauthClientHoldsAuthorization']},async(engine,backend)=>{
 await client(engine,backend);expect(await engine.oauthClientHoldsAuthorization(code.client_id)).toBe(false);
 await engine.insertOauthCode(code);expect(await engine.oauthClientHoldsAuthorization(code.client_id)).toBe(true);
 expect(await engine.oauthClientHoldsAuthorization('other-client')).toBe(false);
 await engine.deleteOauthCode(code.code_hash,code.client_id);expect(await engine.oauthClientHoldsAuthorization(code.client_id)).toBe(false);return {cleared:true};
});
parityTest('OAuth authorization presence does not invent clients or grants',{methods:['oauthClientHoldsAuthorization']},async engine=>{
 const held=await engine.oauthClientHoldsAuthorization('missing');expect(held).toBe(false);return held;
});
