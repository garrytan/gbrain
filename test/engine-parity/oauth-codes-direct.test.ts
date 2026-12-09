/** Contract: OAuth codes preserve exact client scope and duplicate rejection leaves the stored code unchanged. */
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
parityTest('OAuth codes round trip and delete only for the exact client',{methods:['insertOauthCode','readOauthCodeForUpdate','deleteOauthCode']},async(engine,backend)=>{
 await client(engine,backend);await engine.insertOauthCode(code);
 const row=await engine.readOauthCodeForUpdate(code.code_hash,code.client_id);
 expect(row).toMatchObject(code);expect(row!.created_at).toBeInstanceOf(Date);
 expect(await engine.readOauthCodeForUpdate(code.code_hash,'other-client')).toBeNull();
 await engine.deleteOauthCode(code.code_hash,'other-client');expect(await engine.readOauthCodeForUpdate(code.code_hash,code.client_id)).not.toBeNull();
 await engine.deleteOauthCode(code.code_hash,code.client_id);expect(await engine.readOauthCodeForUpdate(code.code_hash,code.client_id)).toBeNull();
 return {deleted:true};
});
parityTest('OAuth duplicate code rejection preserves the original and missing reads return null',{methods:['insertOauthCode','readOauthCodeForUpdate','deleteOauthCode']},async(engine,backend)=>{
 await client(engine,backend);await engine.insertOauthCode(code);
 await expect(engine.insertOauthCode({...code,state:'changed'})).rejects.toMatchObject({code:'23505'});
 expect((await engine.readOauthCodeForUpdate(code.code_hash,code.client_id))!.state).toBe('fixture-state');
 expect(await engine.readOauthCodeForUpdate('missing',code.client_id)).toBeNull();
 await engine.deleteOauthCode('missing',code.client_id);return {preserved:true};
});
