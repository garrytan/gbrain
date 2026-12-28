/** Contract: exact client insert, guarded patch and deletion preserve unrelated clients. Whole-row default parity and concurrent patches are not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const matches of [false,true])parityTest(`client mutations honor ${matches?'matching':'mismatched'} patch guard`,{methods:['insertOauthClient','patchOauthClient','deleteOAuthClient','readOauthClientColumns']},async engine=>{
 await engine.insertOauthClient({client_id:'fixture-a',client_name:'Fixture A',token_ttl:600,surface:'full',surface_set_by:'operator',grant_revision:1});await engine.insertOauthClient({client_id:'fixture-b',client_name:'Fixture B',grant_revision:1});
 const patched=await engine.patchOauthClient('fixture-a',{token_ttl:900,surface:'verbs'},{unless_surface_set_by:matches?'operator':'other'});
 if(matches){expect(patched).toBeNull();const stored=await engine.readOauthClientForUpdate('fixture-a');expect(stored!.token_ttl).toBe(600);expect(stored!.surface).toBe('full');}else expect(patched?.row.token_ttl).toBe(900);
 expect(await engine.patchOauthClient('missing',{token_ttl:10})).toBeNull();expect((await engine.readOauthClientColumns('preflight')).sort()).toEqual(['token_ttl','surface','federated_read','source_id','deleted_at'].sort());
 expect(await engine.deleteOAuthClient('fixture-a')).toEqual({client_id:'fixture-a',client_name:'Fixture A'});expect(await engine.deleteOAuthClient('fixture-a')).toBeNull();expect((await engine.readOauthClientForUpdate('fixture-b'))!.client_name).toBe('Fixture B');return patched?{ttl:patched.row.token_ttl,before:patched.before.token_ttl}:null;
});
