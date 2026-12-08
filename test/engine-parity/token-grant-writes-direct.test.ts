/** Contract: legacy conversion happens once; grant writes advance revisions and private axes independently. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string){if(backend==='rust')return String(((await(engine as RustEngine).openStore('writeAccessTokenGrant').brain.insertAccessToken({name:'fixture',token_hash:'fixture-hash',source_grant:null,grant_revision:1})) as {id:string}).id);return String((await engine.executeRaw<{id:string}>('INSERT INTO access_tokens(name,token_hash,grant_revision) VALUES($1,$2,1) RETURNING id',['fixture','fixture-hash']))[0]!.id);}
const columns={source_grant:'scalar',source_id:'default',federated_read:null,allowed_operations:['recall'],takes_holders:['world']};
parityTest('legacy conversion returns a new grant once and leaves later conversion attempts unchanged',{methods:['convertLegacyAccessTokenGrant']},async(engine,backend)=>{
 const id=await seed(engine,backend);const row=await engine.convertLegacyAccessTokenGrant(id,columns);expect(row!.source_grant).toBe('scalar');expect(Number(row!.grant_revision)).toBe(2);expect(await engine.convertLegacyAccessTokenGrant(id,columns)).toBeNull();return {source_grant:row!.source_grant,revision:Number(row!.grant_revision)};
});
parityTest('grant writes advance revisions and update private page or fact axes separately',{methods:['writeAccessTokenGrant','writeAccessTokenPrivateGrant']},async(engine,backend)=>{
 const id=await seed(engine,backend);expect(await engine.writeAccessTokenGrant(id,{columns,scopes:['read'],permissions:{takes_holders:['world']}})).toBe(2);await engine.writeAccessTokenPrivateGrant(id,'private_pages','granted_sources');await engine.writeAccessTokenPrivateGrant(id,'private_facts','none');const row=(await engine.listAccessTokenRows())[0]!;expect(row.private_pages).toBe('granted_sources');expect(row.private_facts).toBe('none');expect(row.scopes).toEqual(['read']);expect(await engine.writeAccessTokenGrant('22222222-2222-4222-8222-222222222222',{columns,scopes:null,permissions:{}})).toBeNull();return {pages:row.private_pages,facts:row.private_facts,scopes:row.scopes};
});
