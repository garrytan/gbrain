/**
 * `promoteDelayed` compares `delay_until` with the database clock. When submission computed it from the submitter's
 * clock, a job delayed by 3 min ran at once from a host 5 min behind and waited 2 h from a host 2 h ahead. PGLite
 * always, Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const OFFSETS: Array<[string, number]> = [['2 h behind', -2 * HOUR], ['5 min behind', -5 * MINUTE], ['30 s behind', -30 * SECOND],
  ['in step', 0], ['30 s ahead', 30 * SECOND], ['5 min ahead', 5 * MINUTE], ['2 h ahead', 2 * HOUR]];

for (const kind of testBackends()) {
  describe(`delayed jobs under submitter clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;
    const scheduledSeconds = async (id: number) => (await engine.executeRaw<{ s: number | null }>(
      'SELECT round(extract(epoch FROM delay_until - created_at))::int AS s FROM minion_jobs WHERE id = $1', [id]))[0]!.s;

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
      queue = new MinionQueue(engine);
      await queue.ensureSchema();
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    for (const [label, offsetMs] of OFFSETS) {
      test(`a 3 min delay is 3 min on the database clock, submitted from a clock ${label}`, async () => {
        const job = await withAppClock(engine, offsetMs, () => queue.add('skew-probe', {}, { delay: 3 * MINUTE }));
        expect(job.status).toBe('delayed');
        expect(await scheduledSeconds(job.id)).toBe(180);
        await queue.promoteDelayed();
        expect((await queue.getJob(job.id))!.status).toBe('delayed');
        await engine.executeRaw(`UPDATE minion_jobs SET delay_until = delay_until - interval '181 seconds' WHERE id = $1`, [job.id]);
        await queue.promoteDelayed();
        expect((await queue.getJob(job.id))!.status).toBe('waiting');
      });
    }

    test('a job with no delay has no delay_until', async () => {
      const job = await queue.add('skew-probe', {});
      expect(job.status).toBe('waiting');
      expect(await scheduledSeconds(job.id)).toBeNull();
    });

    test('a keyed delayed job is scheduled on the database clock too', async () => {
      const job = await withAppClock(engine, 2 * HOUR, () => queue.add('skew-probe', {}, { delay: 3 * MINUTE, idempotency_key: 'skew-key' }));
      expect(await scheduledSeconds(job.id)).toBe(180);
    });
  });
}
