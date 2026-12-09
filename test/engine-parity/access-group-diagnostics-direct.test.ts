/** Contract: member diagnostics expose enabled status and exact group memberships, including empty stores. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
parityTest('access group diagnostics return empty lists for an empty store',{methods:['listAccessMemberStatuses','listAccessGroupMemberships']},async engine => {
  expect(await engine.listAccessMemberStatuses()).toEqual([]);
  expect(await engine.listAccessGroupMemberships()).toEqual([]);
  return [];
});
parityTest('access group diagnostics expose each stored member and group link',{methods:['listAccessMemberStatuses','listAccessGroupMemberships']},async engine => {
  await engine.insertAccessMember({id:'fixture-b',displayName:null,email:null,kind:'person',groups:['fixture-z'],bindTokenId:null});
  await engine.insertAccessMember({id:'fixture-a',displayName:null,email:null,kind:'person',groups:['fixture-z','fixture-a'],bindTokenId:null});
  const states = await engine.listAccessMemberStatuses();
  expect(states).toEqual([{id:'fixture-a',status:'enabled'},{id:'fixture-b',status:'enabled'}]);
  const links = (await engine.listAccessGroupMemberships()).sort((a,b) => `${a.group_id}|${a.member_id}`.localeCompare(`${b.group_id}|${b.member_id}`));
  expect(links).toEqual([{group_id:'fixture-a',member_id:'fixture-a'},{group_id:'fixture-z',member_id:'fixture-a'},{group_id:'fixture-z',member_id:'fixture-b'}]);
  return {states,links};
});
