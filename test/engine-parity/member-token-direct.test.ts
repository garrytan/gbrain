/** Contract: member token reads project grant columns and exclude revoked tokens. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
const {parityTest}=parityArms(testBackends());
parityTest('member token reads preserve a live grant with either lock option',{methods:['readAccessTokenMemberGrant']},async(engine,backend)=>{
 let id:string;
 if(backend==='rust')id=(await(engine as RustEngine).openStore('readAccessTokenMemberGrant').brain.insertAccessToken({name:'fixture',token_hash:'fixture-hash',scopes:['read'],source_grant:'scalar',source_id:'default',permissions:{takes_holders:['world']}})).id;
 else id=(await engine.executeRaw<{id:string}>("INSERT INTO access_tokens(name,token_hash,scopes,source_grant,source_id,grant_revision) VALUES('fixture','fixture-hash',ARRAY['read'],'scalar','default',1) RETURNING id"))[0]!.id;
 const row=await engine.readAccessTokenMemberGrant(id,{lock:true});expect(row).toMatchObject({id,scopes:['read'],source_grant:'scalar',source_id:'default'});
 expect(await engine.readAccessTokenMemberGrant(id,{lock:false})).toEqual(row);
 expect(engine.readAccessTokenMemberGrant('not-a-uuid')).rejects.toThrow('invalid input syntax for type uuid');
 const {id:opaque,...grant}=row!;return grant;
});
parityTest('member token reads return undefined for revoked or missing UUIDs',{methods:['readAccessTokenMemberGrant']},async(engine,backend)=>{
 let id:string;
 if(backend==='rust')id=(await(engine as RustEngine).openStore('readAccessTokenMemberGrant').brain.insertAccessToken({name:'fixture',token_hash:'fixture-hash',revoked_at:'2025-01-01T00:00:00Z'})).id;
 else id=(await engine.executeRaw<{id:string}>("INSERT INTO access_tokens(name,token_hash,revoked_at) VALUES('fixture','fixture-hash','2025-01-01T00:00:00Z') RETURNING id"))[0]!.id;
 expect(await engine.readAccessTokenMemberGrant(id)).toBeUndefined();expect(await engine.readAccessTokenMemberGrant('11111111-2222-4333-8444-555555555555')).toBeUndefined();return {missing:true};
});
