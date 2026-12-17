/**
 * A paid repair holds its candidate with a 10 min lease stored in the database. When the lease was stamped and compared
 * with each host's own clock, a host 2 h ahead took over a claim another host had made a second before, so both made
 * the paid model call. PGLite always, Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { attemptFingerprint, attemptStore, DEFAULT_ATTEMPT_LEASE_MS, FENCE_REPAIR_ATTEMPT_OP, type AttemptCandidate } from '../src/core/fence-repair/attempts.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const OFFSETS: Array<[string, number]> = [['2 h behind', -2 * HOUR], ['5 min behind', -5 * MINUTE], ['30 s behind', -30 * SECOND],
  ['in step', 0], ['30 s ahead', 30 * SECOND], ['15 min ahead', 15 * MINUTE], ['2 h ahead', 2 * HOUR]];
const candidate = (): AttemptCandidate => ({ sourceId: 'notes-example', incarnation: randomUUID(), key: `path:people/alice-example-${randomUUID()}.md` });

for (const kind of testBackends()) {
  describe(`fence repair leases under host clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const store = () => attemptStore(engine);
    const onClock = <T>(offsetMs: number, fn: () => Promise<T>) => withAppClock(engine, offsetMs, fn);
    const leaseLeftMs = async (of: AttemptCandidate) => {
      const [row] = await engine.executeRaw<{ ms: number }>(`SELECT (extract(epoch FROM (completed_keys->0->>'lease_until')::timestamptz - now()) * 1000)::double precision AS ms
        FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [FENCE_REPAIR_ATTEMPT_OP, attemptFingerprint(of)]);
      return row!.ms;
    };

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

    for (const [label, offsetMs] of OFFSETS) {
      test(`a live claim is not taken over by a host ${label}`, async () => {
        const of = candidate();
        expect((await store().claim(of, 'memo')).ok).toBe(true);
        expect(await onClock(offsetMs, () => store().claim(of, 'memo'))).toMatchObject({ ok: false, reason: 'claimed_elsewhere' });
      });

      test(`a claim made and renewed on a host ${label} holds for the lease`, async () => {
        const of = candidate();
        const claimed = await onClock(offsetMs, () => store().claim(of, 'memo'));
        if (!claimed.ok) throw new Error(claimed.reason);
        for (const left of [await leaseLeftMs(of), await onClock(offsetMs, () => store().dispatched(claimed.claim, 'synthetic-reservation')).then(() => leaseLeftMs(of))]) {
          expect(left).toBeGreaterThan(DEFAULT_ATTEMPT_LEASE_MS - MINUTE);
          expect(left).toBeLessThan(DEFAULT_ATTEMPT_LEASE_MS + 5 * SECOND);
        }
        expect(await store().claim(of, 'memo')).toMatchObject({ ok: false, reason: 'claimed_elsewhere' });
      });
    }

    test('an expired claim is still taken over', async () => {
      const of = candidate();
      expect((await store().claim(of, 'memo')).ok).toBe(true);
      await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = jsonb_set(completed_keys, '{0,lease_until}', to_jsonb((now() - interval '1 second')::text))
        WHERE op = $1 AND fingerprint = $2`, [FENCE_REPAIR_ATTEMPT_OP, attemptFingerprint(of)]);
      expect(await store().claim(of, 'memo')).toMatchObject({ ok: true, recovered: 'stale_claim' });
    });
  });
}
