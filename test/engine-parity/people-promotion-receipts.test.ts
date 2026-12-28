import { expect, test } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { peoplePromotionsPendingCheck } from '../../src/commands/doctor/checks/people-promotions.ts';
const { parityTest } = parityArms(testBackends());
const row = (id: string, candidate = 'cand') => ({ id, source_id: 'default', source_incarnation: 'inc', candidate_id: candidate,
  digest: 'digest', mode: 'create' as const, target_slug: 'people/example', plan: { moves: [], example: true } });
parityTest('promotion receipts keep claims, conditional leases, patches and doctor warnings', { methods: ['readPeoplePromotionReceipt', 'listPendingPeoplePromotions', 'insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt', 'acquirePeoplePromotionLease', 'releasePeoplePromotionLease'], timeout: 60000 }, async engine => {
  expect(await engine.insertPeoplePromotionReceipt(row('one'))).toBe(true);
  expect(await engine.insertPeoplePromotionReceipt(row('two'))).toBe(false);
  expect((await engine.readPeoplePromotionReceipt({ sourceId: 'default', candidateId: 'cand', digest: 'digest' }))?.id).toBe('one');
  expect(await engine.readPeoplePromotionReceipt({ id: 'one', sourceId: 'other' })).toBeNull();
  expect(await engine.acquirePeoplePromotionLease('one', 'holder')).toBe(true);
  await engine.releasePeoplePromotionLease('one', 'wrong');
  expect(await engine.acquirePeoplePromotionLease('one', 'second')).toBe(false);
  await engine.releasePeoplePromotionLease('one', 'holder');
  expect(await engine.acquirePeoplePromotionLease('one', 'second')).toBe(true);
  await engine.patchPeoplePromotionReceipt('one', { step: 'moves', page_request_id: 'page', move_request_id: 'move', page_revision: 'rev', outcome: { moved: [1] } });
  expect((await engine.listPendingPeoplePromotions() ?? []).map(r => [r.id, r.step])).toEqual([['one', 'moves']]);
  expect(await engine.listPendingPeoplePromotions([])).toEqual([]);
  const check = await peoplePromotionsPendingCheck(engine);
  expect([check.status, check.details?.pending]).toEqual(['warn', 1]);
  expect(check.message).not.toContain('people/example');
  await engine.patchPeoplePromotionReceipt('one', { state: 'committed', step: 'done', page_revision: null, onlyValid: true });
  expect(await engine.insertPeoplePromotionReceipt(row('two'))).toBe(true);
  await engine.patchPeoplePromotionReceipt('one', { state: 'invalidated' });
  await engine.patchPeoplePromotionReceipt('one', { state: 'pending', onlyValid: true });
  const result = await engine.readPeoplePromotionReceipt({ id: 'one' });
  expect(result?.state).toBe('invalidated');
  expect(result?.page_revision).toBeNull();
  expect(await engine.readPeoplePromotionReceipt({ id: 'one', excludeInvalidated: true })).toBeNull();
  return { state: result?.state, page_revision: result?.page_revision, plan: result?.plan, outcome: result?.outcome };
});
parityTest('receipt transaction rollback removes both claims and leases', { methods: ['readPeoplePromotionReceipt', 'listPendingPeoplePromotions', 'insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt', 'acquirePeoplePromotionLease', 'releasePeoplePromotionLease'], timeout: 60000 }, async engine => {
  await expect(engine.transaction(async tx => {
    await tx.insertPeoplePromotionReceipt(row('rollback'));
    await tx.acquirePeoplePromotionLease('rollback', 'holder');
    await tx.patchPeoplePromotionReceipt('rollback', { step: 'moves' });
    await tx.releasePeoplePromotionLease('rollback', 'holder');
    await tx.listPendingPeoplePromotions();
    await tx.readPeoplePromotionReceipt({ id: 'rollback' });
    throw new Error('rollback fixture');
  })).rejects.toThrow('rollback fixture');
  expect(await engine.readPeoplePromotionReceipt({ id: 'rollback' })).toBeNull();
  expect(await engine.insertPeoplePromotionReceipt(row('again'))).toBe(true);
  expect(await engine.acquirePeoplePromotionLease('again', 'holder')).toBe(true);
  await engine.releasePeoplePromotionLease('again', 'holder');
  await engine.patchPeoplePromotionReceipt('again', { state: 'undone' });
  expect(await engine.listPendingPeoplePromotions()).toEqual([]);
  return 'rolled back';
});

test.todo('people-promotion receipts: deletePages and purgeDeletedPages receipt cleanup not wired; lands with the part that owns the purge lifecycle (part 7 purge cut or parts 8/9 purge-path members)', () => { throw new Error('Owning purge part must wire receipt cleanup before enabling this test.'); });
