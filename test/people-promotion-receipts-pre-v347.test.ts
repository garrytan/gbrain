/**
 * Pre-v347 brains have no people-promotion receipt table. The doctor check is
 * still a healthy zero-result, while every other receipt read failure stays
 * visible as unknown.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { insertPeoplePromotionReceipt } from '../src/core/engine-sql/people-promotions.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { peoplePromotionsPendingCheck } from '../src/commands/doctor/checks/people-promotions.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`people promotion receipts before v347 (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw('DROP TABLE people_promotion_receipts CASCADE');
    }, 120_000);

    afterAll(async () => { await close(); });

    test('reports no receipts with the original healthy result', async () => {
      await expect(peoplePromotionsPendingCheck(engine)).resolves.toEqual({
        name: 'people_promotions_pending', status: 'ok', details: { pending: 0 }, message: 'No people promote receipts.',
      });
    });
  });
}

test('an unreadable receipt member remains unknown rather than healthy', async () => {
  const engine = { listPendingPeoplePromotions: async () => { throw new Error('receipt storage unreadable'); } } as never;
  const check = await peoplePromotionsPendingCheck(engine);
  expect(check.status).not.toBe('ok');
  expect(check.details?.pending).toBe('unknown');
});

test('SQL refuses a null receipt plan before writing', async () => {
  let called = false;
  await expect(insertPeoplePromotionReceipt(async () => { called = true; return []; }, {
    id: 'id', source_id: 'default', source_incarnation: 'inc', candidate_id: 'candidate', digest: 'digest', mode: 'create', target_slug: 'people/example', plan: null as never,
  })).rejects.toMatchObject({ code: 'invalid_argument' });
  expect(called).toBeFalse();
});
