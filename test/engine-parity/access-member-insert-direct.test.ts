/** Contract: member insertion creates missing groups and duplicate rejection keeps existing state unchanged. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const spec = {id:'fixture-member',displayName:'Fixture',email:null,kind:'person' as const,groups:['fixture-z','fixture-a'],bindTokenId:null};
parityTest('member insertion creates groups and exposes the stored member', {methods:['insertAccessMember']}, async engine => {
  expect(await engine.insertAccessMember(spec)).toEqual({groupsCreated:spec.groups});
  const rows = await engine.listAccessMemberRows(false);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.id).toBe(spec.id);
  expect(rows[0]?.groups).toEqual(['fixture-a','fixture-z']);
  expect(await engine.insertAccessMember({...spec,id:'fixture-second'})).toEqual({groupsCreated:[]});
  return rows.map(r => ({id:r.id,groups:r.groups,kind:r.kind}));
});
parityTest('duplicate member rejection keeps the original member and group set', {methods:['insertAccessMember']}, async engine => {
  await engine.insertAccessMember(spec);
  let rejected = false;
  try { await engine.insertAccessMember({...spec,groups:['fixture-new']}); } catch { rejected = true; }
  expect(rejected).toBe(true);
  const rows = await engine.listAccessMemberRows(true);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.groups).toEqual(['fixture-a','fixture-z']);
  return rows.map(r => ({id:r.id,groups:r.groups}));
});
