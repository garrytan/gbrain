/** Contract: the write credential member read names the member a token or OAuth client is bound to now, and null when it is unbound or missing. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
const unbound={mayActFor:null,attestActor:null,attestOps:null,attestSources:null,attestRead:null};
async function seed(engine:BrainEngine,backend:string):Promise<string>{
 for(const id of ['fixture-a','fixture-b'])await engine.insertAccessMember({id,displayName:null,email:null,kind:'audience',groups:[],bindTokenId:null});
 if(backend==='rust'){
  const brain=(engine as RustEngine).openStore('readWriteCredentialMember').brain;
  await brain.insertOauthClient({client_id:'fixture-client',client_name:'Fixture'});
  return (await brain.insertAccessToken({name:'fixture',token_hash:'fixture-hash'})).id;
 }
 await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',['fixture-client','Fixture']);
 return (await engine.executeRaw<{id:string}>("INSERT INTO access_tokens(name,token_hash) VALUES('fixture','fixture-hash') RETURNING id"))[0]!.id;
}
parityTest('write credential member reads follow a bind, a rebind and an unbind',{methods:['readWriteCredentialMember']},async(engine,backend)=>{
 const token=await seed(engine,backend);
 expect(await engine.readWriteCredentialMember('oauth_client','fixture-client')).toBeNull();
 expect(await engine.readWriteCredentialMember('legacy_token',token)).toBeNull();
 await engine.writeCredentialBinding({kind:'client',id:'fixture-client'},{member:'fixture-a',...unbound});
 await engine.writeCredentialBinding({kind:'token',id:token},{member:'fixture-b',...unbound});
 const bound=[await engine.readWriteCredentialMember('oauth_client','fixture-client'),await engine.readWriteCredentialMember('legacy_token',token)];
 expect(bound).toEqual(['fixture-a','fixture-b']);
 await engine.writeCredentialBinding({kind:'client',id:'fixture-client'},{member:'fixture-b',...unbound});
 await engine.writeCredentialBinding({kind:'token',id:token},{member:null,...unbound});
 const moved=[await engine.readWriteCredentialMember('oauth_client','fixture-client'),await engine.readWriteCredentialMember('legacy_token',token)];
 expect(moved).toEqual(['fixture-b',null]);
 return {bound,moved};
});
parityTest('write credential member reads answer null for a missing credential',{methods:['readWriteCredentialMember']},async engine=>{
 const missing=[await engine.readWriteCredentialMember('oauth_client','missing'),await engine.readWriteCredentialMember('legacy_token','11111111-2222-4333-8444-555555555555')];
 expect(missing).toEqual([null,null]);
 return {missing};
});
