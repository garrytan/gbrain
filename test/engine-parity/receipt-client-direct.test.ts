/** Contract: receipt grant reads preserve missing/deleted distinctions for exact clients. */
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
parityTest('receipt client reads preserve missing and live client projections',{methods:['readOAuthClientReceiptGrant']},async(engine,backend)=>{
 expect(await engine.readOAuthClientReceiptGrant('missing')).toBeUndefined();await seed(engine,backend);
 const row=await engine.readOAuthClientReceiptGrant('fixture-client',{lock:true});expect(row).toMatchObject({deleted_at:null,source_id:null});
 expect(await engine.readOAuthClientReceiptGrant('fixture-client',{lock:false})).toEqual(row);return row;
});
parityTest('receipt client reads expose deleted status instead of treating a deleted client as missing',{methods:['readOAuthClientReceiptGrant']},async(engine,backend)=>{
 await seed(engine,backend);await engine.softDeleteOauthClient('fixture-client');const row=await engine.readOAuthClientReceiptGrant('fixture-client');
 expect(row!.deleted_at).toBeInstanceOf(Date);return {deleted:true};
});
