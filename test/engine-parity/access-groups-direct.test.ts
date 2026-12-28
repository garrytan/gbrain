/** Contract: access group reads preserve byte order and exact group filtering. */
import {expect} from 'bun:test';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
parityTest('access group reads return empty lists for an empty store or missing group',{methods:['readAccessGroups']},async engine => {
  expect(await engine.readAccessGroups(null)).toEqual([]);
  expect(await engine.readAccessGroups('fixture-missing')).toEqual([]);
  return [];
});
parityTest('access group reads list each group and its ordered members',{methods:['readAccessGroups']},async engine => {
  await engine.insertAccessMember({id:'fixture-b',displayName:null,email:null,kind:'person',groups:['fixture-z'],bindTokenId:null});
  await engine.insertAccessMember({id:'fixture-a',displayName:null,email:null,kind:'person',groups:['fixture-z','fixture-a'],bindTokenId:null});
  const rows = await engine.readAccessGroups(null);
  expect(rows).toEqual([{id:'fixture-a',members:['fixture-a']},{id:'fixture-z',members:['fixture-a','fixture-b']}]);
  expect(await engine.readAccessGroups('fixture-z')).toEqual([rows[1]!]);
  return rows;
});
