/**
 * Spend reservations are swept by comparing `expires_at` with the database clock. When the expiry was stamped from the
 * reserving process's clock, a hold taken on a host more than its 10 min TTL behind was overdue at birth: a sibling job
 * was told its group budget was exhausted (terminal) instead of under pressure (retry), while the first call was still
 * running and would settle for a few cents. A host 2 h ahead left a crashed call's hold live for 2 h. PGLite always,
 * Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { GroupBudgetRefusal, readGroupSpend, reserve, reserveGroup, settle, RESERVATION_TTL_MS } from '../src/core/minions/budget-meter.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const OFFSETS: Array<[string, number]> = [['2 h behind', -2 * HOUR], ['15 min behind', -15 * MINUTE], ['5 min behind', -5 * MINUTE],
  ['30 s behind', -30 * SECOND], ['in step', 0], ['30 s ahead', 30 * SECOND], ['5 min ahead', 5 * MINUTE], ['2 h ahead', 2 * HOUR]];

for (const kind of testBackends()) {
  describe(`spend reservations under application clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const budgetKey = 'skew:synthetic';
    const hold = (estimatedCents: number) => ({ budgetKey, capCents: 100, estimatedCents, model: 'synthetic-model', provider: 'synthetic' });
    const lifetimeMs = async (id: string) => (await engine.executeRaw<{ ms: number }>(
      'SELECT (extract(epoch FROM expires_at - now()) * 1000)::double precision AS ms FROM mcp_spend_reservations WHERE reservation_id = $1', [id]))[0]!.ms;

    beforeAll(async () => {
      if (kind === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine; close = isolated.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite; close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM mcp_spend_reservations');
      await engine.executeRaw('DELETE FROM mcp_spend_log');
    });

    for (const [label, offsetMs] of OFFSETS) {
      test(`a call in flight from a host ${label} is pressure on its group, not exhaustion`, async () => {
        const first = await withAppClock(engine, offsetMs, () => reserveGroup(engine, hold(100)));
        const refused = await reserveGroup(engine, hold(10)).then(() => null, (error: unknown) => error);
        expect(refused).toBeInstanceOf(GroupBudgetRefusal);
        expect((refused as GroupBudgetRefusal).kind).toBe('pressure');
        expect(await readGroupSpend(engine, budgetKey)).toMatchObject({ overdueCents: 0, liveCents: 100 });
        await settle(engine, first.reservationId, 5);
        expect((await reserveGroup(engine, hold(10))).estimatedCents).toBe(10);
      });

      test(`a client reservation from a host ${label} lives for its TTL`, async () => {
        const { reservationId } = await withAppClock(engine, offsetMs, () => reserve(engine, { clientId: 'skew-client', capCents: null, estimatedCents: 1, model: 'synthetic-model', provider: 'synthetic' }));
        const left = await lifetimeMs(reservationId);
        expect(left).toBeGreaterThan(RESERVATION_TTL_MS - MINUTE);
        expect(left).toBeLessThan(RESERVATION_TTL_MS + 5 * SECOND);
      });
    }

    test('a hold past its TTL still counts as overdue', async () => {
      await reserveGroup(engine, hold(100));
      await engine.executeRaw(`UPDATE mcp_spend_reservations SET expires_at = now() - interval '1 second'`);
      expect(await readGroupSpend(engine, budgetKey)).toMatchObject({ overdueCents: 100, liveCents: 0 });
    });
  });
}
