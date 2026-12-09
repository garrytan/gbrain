/** Contract: member status and group mutations preserve unrelated members and remove tombstoned memberships. Concurrent group creation is not covered. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
for(const tombstone of [false,true])parityTest(`member mutations ${tombstone?'tombstone exact member':'preserve exact status and group changes'}`,{methods:['setAccessMemberDisabled','setAccessMemberEmail','setAccessMemberKind','tombstoneAccessMember','addAccessGroupMembers','removeAccessGroupMembers','deleteAccessGroup']},async engine=>{
 for(const id of ['fixture-a','fixture-b'])await engine.insertAccessMember({id,displayName:null,email:null,kind:'person',groups:[],bindTokenId:null});
 expect(await engine.addAccessGroupMembers('fixture-group',['fixture-a'])).toBe(true);expect(await engine.addAccessGroupMembers('fixture-group',['fixture-a'])).toBe(false);
 await engine.setAccessMemberDisabled('fixture-a',true);await engine.setAccessMemberDisabled('fixture-a',false);expect(await engine.setAccessMemberEmail('fixture-a','alice@example.test')).toBe(true);await engine.setAccessMemberKind('fixture-a','audience');
 if(tombstone){await engine.tombstoneAccessMember('fixture-a');expect(await engine.setAccessMemberEmail('fixture-a','other@example.test')).toBe(false);}else{await engine.removeAccessGroupMembers('fixture-group',['fixture-a']);await engine.addAccessGroupMembers('fixture-group',['fixture-b']);await engine.deleteAccessGroup('fixture-group');}
 await engine.removeAccessGroupMembers('fixture-missing',[]);await engine.deleteAccessGroup('fixture-missing');await engine.tombstoneAccessMember('fixture-missing');
 const rows=await engine.listAccessMemberRows(true);expect(rows).toHaveLength(2);expect(rows.every(r=>!(r.groups as string[]|undefined)?.length)).toBe(true);return rows.map(r=>({id:r.id,email:r.email,kind:r.kind,disabled:!!r.disabled_at,removed:!!r.tombstoned_at,groups:r.groups}));
});
