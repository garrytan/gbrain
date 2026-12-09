/** Contract: access token listing includes revoked tokens and sorts newest creation first. Native rows omit hashes. */
import {expect} from 'bun:test';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('token rows include revoked rows in newest-first order',{methods:['listAccessTokenRows']},async(engine,backend)=>{
 for(const [name,at,revoked] of [['fixture-old','2020-01-01T00:00:00Z',null],['fixture-new','2021-01-01T00:00:00Z','2022-01-01T00:00:00Z']] as const){
 if(backend==='rust')await(engine as RustEngine).openStore('listAccessTokenRows').brain.insertAccessToken({name,token_hash:name,created_at:at,revoked_at:revoked});
 else await engine.executeRaw('INSERT INTO access_tokens(name,token_hash,created_at,revoked_at) VALUES($1,$2,$3,$4)',[name,name,at,revoked]);
 }
 const rows=await engine.listAccessTokenRows();expect(rows.map(r=>r.name)).toEqual(['fixture-new','fixture-old']);expect(rows[0]!.created_at).toBeInstanceOf(Date);expect(rows[0]!.revoked_at).toBeInstanceOf(Date);expect(rows[1]!.revoked_at).toBeNull();
 return rows.map(r=>({name:r.name,created:r.created_at,revoked:r.revoked_at}));
});
parityTest('token row listing returns no rows for an empty store',{methods:['listAccessTokenRows']},async engine=>{
 const rows=await engine.listAccessTokenRows();expect(rows).toEqual([]);return rows;
});
