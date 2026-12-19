/**
 * autopilot decides that a source is due for sync from `sources.last_sync_at` and that a refused sync may retry from
 * `minion_jobs.finished_at`, both stamped by the database. Measured with the process clock, a daemon 2 h behind the
 * database queued nothing for a source last synced 20 min ago, one 5 min ahead re-synced a source 2 min after its
 * last sync, and one 2 h ahead ignored the refusal cooldown. PGLite always, Postgres when DATABASE_URL names a test
 * database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchFreshnessSyncs } from '../src/commands/autopilot-dispatch.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const OFFSETS: Array<[string, number]> = [['2 h behind', -2 * HOUR], ['5 min behind', -5 * MINUTE], ['30 s behind', -30 * SECOND],
  ['in step', 0], ['30 s ahead', 30 * SECOND], ['5 min ahead', 5 * MINUTE], ['2 h ahead', 2 * HOUR]];

const root = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-skew-'));
const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

git('init', '-q');
writeFileSync(join(root, 'a.md'), '# synthetic\n');
git('add', '.');
git('commit', '-qm', 'synthetic');

for (const kind of testBackends()) {
  describe(`autopilot freshness under application clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;

    const syncedAgo = (age: string) => engine.executeRaw(`UPDATE sources SET last_sync_at = now() - $1::text::interval WHERE id = 'skew'`, [age]);
    const refusedAgo = async (age: string) => {
      const job = await queue.add('sync', { sourceId: 'skew' });
      await queue.claim('skew-token', 30_000, 'default', ['sync']);
      await queue.failJob(job.id, 'skew-token', 'refused', 'dead');
      await engine.transaction(async (tx) => {
        await tx.executeRaw(`SELECT set_config('gbrain.minion_queue_protocol', '1', true)`);
        await tx.executeRaw(`UPDATE minion_jobs SET result = '{"job_outcome":"refused","refusal":{"code":"synthetic_refusal"}}'::jsonb,
          finished_at = now() - $2::text::interval WHERE id = $1`, [job.id, age]);
      });
    };
    const queuedFromClock = async (offsetMs: number) => {
      const quiet = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {}),
        spyOn(process.stderr, 'write').mockImplementation(() => true)];
      try {
        await withAppClock(engine, offsetMs, () => dispatchFreshnessSyncs(engine, queue,
          { baseInterval: 300, slot: 'skew-slot', timeoutMs: 600_000, jsonMode: true, onlySourceIds: new Set(['skew']) }));
      } finally { for (const spy of quiet) spy.mockRestore(); }
      const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'sync' AND status <> 'dead'`);
      return row!.n;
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
      queue = new MinionQueue(engine);
      await queue.ensureSchema();
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, last_commit, config) VALUES ('skew', 'skew', $1, $2, '{}'::jsonb)`, [root, git('rev-parse', 'HEAD')]);
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    for (const [label, offsetMs] of OFFSETS) {
      test(`a source synced 2 min ago is not due on a 5 min interval, clock ${label}`, async () => {
        await syncedAgo('2 minutes');
        expect(await queuedFromClock(offsetMs)).toBe(0);
      });

      test(`a source synced 20 min ago is due on a 5 min interval, clock ${label}`, async () => {
        await syncedAgo('20 minutes');
        expect(await queuedFromClock(offsetMs)).toBe(1);
      });

      test(`a sync refused 3 min ago stays held by its 10 min cooldown, clock ${label}`, async () => {
        await syncedAgo('20 minutes');
        await refusedAgo('3 minutes');
        expect(await queuedFromClock(offsetMs)).toBe(0);
      });

      test(`a sync refused 15 min ago is retried after its 10 min cooldown, clock ${label}`, async () => {
        await syncedAgo('20 minutes');
        await refusedAgo('15 minutes');
        expect(await queuedFromClock(offsetMs)).toBe(1);
      });
    }
  });
}
