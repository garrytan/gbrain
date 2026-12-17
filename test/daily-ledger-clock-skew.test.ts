/**
 * The daily ledger is shared by every host on the brain. When reservation expiry was stamped and compared with each
 * host's own clock, a host 2 h ahead reclaimed another host's 1-second-old hold as expired and was admitted on top of
 * it: two $0.90 calls under a $1.00 cap. PGLite always, Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { dailyLedger, utcDay } from '../src/core/budget/daily-ledger.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const OFFSETS: Array<[string, number]> = [['2 h behind', -2 * HOUR], ['5 min behind', -5 * MINUTE], ['30 s behind', -30 * SECOND],
  ['in step', 0], ['30 s ahead', 30 * SECOND], ['15 min ahead', 15 * MINUTE], ['2 h ahead', 2 * HOUR]];

for (const kind of testBackends()) {
  describe(`daily ledger under host clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const ledger = () => dailyLedger(engine, { scope: 'skew_test', resolver: 'synthetic' });
    const onClock = <T>(offsetMs: number, fn: () => Promise<T>) => withAppClock(engine, offsetMs, fn);
    const databaseDay = async () => utcDay(new Date((await engine.executeRaw<{ now: string }>('SELECT now() AS now'))[0]!.now));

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
      await engine.executeRaw('DELETE FROM budget_reservations');
      await engine.executeRaw('DELETE FROM budget_ledger');
    });

    for (const [label, offsetMs] of OFFSETS) {
      test(`a held reservation counts against a host ${label}`, async () => {
        const held = await ledger().reserve(0.9, { capUsd: 1 });
        if (!held.ok) throw new Error(held.reason);
        expect(await onClock(offsetMs, () => ledger().reserve(0.9, { capUsd: 1 }))).toMatchObject({ ok: false, reason: 'budget_exhausted' });
        expect(await ledger().dispatch(held.reservation.id)).toBe(true);
      });

      test(`a dispatched reservation is not charged as lost by a host ${label}`, async () => {
        const held = await ledger().reserve(0.5, { capUsd: 1 });
        if (!held.ok) throw new Error(held.reason);
        expect(await ledger().dispatch(held.reservation.id)).toBe(true);
        expect(await onClock(offsetMs, () => ledger().reclaimExpired())).toEqual({ released: 0, settledUncertain: 0 });
      });

      test(`a reservation taken on a host ${label} lasts its TTL and is filed under the database's day`, async () => {
        const held = await onClock(offsetMs, () => ledger().reserve(0.5, { capUsd: 1 }));
        if (!held.ok) throw new Error(held.reason);
        expect(held.reservation.day).toBe(await databaseDay());
        expect(await onClock(offsetMs, () => ledger().dispatch(held.reservation.id))).toBe(true);
        expect(await ledger().reclaimExpired()).toEqual({ released: 0, settledUncertain: 0 });
      });
    }

    test('an expired reservation is still reclaimed', async () => {
      const held = await ledger().reserve(0.9, { capUsd: 1 });
      if (!held.ok) throw new Error(held.reason);
      await engine.executeRaw(`UPDATE budget_reservations SET expires_at = now() - interval '1 second'`);
      expect(await ledger().reclaimExpired()).toEqual({ released: 1, settledUncertain: 0 });
    });
  });
}
