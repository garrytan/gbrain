/**
 * A replayed job runs under its source job's options.
 *
 * 1. Protects: `replay_job` submits the new job with the source job's `timeout_ms`, `lock_duration_ms`,
 *    `max_stalled` and `quiet_hours`, besides the queue, priority, retries and backoff it already copied. The replay
 *    then gets the same wall-clock budget (`timeout_ms * 2`, or `2 * lease * max_stalled` without a timeout), the
 *    same stall budget and the same quiet-hours gate as the job it repeats.
 * 2. Fails when: `replayJob` leaves those options out. A replay of a job submitted with `--timeout-ms` then has no
 *    timeout (or the handler default), and the wall-clock sweep dead-letters it once it has run for
 *    `2 * 30 s * 5` = 5 minutes on the worker's default lease, where its source had hours.
 * 3. No new seam: the real `replay_job` handler and MinionQueue over PGLite, and over Postgres when DATABASE_URL is
 *    set. The replay's run length is modelled by moving its `started_at` back, as the clock does to a running row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { MinionJob } from '../src/core/minions/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const LEASE_MS = 30_000;
const replay_job = operationsByName['replay_job'];
const QUIET = { start: 22, end: 7, tz: 'UTC', policy: 'defer' as const };

function scenarios(name: 'PGLite' | 'Postgres'): void {
  describe(`replayed job options (${name})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;
    beforeAll(async () => {
      if (name === 'Postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      queue = new MinionQueue(engine);
    }, 180_000);
    afterAll(async () => { await close(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    const ctx = (): OperationContext => ({
      engine, config: {} as OperationContext['config'], sourceId: 'default', remote: false, transport: 'stdio', dryRun: false,
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
    } as OperationContext);

    /** A job that ran once and died, then replayed through the operation. */
    async function deadThenReplayed(jobName: string, opts: Parameters<MinionQueue['add']>[2], overrides?: Record<string, unknown>): Promise<{ source: MinionJob; replay: MinionJob }> {
      const submitted = await queue.add(jobName, { dir: 'notes' }, { max_attempts: 1, ...opts });
      const claimed = await queue.claim('first-run', LEASE_MS, 'default', [jobName]);
      expect(claimed?.id).toBe(submitted.id);
      await queue.failJob(submitted.id, 'first-run', 'disk full', 'dead', 0);
      const res = await replay_job.handler(ctx(), { id: submitted.id, ...(overrides ? { data_overrides: overrides } : {}) }) as { id: number; source_id: number };
      expect(res.source_id).toBe(submitted.id);
      return { source: (await queue.getJob(submitted.id))!, replay: (await queue.getJob(res.id))! };
    }

    const options = (job: MinionJob) => ({ timeout_ms: job.timeout_ms, lock_duration_ms: job.lock_duration_ms, max_stalled: job.max_stalled,
      quiet_hours: job.quiet_hours, queue: job.queue, priority: job.priority, max_attempts: job.max_attempts });

    test('a replay keeps the source job\'s timeout, lease, stall budget and quiet hours', async () => {
      const { source, replay } = await deadThenReplayed('import',
        { timeout_ms: 2 * 3_600_000, lock_duration_ms: 120_000, max_stalled: 2, quiet_hours: QUIET, priority: 4 });
      expect(replay.id).not.toBe(source.id);
      expect(replay.status).toBe('waiting');
      expect(options(replay)).toEqual(options(source));
      expect(replay.timeout_ms).toBe(2 * 3_600_000);
      expect(replay.max_stalled).toBe(2);
      expect(replay.quiet_hours).toEqual(QUIET);
    });

    test('a replay with data overrides keeps the options too', async () => {
      const { source, replay } = await deadThenReplayed('import', { timeout_ms: 600_000, max_stalled: 3 }, { dir: 'archive' });
      expect(replay.data.dir).toBe('archive');
      expect(options(replay)).toEqual(options(source));
    });

    test('a replay is measured against its source\'s wall-clock budget', async () => {
      // The source may run 2 x 2 h; the replay has run 30 minutes, longer than 2 x 30 s x 5 without a timeout.
      const { replay } = await deadThenReplayed('import', { timeout_ms: 2 * 3_600_000 });
      const run = await queue.claim('replay-run', LEASE_MS, 'default', ['import']);
      expect(run?.id).toBe(replay.id);
      await engine.executeRaw(`UPDATE minion_jobs SET started_at = now() - interval '30 minutes' WHERE id = $1`, [replay.id]);
      const killed = await queue.handleWallClockTimeouts(LEASE_MS);
      expect(killed.map(j => j.id)).not.toContain(replay.id);
      expect((await queue.getJob(replay.id))!.status).toBe('active');
    });

    test('control: the sweep still kills a replay that outlives its source\'s budget', async () => {
      const { replay } = await deadThenReplayed('import', { timeout_ms: 2 * 3_600_000 });
      await queue.claim('replay-run', LEASE_MS, 'default', ['import']);
      await engine.executeRaw(`UPDATE minion_jobs SET started_at = now() - interval '5 hours' WHERE id = $1`, [replay.id]);
      const killed = await queue.handleWallClockTimeouts(LEASE_MS);
      expect(killed.map(j => j.id)).toContain(replay.id);
      const after = (await queue.getJob(replay.id))!;
      expect(after.status).toBe('dead');
      expect(after.error_text).toBe('wall-clock timeout exceeded');
    });

    test('control: a replay of a job submitted without options gets the same defaults as its source', async () => {
      const { source, replay } = await deadThenReplayed('facts-absorb', {});
      expect(options(replay)).toEqual(options(source));
      expect(replay.timeout_ms).toBe(10 * 60_000);
      expect(replay.lock_duration_ms).toBe(2 * 60_000);
    });
  });
}

scenarios('PGLite');
if (process.env.DATABASE_URL) scenarios('Postgres');
