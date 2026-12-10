/** Contract: lock readers select active rows by exact ID/name; touch stamps last use once. Native lock concurrency and whole-row hashes are not covered. */
import {expect} from 'bun:test';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('active token lock reads preserve exact identity and missing-target emptiness',{methods:['lockActiveAccessTokens','lockLegacyAccessTokens']},async(engine,backend)=>{
 let id:string;if(backend==='rust')id=String(((await(engine as RustEngine).openStore('lockActiveAccessTokens').brain.insertAccessToken({name:'fixture',token_hash:'fixture-hash',source_grant:null})) as {id:string}).id);else id=String((await engine.executeRaw<{id:string}>('INSERT INTO access_tokens(name,token_hash) VALUES($1,$2) RETURNING id',['fixture','fixture-hash']))[0]!.id);
 const rows=await engine.lockActiveAccessTokens({name:'fixture'});expect(rows.map(r=>r.name)).toEqual(['fixture']);expect((await engine.lockActiveAccessTokens({id})).map(r=>r.name)).toEqual(['fixture']);expect(await engine.lockActiveAccessTokens({name:'missing'})).toEqual([]);expect((await engine.lockLegacyAccessTokens()).map(r=>r.name)).toEqual(['fixture']);return rows.map(r=>r.name);
});
parityTest('token last-use stamp skips legacy grants in unified mode and debounces updates',{methods:['touchAccessTokenLastUsed']},async(engine,backend)=>{
 let id:string;if(backend==='rust')id=String(((await(engine as RustEngine).openStore('touchAccessTokenLastUsed').brain.insertAccessToken({name:'fixture',token_hash:'fixture-hash',source_grant:null})) as {id:string}).id);else id=String((await engine.executeRaw<{id:string}>('INSERT INTO access_tokens(name,token_hash) VALUES($1,$2) RETURNING id',['fixture','fixture-hash']))[0]!.id);
 await engine.touchAccessTokenLastUsed(id,true);expect((await engine.listAccessTokenRows())[0]!.last_used_at).toBeNull();await engine.touchAccessTokenLastUsed(id,false);const at=(await engine.listAccessTokenRows())[0]!.last_used_at;expect(at).toBeInstanceOf(Date);await engine.touchAccessTokenLastUsed(id,false);expect((await engine.listAccessTokenRows())[0]!.last_used_at).toEqual(at);return true;
});
