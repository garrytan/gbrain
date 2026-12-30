import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { computeQueueHealthCheck } from '../src/commands/doctor.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withQueueMembers } from './helpers/queue-engine-members.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  let db: BrainEngine, checked: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') { ({ engine: db, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase())); checked = db; return; }
    const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
    db = lite; close = () => lite.disconnect();
    // The check reads the queue only on Postgres, so PGLite runs the same SQL under that name.
    checked = withQueueMembers({ kind: 'postgres', executeRaw: lite.executeRaw.bind(lite) }) as unknown as BrainEngine;
  }, 120_000);
  afterAll(() => close());
  beforeEach(async () => { await db.executeRaw('DELETE FROM minion_jobs'); });

  /** One active job that started two hours ago. */
  const started = (deadline: string, lease: string) => db.executeRaw(`INSERT INTO minion_jobs
    (submission_authority, name, queue, status, started_at, timeout_at, lock_until) VALUES ('{"version":1,"kind":"application"}'::jsonb,
     'autopilot-global-maintenance', 'default', 'active', now() - interval '2 hours', ${deadline}, ${lease})`);
  const check = () => computeQueueHealthCheck(checked, { readWorkers: () => [{ queue: 'default' }] });
  const AHEAD = "now() + interval '2 hours'", LIVE = "now() + interval '5 minutes'", PAST = "now() - interval '1 minute'";

  test(`[${backend}] a job inside its own deadline with a live lease is running, not stalled`, async () => {
    await started(AHEAD, LIVE);
    expect(await check()).toMatchObject({ status: 'ok' });
  }, 120_000);

  test(`[${backend}] a lapsed lease, a passed deadline or no deadline is still reported`, async () => {
    for (const [deadline, lease] of [[AHEAD, PAST], [PAST, LIVE], ['NULL', LIVE], [AHEAD, 'NULL']] as const) {
      await db.executeRaw('DELETE FROM minion_jobs');
      await started(deadline, lease);
      expect((await check()).message).toContain('1 stalled-forever job(s)');
    }
  }, 120_000);
}
