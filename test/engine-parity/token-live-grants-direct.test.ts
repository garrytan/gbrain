/** Contract: token liveness and grant reads exclude revoked rows; read-shared revision writes preserve exact identity. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
const id='11111111-1111-4111-8111-111111111111';
async function seed(engine:BrainEngine,backend:string,revoked:boolean){
 if(backend==='rust')return String((await(engine as RustEngine).openStore('accessTokenLive').brain.insertAccessToken({id,name:'fixture',token_hash:'fixture-hash',private_pages:'none',permissions:{takes_holders:['world']},revoked_at:revoked?'2020-01-01T00:00:00Z':null}) as {id:string}).id);
 else await engine.executeRaw('INSERT INTO access_tokens(id,name,token_hash,revoked_at) VALUES($1::uuid,$2,$3,$4)',[id,'fixture','fixture-hash',revoked?'2020-01-01T00:00:00Z':null]);
 return id;
}
parityTest('live token grants return selected fields and exact read-shared revisions',{methods:['accessTokenLive','readActiveAccessTokenGrant','setAccessTokenReadSharedRevision']},async(engine,backend)=>{
 const id=await seed(engine,backend,false);expect(await engine.accessTokenLive(id)).toBe(true);expect(await engine.readActiveAccessTokenGrant(id,'private_pages')).toEqual({value:'none'});expect(await engine.readActiveAccessTokenGrant(id,'permissions')).toEqual({value:{takes_holders:['world']}});for(const run of [() => engine.readActiveAccessTokenGrant('not-a-uuid','permissions'),() => engine.setAccessTokenReadSharedRevision('not-a-uuid',3)])await expect(run()).rejects.toThrow('invalid input syntax for type uuid');await engine.setAccessTokenReadSharedRevision(id,3);expect(Number((await engine.listAccessTokenRows())[0]!.read_shared_revision)).toBe(3);await engine.setAccessTokenReadSharedRevision(id,null);expect((await engine.listAccessTokenRows())[0]!.read_shared_revision).toBeNull();return true;
});
parityTest('revoked or missing token grants return no active rows',{methods:['accessTokenLive','readActiveAccessTokenGrant']},async(engine,backend)=>{
 const id=await seed(engine,backend,true);for(const key of [id,'22222222-2222-4222-8222-222222222222']){expect(await engine.accessTokenLive(key)).toBe(false);expect(await engine.readActiveAccessTokenGrant(key,'permissions')).toBeNull();}return false;
});
