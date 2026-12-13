/** Contract: unbound token names are distinct, byte-ordered and exclude revoked or member-bound rows; `gbrain access serves`'s
 * read (listServesUnboundTokenNames, master's statement) returns the same names, here with names whose byte and en_US orders agree
 * (test/engine-parity/text-order-pin.test.ts pins where they differ). */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string,name:string,hash:string,revoked:string|null=null,member:string|null=null){
 if(backend==='rust')await (engine as RustEngine).openStore('listUnboundTokenNames').brain.insertAccessToken({name,token_hash:hash,revoked_at:revoked,member_id:member});
 else await engine.executeRaw('INSERT INTO access_tokens(name,token_hash,revoked_at,member_id) VALUES($1,$2,$3,$4)',[name,hash,revoked,member]);
}
parityTest('unbound token names are empty before tokens exist',{methods:['listUnboundTokenNames']},async engine=>{
 const names=await engine.listUnboundTokenNames();expect(names).toEqual([]);return names;
});
parityTest('unbound token names collapse duplicates and omit revoked or bound rows',{methods:['listUnboundTokenNames']},async(engine,backend)=>{
 await engine.insertAccessMember({id:'fixture-member',displayName:null,email:null,kind:'person',groups:[],bindTokenId:null});
 await seed(engine,backend,'fixture-z','fixture-hash-z');await seed(engine,backend,'fixture-a','fixture-hash-a');
 await seed(engine,backend,'fixture-a','fixture-hash-duplicate');
 await seed(engine,backend,'fixture-revoked','fixture-hash-revoked','2025-01-01T00:00:00Z');
 await seed(engine,backend,'fixture-bound','fixture-hash-bound',null,'fixture-member');
 const names=await engine.listUnboundTokenNames();expect(names).toEqual(['fixture-a','fixture-z']);return names;
});
parityTest('the access serves token names collapse duplicates and omit revoked or bound rows',{methods:['listServesUnboundTokenNames']},async(engine,backend)=>{
 await engine.insertAccessMember({id:'fixture-member',displayName:null,email:null,kind:'person',groups:[],bindTokenId:null});
 await seed(engine,backend,'fixture-z','fixture-hash-z');await seed(engine,backend,'fixture-a','fixture-hash-a');
 await seed(engine,backend,'fixture-a','fixture-hash-duplicate');
 await seed(engine,backend,'fixture-revoked','fixture-hash-revoked','2025-01-01T00:00:00Z');
 await seed(engine,backend,'fixture-bound','fixture-hash-bound',null,'fixture-member');
 const names=await engine.listServesUnboundTokenNames();expect(names).toEqual(['fixture-a','fixture-z']);return names;
});
