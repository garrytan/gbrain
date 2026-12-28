/** Contract: member insertion creates missing groups and duplicate rejection keeps existing state unchanged. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
async function refusal(run: () => Promise<unknown>) { try { await run(); return null; } catch (error) { const e = error as {code?: unknown; constraint?: unknown; constraint_name?: unknown}; return {code:e.code,constraint:e.constraint_name ?? e.constraint}; } }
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
  expect(await refusal(() => engine.insertAccessMember({...spec,groups:['fixture-new']}))).toEqual({code:'23505',constraint:'access_members_pkey'});
  const rows = await engine.listAccessMemberRows(true);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.groups).toEqual(['fixture-a','fixture-z']);
  return rows.map(r => ({id:r.id,groups:r.groups}));
});
