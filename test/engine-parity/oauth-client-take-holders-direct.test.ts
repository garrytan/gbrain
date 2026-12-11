/** Contract: the take-holder read of a write's OAuth client returns only deleted_at and takes_holders, keeps a deleted client, and answers null for a missing one. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
const CLIENTS=[
 {client_id:'open-client',takes_holders:null,deleted_at:null},
 {client_id:'held-client',takes_holders:['world','alice-example'],deleted_at:null},
 {client_id:'deleted-client',takes_holders:['world'],deleted_at:'2025-01-01T00:00:00Z'},
];
async function seed(engine:BrainEngine,backend:string){
 for(const c of CLIENTS){
  if(backend==='rust')await (engine as RustEngine).openStore('readOAuthClientTakeHolders').brain.insertOauthClient({client_name:c.client_id,...c});
  else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name,takes_holders,deleted_at) VALUES($1,$1,$2::text[],$3::timestamptz)',[c.client_id,c.takes_holders,c.deleted_at]);
 }
}
parityTest('take-holder reads return only the deletion and the holder grant of each client',{methods:['readOAuthClientTakeHolders']},async(engine,backend)=>{
 await seed(engine,backend);
 const read=async(id:string)=>{const row=await engine.readOAuthClientTakeHolders(id);return row&&{keys:Object.keys(row).sort(),deleted:row.deleted_at!=null,holders:row.takes_holders};};
 const rows={open:await read('open-client'),held:await read('held-client'),deleted:await read('deleted-client')};
 expect(rows).toEqual({
  open:{keys:['deleted_at','takes_holders'],deleted:false,holders:null},
  held:{keys:['deleted_at','takes_holders'],deleted:false,holders:['world','alice-example']},
  deleted:{keys:['deleted_at','takes_holders'],deleted:true,holders:['world']},
 });
 return rows;
});
parityTest('take-holder reads answer null for a missing client',{methods:['readOAuthClientTakeHolders']},async engine=>{
 const missing=await engine.readOAuthClientTakeHolders('missing-client');
 expect(missing).toBeNull();
 return {missing};
});
