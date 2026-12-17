/**
 * listPendingPeoplePromotions (doctor people_promotions_pending) returns at most 50 receipts;
 * receipts that share an updated_at are taken in receipt id order.
 * Fails when: the query orders by updated_at alone and LIMIT 50 keeps whichever tied receipts
 * the scan reaches first, so a stopped promote comes and goes from the doctor report.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';

import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const IDS = Array.from({ length: 70 }, (_, i) => `receipt-${String((i * 37) % 70).padStart(2, '0')}`);
const EXPECTED = [...IDS].sort().slice(0, 50);

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: pending people promotions over tied updated_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    const listed = async () => (await engine.listPendingPeoplePromotions())!.map(receipt => receipt.id);
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      // Candidate ids follow insertion order, not receipt id order: an index on them must not hide the tie.
      for (const [i, id] of IDS.entries()) {
        await engine.executeRaw(`INSERT INTO people_promotion_receipts (id, source_id, source_incarnation, candidate_id, digest, mode, target_slug, state, plan, updated_at)
          VALUES ($1, 'default', 'inc', $2, 'digest', 'create', 'people/alice-example', 'pending', '{}'::jsonb, '2026-01-15T12:00:00Z')`, [id, `candidate-${String(i).padStart(2, '0')}`]);
      }
    }, 120_000);
    afterAll(async () => { await close(); });

    test('the 50 receipts returned are the first 50 tied receipt ids', async () => {
      expect(await listed()).toEqual(EXPECTED);
    });

    test('rows rewritten between two calls do not change the list', async () => {
      await engine.executeRaw(`UPDATE people_promotion_receipts SET digest = digest WHERE id = ANY($1::text[])`, [EXPECTED.slice(0, 15)]);
      expect(await listed()).toEqual(EXPECTED);
    });
  });
}
