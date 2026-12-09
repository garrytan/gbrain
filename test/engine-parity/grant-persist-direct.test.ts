/** Contract: grant persistence compares the client revision and retains catalog audit provenance. */
import type {OauthClientGrantPersist} from '../../src/core/engine-sql/client-grants.ts';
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
function grant(expected:number):OauthClientGrantPersist{return {client_id:'fixture-client',expected_revision:expected,scope:'read',source_id:null,federated_read:[],source_grant:'none',takes_holders:null,bound_slug_prefixes:null,allowed_operations:null,bound_tools:null,bound_source_id:null,bound_brain_id:null,delegated_slug_prefixes:null,delegated_namespace:'job',bound_max_concurrent:1,budget_usd_per_day:null,surface:null,surface_set_by:null,token_ttl:null,grant_profile:null,grant_revision:expected+1,grant_repair_reasons:[],legacy_jobs:{brain_id:null,federated_read:[],scopes:['read'],allowed_operations:null,max_concurrent:1,budget_usd_per_day:null},audit:{actor:'fixture',action:'fixture',before_grant:'{}',after_grant:JSON.stringify({catalogProvenance:{fixture:true}})}};}
parityTest('grant persistence updates the revision and stores catalog audit provenance',{methods:['persistOauthClientGrant','readLatestCatalogProvenanceAudit']},async(engine,backend)=>{
 await seed(engine,backend);const before=(await engine.readOauthClientForUpdate('fixture-client'))!;expect(await engine.persistOauthClientGrant(grant(before.grant_revision))).toBe(true);
 expect((await engine.readOauthClientForUpdate('fixture-client'))!.grant_revision).toBe(before.grant_revision+1);
 const audit=await engine.readLatestCatalogProvenanceAudit('fixture-client');expect(audit).toEqual({catalogProvenance:{fixture:true}});return audit;
});
parityTest('grant persistence rejects stale revisions and missing clients without an audit',{methods:['persistOauthClientGrant','readLatestCatalogProvenanceAudit']},async(engine,backend)=>{
 await seed(engine,backend);expect(await engine.persistOauthClientGrant(grant(999))).toBe(false);expect(await engine.readLatestCatalogProvenanceAudit('fixture-client')).toBeNull();
 expect(await engine.persistOauthClientGrant({...grant(999),client_id:'missing'})).toBe(false);expect(await engine.readLatestCatalogProvenanceAudit('missing')).toBeNull();return {unchanged:true};
});
