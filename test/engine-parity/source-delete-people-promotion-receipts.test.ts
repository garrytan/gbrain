/** Contract: source deletion cascades its promotion receipts without touching another source. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { peoplePromotionsPendingCheck } from '../../src/commands/doctor/checks/people-promotions.ts';

const { parityTest } = parityArms(testBackends());
const receipt = (id: string, sourceId: string, candidateId: string) => ({
  id, source_id: sourceId, source_incarnation: 'inc', candidate_id: candidateId,
  digest: `digest-${id}`, mode: 'create' as const, target_slug: `people/${candidateId}`, plan: {},
});

parityTest('source deletion cascades only its people-promotion receipts', {
  methods: ['insertPeoplePromotionReceipt', 'readPeoplePromotionReceipt', 'listPendingPeoplePromotions', 'deleteSourceRecord'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'retired');
  await createSource(engine, backend, 'keeper');
  expect(await engine.insertPeoplePromotionReceipt(receipt('retired-receipt', 'retired', 'retired'))).toBe(true);
  expect(await engine.insertPeoplePromotionReceipt(receipt('keeper-receipt', 'keeper', 'keeper'))).toBe(true);
  expect((await peoplePromotionsPendingCheck(engine)).details?.pending).toBe(2);

  expect(await engine.deleteSourceRecord('retired')).toEqual({ deleted: true, stranded: 0 });
  expect(await engine.readPeoplePromotionReceipt({ id: 'retired-receipt' })).toBeNull();
  expect((await engine.readPeoplePromotionReceipt({ id: 'keeper-receipt' }))?.source_id).toBe('keeper');
  expect((await engine.listPendingPeoplePromotions())!.map(row => row.id)).toEqual(['keeper-receipt']);
  expect((await peoplePromotionsPendingCheck(engine)).details?.pending).toBe(1);
  return { retired: null, keeper: 'keeper', pending: 1 };
});
