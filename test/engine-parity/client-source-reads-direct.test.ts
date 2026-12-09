/** Contract: client reads exclude soft-deleted clients; attestation reads retain archived sources and exact config. */
import {expect} from 'bun:test';
import type {RustEngine} from '../../src/core/rust-engine.ts';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
parityTest('live client reads exclude retained deleted client rows',{methods:['readLiveOauthClients']},async(engine,backend)=>{
 for(const client_id of ['fixture-a','fixture-b']){if(backend==='rust')await(engine as RustEngine).openStore('readLiveOauthClients').brain.insertOauthClient({client_id,client_name:client_id});else await engine.executeRaw('INSERT INTO oauth_clients(client_id,client_name) VALUES($1,$1)',[client_id]);}await engine.softDeleteOauthClient('fixture-b');const rows=await engine.readLiveOauthClients();expect(rows.map(r=>r.client_id)).toEqual(['fixture-a']);return rows.map(r=>r.client_id);
});
parityTest('source attestation reads preserve config across archival and return null for missing sources',{methods:['readSourceAttestState']},async(engine,backend)=>{
 await createSource(engine,backend,'work');const before=await engine.readSourceAttestState('work');expect(before!.archived).toBe(false);await engine.archiveSource('work',24);const after=await engine.readSourceAttestState('work');expect(after!.archived).toBe(true);expect(after!.config).toEqual({...before!.config as object,federated:false});expect(await engine.readSourceAttestState('missing')).toBeNull();return after;
});
