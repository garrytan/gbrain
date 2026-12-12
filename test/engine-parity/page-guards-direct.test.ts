/** Contract: caller guards distinguish privacy from access, source scope, missing rows, and soft deletion. */
import { expect } from 'bun:test';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('page guards distinguish private read policy from access-only policy', {methods:['readPageHiddenFromCaller','readCallerPageAccess','readPageWorldVisible']}, async engine => {
  await engine.putPage('notes/private',{type:'note',title:'Private',compiled_truth:'fixture',frontmatter:{visibility:'private'}});
  await engine.putPage('notes/public',{type:'note',title:'Public',compiled_truth:'fixture'});
  expect(await engine.readPageHiddenFromCaller('default','notes/private',{policy:'read'})).toBe(true);
  expect(await engine.readPageHiddenFromCaller('default','notes/private',{policy:'access'})).toBe(false);
  expect(await engine.readPageWorldVisible('default','notes/private')).toBe(false);
  expect(await engine.readPageWorldVisible('default','notes/public')).toBe(true);
  const pages = ['notes/private','notes/public','notes/missing'].map(slug => ({source_id:'default',slug}));
  const rows = (await engine.readCallerPageAccess(pages,{policy:'read'})).sort((a,b) => a.slug.localeCompare(b.slug));
  expect(rows).toEqual([{source_id:'default',slug:'notes/private',readable:false},{source_id:'default',slug:'notes/public',readable:true}]);
  expect((await engine.readCallerPageAccess([pages[0]!],{policy:'access'}))[0]?.readable).toBe(true);
  return rows;
});
parityTest('page guards keep source boundaries and missing or deleted rows distinct', {methods:['readPageHiddenFromCaller','readCallerPageAccess','readPageWorldVisible']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.putPage('notes/same',{type:'note',title:'Public',compiled_truth:'fixture'});
  await engine.putPage('notes/same',{type:'note',title:'Private',compiled_truth:'fixture',frontmatter:{visibility:'private'}},{sourceId:'work'});
  expect(await engine.readPageHiddenFromCaller('work','notes/same',{policy:'read'})).toBe(true);
  expect(await engine.readPageHiddenFromCaller('default','notes/same',{policy:'read'})).toBe(false);
  expect(await engine.readPageHiddenFromCaller('default','notes/missing',{policy:'read'})).toBe(false);
  expect(await engine.readPageWorldVisible('default','notes/missing')).toBe(false);
  await engine.softDeletePage('notes/same');
  expect(await engine.readPageWorldVisible('default','notes/same')).toBe(false);
  const rows = await engine.readCallerPageAccess([{source_id:'default',slug:'notes/same'}],{policy:'read'});
  expect(rows).toEqual([{source_id:'default',slug:'notes/same',readable:false}]);
  expect(await engine.readCallerPageAccess([],{policy:'read'})).toEqual([]);
  return rows;
});
parityTest('world visibility stays closed for an owner caller on an owner-only page', {methods:['readPageWorldVisible']}, async (engine, backend) => {
  await createSource(engine, backend, 'vault', { owner_only: true });
  await engine.putPage('notes/owner-only', { type:'note', title:'Owner only', compiled_truth:'fixture' }, { sourceId:'vault' });
  expect(await withCallerAccess({ owner:true, identity:['member:owner'], lineage:true }, () =>
    engine.readPageWorldVisible('vault', 'notes/owner-only'))).toBe(false);
  return { world: await engine.readPageWorldVisible('vault', 'notes/owner-only') };
});
// A live pending prefix (applied, never restamped) narrows the world read on every arm: the callerless rendering
// judges the live rulebook, and an outer caller record changes nothing (the SQL strips it; the store must too).
parityTest('the world read judges the live pending prefix, not a caller record', { methods: ['insertAccessMember', 'putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'readPageWorldVisible'] }, async engine => {
  await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
  await engine.insertAccessMember({ id: 'bob-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
  await engine.putPage('partners/plan', { type: 'note', title: 'Plan', compiled_truth: 'fixture' });
  await engine.ensureAccessPolicyState('default');
  // No finishAccessRestamp: the prefix stays live and pending.
  await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-pending', prefix: 'partners/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['partners/'], revision: 1, actor: 'owner' });
  const direct = await engine.readPageWorldVisible('default', 'partners/plan');
  expect(direct).toBe(false);
  const bob = await withEngineScope(engine, () => remoteCallerAccess(engine, undefined, undefined, 'stdio', null, 'bob-example', true));
  const under = await withEngineScope(engine, () => withCallerAccess(bob, () => engine.readPageWorldVisible('default', 'partners/plan')));
  expect(under).toBe(false);
  return { direct, under };
});
import { rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { test } from 'bun:test';

// The page guards must compare on the Rust arm: withCallerAccess({restricted:true,...}) plus the store's own native
// flag (the guard passes it), every guard read serves. A refusal here is the regression (the guard forgot the flag).
test('the Rust arm compares every page-guard case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/page-guards-direct.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 4, refused: 0, diverged: 0 });
});
