/** Contract: client reads use name/id byte order and preserve exact client lookup. */
import {expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string,id:string,name:string){
 if(backend==='rust')await (engine as RustEngine).openStore('listOauthClients').brain.insertOauthClient({client_id:id,client_name:name});
 else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$2)',[id,name]);
}
parityTest('client reads return empty and null for a fresh store',{methods:['listOauthClients','readOauthClientForUpdate']},async engine=>{
 expect(await engine.listOauthClients()).toEqual([]);expect(await engine.readOauthClientForUpdate('missing')).toBeNull();return [];
});
parityTest('client reads sort name then ID and preserve selected client fields',{methods:['listOauthClients','readOauthClientForUpdate']},async(engine,backend)=>{
 await seed(engine,backend,'fixture-z','A');await seed(engine,backend,'fixture-a','A');await seed(engine,backend,'fixture-b','B');
 const rows=await engine.listOauthClients();expect(rows.map(r=>r.client_id)).toEqual(['fixture-a','fixture-z','fixture-b']);
 const row=await engine.readOauthClientForUpdate('fixture-z');expect(row).toMatchObject({client_id:'fixture-z',client_name:'A'});expect(row!.created_at).toBeInstanceOf(Date);
 expect(await engine.readOauthClientForUpdate('missing')).toBeNull();
 return rows.map(r=>({id:r.client_id,name:r.client_name}));
});
