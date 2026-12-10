import { expect, test } from 'bun:test';
import { peoplePromotionsPendingCheck } from '../src/commands/doctor/checks/people-promotions.ts';
test('unreadable receipt storage never becomes a healthy doctor result', async () => {
  const engine = { listPendingPeoplePromotions: async () => { throw new Error('receipt storage unreadable'); } } as never;
  const result = await peoplePromotionsPendingCheck(engine);
  expect(result.status).not.toBe('ok');
  expect(result.details?.pending).toBe('unknown');
});
